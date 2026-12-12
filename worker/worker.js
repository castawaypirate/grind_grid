// Saves day notes (notes.json), meetings (meetings.json) and goals (goals.json) in the repo, so the GitHub key never reaches a browser.
// Secrets (set with `wrangler secret put`): GITHUB_TOKEN, NOTES_PASSCODE.
// PASSCODE_LIMITER (wrangler.toml) caps passcode attempts, so the passcode can't be found by trying many.
// The custom goal limits and the date helpers are the pages' own, from common.js (wrangler bundles it in), so the worker
// and the goals page agree on them; groupToday() is the date in the group's time zone, also set there.
import {
  MAX_CUSTOM_GOALS, CUSTOM_MONTHS_AHEAD, NOTE_LENGTH_LIMIT,
  groupToday, addDays, daysInRange, weekStartOf, monthEndOf, addMonths
} from '../common.js';

const REPO_API_URL = 'https://api.github.com/repos/castawaypirate/grind_grid';
const CONTENTS_URL = REPO_API_URL + '/contents/';
// The workflow that fetches data.json every night; the worker starts it (see scheduled below).
const FETCH_WORKFLOW_URL = REPO_API_URL + '/actions/workflows/fetch.yml/dispatches';
const BRANCH = 'main';
const USERNAMES = new Set(['castawaypirate', 'barbalias', 'Spl4sssh', 'jimmy_hawkins']);
// notes.json also keeps each note's revision under this key, as { username: { date: n } }. A note's revision goes up by
// one with each change of it, a delete too, so a page can send the revision its edit started from, and a note changed
// meanwhile isn't overwritten (see handleSave). A note not listed is at 0, as is every note from before revisions.
// Kept in notes.json so a save stays one commit. No username starts with '_' (USERNAMES), so it can't be taken for one.
// GET /notes leaves it out, as pages from before revisions take every key there for a username.
const REVISIONS_KEY = '_revisions';
const MAX_SAVE_ATTEMPTS = 3;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const GOAL_KINDS = new Set(['week', 'month', 'custom']);
const ALLOWED_ORIGIN = /^(https:\/\/castawaypirate\.github\.io|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  if (!ALLOWED_ORIGIN.test(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Notes-Passcode',
    'Vary': 'Origin'
  };
}

function json(request, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) }
  });
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// Compares hashes so the check takes the same time however much of the passcode is right.
async function passcodeMatches(request, env) {
  const given = await sha256(request.headers.get('X-Notes-Passcode') || '');
  const expected = await sha256(env.NOTES_PASSCODE || '');
  let diff = env.NOTES_PASSCODE ? 0 : 1;
  for (let i = 0; i < given.length; i++) diff |= given[i] ^ expected[i];
  return diff === 0;
}

// A GitHub request that failed or couldn't be sent: answered 502 "Could not reach GitHub". Any other error is a bug
// in the worker, answered 500, so one isn't taken for GitHub being down.
class GitHubError extends Error {}

// fetch() to GitHub, with a failure to send turned into a GitHubError.
async function githubFetch(url, options) {
  try {
    return await fetch(url, options);
  } catch (err) {
    throw new GitHubError('GitHub request failed: ' + err.message);
  }
}

function githubHeaders(env) {
  return {
    'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'grind-grid-worker'
  };
}

function decodeContent(base64) {
  const bytes = Uint8Array.from(atob(base64.replace(/\s/g, '')), c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function encodeContent(data) {
  const bytes = new TextEncoder().encode(JSON.stringify(data, null, 2) + '\n');
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// GitHub doesn't count a read it answers 304 Not Modified against the token's request limit. So the last read of each
// file is kept in KV (GITHUB_CACHE in wrangler.toml) with its ETag, and the next read sends that ETag: unchanged, GitHub
// answers 304 and the copy is used. (A worker keeps nothing between requests, and the Cache API does nothing on
// workers.dev.) KV can hand out an older copy for a minute after it changes, but GitHub then answers 200 with the file
// as it is, so a read is never out of date. Without the binding, or when KV fails, reads go to GitHub as before.
const CACHE_KEY_PREFIX = 'contents:';

async function cachedRead(env, file) {
  if (!env.GITHUB_CACHE) return null;
  try {
    const cached = await env.GITHUB_CACHE.get(CACHE_KEY_PREFIX + file, 'json');
    return typeof cached?.etag === 'string' && 'data' in cached ? cached : null;
  } catch (err) {
    console.error('KV read of ' + file + ' failed: ' + err.message);
    return null;
  }
}

async function cacheRead(env, file, etag, read) {
  if (!env.GITHUB_CACHE || !etag) return;
  try {
    await env.GITHUB_CACHE.put(CACHE_KEY_PREFIX + file, JSON.stringify({ etag, ...read }));
  } catch (err) {
    console.error('KV write of ' + file + ' failed: ' + err.message);
  }
}

// A file that doesn't exist yet reads as empty, and the first save creates it.
async function readJsonFile(env, file) {
  const cached = await cachedRead(env, file);
  const headers = githubHeaders(env);
  if (cached) headers['If-None-Match'] = cached.etag;
  const res = await githubFetch(CONTENTS_URL + file + '?ref=' + BRANCH, { headers });
  if (res.status === 304 && cached) return { data: cached.data, sha: cached.sha };
  if (res.status === 404) return { data: {}, sha: undefined };
  if (!res.ok) throw new GitHubError('GitHub read of ' + file + ' failed: HTTP ' + res.status);
  const body = await res.json();
  const read = { data: decodeContent(body.content), sha: body.sha };
  await cacheRead(env, file, res.headers.get('ETag'), read);
  return read;
}

// The note's revision (see REVISIONS_KEY).
function revisionOf(notes, username, date) {
  const rev = notes[REVISIONS_KEY]?.[username]?.[date];
  return Number.isSafeInteger(rev) && rev >= 0 ? rev : 0;
}

// Returns notes.json with the note set to text ('' deletes it) at revision rev. The revisions stay last.
function applyNote(notes, username, date, text, rev) {
  const { [REVISIONS_KEY]: revisions = {}, ...updated } = notes;
  const days = { ...updated[username] };
  if (text) days[date] = text;
  else delete days[date];

  delete updated[username];
  if (Object.keys(days).length) updated[username] = sortedByKey(days);
  updated[REVISIONS_KEY] = sortedByKey({ ...revisions, [username]: sortedByKey({ ...revisions[username], [date]: rev }) });
  return updated;
}

// change(data) returns the new contents, or null when there is nothing to write. Returns the file's contents after.
async function updateJsonFile(env, file, message, change) {
  for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
    const { data, sha } = await readJsonFile(env, file);
    const updated = change(data);
    if (!updated) return data;

    const res = await githubFetch(CONTENTS_URL + file, {
      method: 'PUT',
      headers: { ...githubHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content: encodeContent(updated), sha, branch: BRANCH })
    });
    if (res.ok) return updated;
    // 409 (or 422 when two saves race to create the file) means someone else changed it after we read it, so read it again.
    if (res.status !== 409 && res.status !== 422) throw new GitHubError('GitHub write of ' + file + ' failed: HTTP ' + res.status);
  }
  throw new GitHubError('GitHub write of ' + file + ' kept conflicting');
}

function sortedByKey(obj) {
  return Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
}

function applyMeeting(meetings, date, time, from) {
  const updated = { ...meetings };
  if (from) delete updated[from];
  if (time) updated[date] = time;
  else delete updated[date];
  return sortedByKey(updated);
}

function meetingMessage(date, time, from) {
  if (!time) return `chore: remove meeting on ${date}`;
  if (from && from !== date) return `chore: move meeting from ${from} to ${date} at ${time}`;
  return `chore: set meeting on ${date} at ${time}`;
}

function isRealDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return !isNaN(parsed) && parsed.toISOString().slice(0, 10) === date;
}

// Thrown when the note a save targets changed on the server after the browser read it; text and rev are the note now.
class NoteConflict extends Error {
  constructor(text, rev) {
    super('Note changed');
    this.text = text;
    this.rev = rev;
  }
}

// Answers { ok, rev }, rev being the note's revision after the save. rev in the request is the revision the browser's
// edit started from: if the note is at another one now, nothing is written, and the answer is 409 with the note's text
// and rev now. Leaving rev out skips that check (pages from before revisions), though the revision still goes up.
// A note that already has the text is left as it is, without a conflict: a save sent again because its answer was
// lost finds its own text there.
async function handleSave(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json(request, 400, { error: 'Invalid JSON' });
  }

  const { username, date, text, rev } = body || {};
  if (!USERNAMES.has(username)) return json(request, 400, { error: 'Unknown user' });
  if (!isRealDate(date)) return json(request, 400, { error: 'Invalid date' });
  if (typeof text !== 'string') return json(request, 400, { error: 'Invalid text' });
  if (rev !== undefined && !(Number.isSafeInteger(rev) && rev >= 0)) return json(request, 400, { error: 'Invalid revision' });

  const trimmed = text.trim();
  if (trimmed.length > NOTE_LENGTH_LIMIT) return json(request, 400, { error: 'Note is too long' });

  let saved;
  try {
    saved = await updateJsonFile(env, 'notes.json', `chore: update note for ${username} on ${date}`, notes => {
      const current = notes[username]?.[date] || '';
      if (current === trimmed) return null;
      const currentRev = revisionOf(notes, username, date);
      if (rev !== undefined && rev !== currentRev) throw new NoteConflict(current, currentRev);
      return applyNote(notes, username, date, trimmed, currentRev + 1);
    });
  } catch (err) {
    if (err instanceof NoteConflict) {
      return json(request, 409, { error: 'The note was changed on another device', text: err.text, rev: err.rev });
    }
    throw err;
  }
  return json(request, 200, { ok: true, rev: revisionOf(saved, username, date) });
}

// Thrown when the day a save targets changed on the server after the browser read it.
class MeetingConflict extends Error {}

async function handleMeetingSave(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json(request, 400, { error: 'Invalid JSON' });
  }

  // expected is the time the browser last saw on date ('' for none), fromExpected the same for from when moving.
  // Leaving either out skips that check (older pages).
  const { date, time, from, expected, fromExpected } = body || {};
  if (!isRealDate(date)) return json(request, 400, { error: 'Invalid date' });
  if (from !== undefined && from !== null && !isRealDate(from)) return json(request, 400, { error: 'Invalid previous date' });
  if (typeof time !== 'string' || (time && !TIME_PATTERN.test(time))) return json(request, 400, { error: 'Invalid time' });
  if (expected !== undefined && (typeof expected !== 'string' || (expected && !TIME_PATTERN.test(expected)))) {
    return json(request, 400, { error: 'Invalid expected time' });
  }
  if (fromExpected !== undefined && (!from || typeof fromExpected !== 'string' || (fromExpected && !TIME_PATTERN.test(fromExpected)))) {
    return json(request, 400, { error: 'Invalid previous expected time' });
  }

  const message = meetingMessage(date, time, from);
  let conflictDate = date;
  try {
    await updateJsonFile(env, 'meetings.json', message, meetings => {
      // Someone else changed this day since the browser loaded it, so don't overwrite their meeting.
      if (expected !== undefined && (meetings[date] || '') !== expected) throw new MeetingConflict();
      if (from && from !== date && meetings[date]) throw new MeetingConflict();
      if (from && fromExpected !== undefined && (meetings[from] || '') !== fromExpected) {
        conflictDate = from;
        throw new MeetingConflict();
      }
      const updated = applyMeeting(meetings, date, time, from);
      return JSON.stringify(updated) === JSON.stringify(sortedByKey(meetings)) ? null : updated;
    });
  } catch (err) {
    if (err instanceof MeetingConflict) return json(request, 409, { error: 'Someone else changed the meeting on ' + conflictDate, date: conflictDate });
    throw err;
  }
  return json(request, 200, { ok: true });
}

// --- Goals ---
// goals.json is { username: [{ id, kind, start, end, minutes }] }: reach minutes logged from start to end (both
// included). A week goal runs Monday to Sunday, a month goal 1st to last; a custom one from any start to a deadline.

// Thrown inside a goals change: a request that doesn't fit the goals on the server (status 409) or is wrong (400).
class GoalError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Checks a goal from the browser and returns it as stored (without id), or throws a GoalError.
// Week and month goals can only be set for the current ones; a custom deadline is today up to CUSTOM_MONTHS_AHEAD ahead,
// and it may start on any day up to its deadline, a later day than today included.
function checkGoal(goal, today) {
  const { kind, start, end, minutes } = goal || {};
  if (!GOAL_KINDS.has(kind)) throw new GoalError(400, 'Invalid goal kind');
  if (!isRealDate(start) || !isRealDate(end) || start > end) throw new GoalError(400, 'Invalid goal dates');
  if (kind === 'week' && (start !== weekStartOf(today) || end !== addDays(start, 6))) throw new GoalError(400, 'A week goal is for this week');
  if (kind === 'month' && (start !== today.slice(0, 8) + '01' || end !== monthEndOf(today))) throw new GoalError(400, 'A month goal is for this month');
  if (kind === 'custom' && (end < today || end > addMonths(today, CUSTOM_MONTHS_AHEAD))) {
    throw new GoalError(400, 'A custom goal ends today to ' + CUSTOM_MONTHS_AHEAD + ' months ahead');
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > daysInRange(start, end) * 1440) throw new GoalError(400, 'Invalid goal hours');
  return { kind, start, end, minutes };
}

function sortGoals(goals) {
  const order = { week: 0, month: 1, custom: 2 };
  return [...goals].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0) || order[a.kind] - order[b.kind] || (a.end < b.end ? -1 : 1));
}

// Returns the user's goals after the change. A week or month goal replaces the one already set for that week or
// month; a custom goal with an id replaces that goal, one without is a new one (up to 3 still running).
function applyGoalChange(userGoals, body, today) {
  if (body.action === 'delete') {
    if (!userGoals.some(g => g.id === body.id)) throw new GoalError(409, 'That goal was already deleted');
    return userGoals.filter(g => g.id !== body.id);
  }
  if (body.action !== 'set') throw new GoalError(400, 'Invalid action');

  const goal = checkGoal(body.goal, today);
  const id = body.goal.id;
  let rest;
  if (goal.kind === 'custom' && id !== undefined) {
    const old = userGoals.find(g => g.id === id);
    if (!old || old.kind !== 'custom') throw new GoalError(409, 'That goal was deleted');
    if (old.end < today) throw new GoalError(409, 'That goal has ended');
    rest = userGoals.filter(g => g.id !== id);
  } else if (goal.kind === 'custom') {
    if (userGoals.filter(g => g.kind === 'custom' && g.end >= today).length >= MAX_CUSTOM_GOALS) {
      throw new GoalError(409, 'There are already ' + MAX_CUSTOM_GOALS + ' custom goals running');
    }
    rest = userGoals;
  } else {
    rest = userGoals.filter(g => !(g.kind === goal.kind && g.start === goal.start));
  }
  const kept = id !== undefined && goal.kind === 'custom' ? id : crypto.randomUUID().slice(0, 8);
  return sortGoals([...rest, { id: kept, ...goal }]);
}

function goalMessage(username, body) {
  if (body.action === 'delete') return `chore: delete a goal for ${username}`;
  const { kind, start, end } = body.goal;
  return `chore: set ${kind} goal for ${username} (${start} to ${end})`;
}

async function handleGoalSave(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json(request, 400, { error: 'Invalid JSON' });
  }
  const { username, action, goal } = body || {};
  if (!USERNAMES.has(username)) return json(request, 400, { error: 'Unknown user' });
  if (action !== 'set' && action !== 'delete') return json(request, 400, { error: 'Invalid action' });
  if (action === 'set' && (typeof goal !== 'object' || goal === null || Array.isArray(goal))) {
    return json(request, 400, { error: 'Invalid goal' });
  }
  if (body.action === 'delete' && typeof body.id !== 'string') return json(request, 400, { error: 'Invalid goal id' });
  if (body.action === 'set' && body.goal?.id !== undefined && typeof body.goal.id !== 'string') return json(request, 400, { error: 'Invalid goal id' });

  const today = groupToday();
  let saved;
  try {
    saved = await updateJsonFile(env, 'goals.json', goalMessage(username, body), goals => {
      const before = goals[username] || [];
      const after = applyGoalChange(before, body, today);
      const updated = { ...goals };
      if (after.length) updated[username] = after;
      else delete updated[username];
      return sortedByKey(updated);
    });
  } catch (err) {
    if (err instanceof GoalError) return json(request, err.status, { error: err.message });
    throw err;
  }
  return json(request, 200, { ok: true, goals: saved[username] || [] });
}

// Starts fetch.yml on main. randomDelay is the nightly run's 0-4 h wait; a manual refresh passes false.
async function startFetch(env, randomDelay) {
  const res = await fetch(FETCH_WORKFLOW_URL, {
    method: 'POST',
    headers: { ...githubHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: BRANCH, inputs: { random_delay: String(randomDelay) } })
  });
  if (!res.ok) {
    throw new GitHubError('Starting the fetch failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  }
}

// The passcode-protected "Refresh now" button: 202 means GitHub accepted the dispatch.
async function handleRefresh(request, env) {
  await startFetch(env, false);
  return json(request, 202, { ok: true, requestedAt: new Date().toISOString() });
}

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      if (request.method === 'GET' && pathname === '/notes') {
        // The notes alone, as pages from before revisions expect; with ?revisions, { notes, revisions } (REVISIONS_KEY).
        const { [REVISIONS_KEY]: revisions = {}, ...notes } = (await readJsonFile(env, 'notes.json')).data;
        return json(request, 200, searchParams.has('revisions') ? { notes, revisions } : notes);
      }
      if (request.method === 'GET' && pathname === '/meetings') {
        return json(request, 200, (await readJsonFile(env, 'meetings.json')).data);
      }
      if (request.method === 'GET' && pathname === '/goals') {
        return json(request, 200, (await readJsonFile(env, 'goals.json')).data);
      }

      const handlers = {
        '/notes': handleSave,
        '/meetings': handleMeetingSave,
        '/goals': handleGoalSave,
        '/verify': () => json(request, 200, { ok: true }),
        '/refresh': handleRefresh
      };
      const handler = request.method === 'POST' && Object.hasOwn(handlers, pathname) ? handlers[pathname] : null;
      if (!handler) return json(request, 404, { error: 'Not found' });

      // Counted before the passcode is checked, so a blocked visitor learns nothing about their guesses.
      if (!env.PASSCODE_LIMITER) throw new Error('PASSCODE_LIMITER is missing: deploy with wrangler.toml');
      const visitor = request.headers.get('CF-Connecting-IP') || 'unknown';
      const { success } = await env.PASSCODE_LIMITER.limit({ key: visitor });
      if (!success) return json(request, 429, { error: 'Too many tries, wait a minute' });

      if (!await passcodeMatches(request, env)) return json(request, 401, { error: 'Wrong passcode' });
      return await handler(request, env);
    } catch (err) {
      console.error(err.message);
      if (err instanceof GitHubError) return json(request, 502, { error: 'Could not reach GitHub' });
      return json(request, 500, { error: 'Server error' });
    }
  },

  // The cron trigger in wrangler.toml: starts the nightly fetch on time, which GitHub's own schedule often didn't.
  // random_delay keeps the random wait before the requests to lifeofdiscipline.com. GITHUB_TOKEN needs the Actions
  // permission (read and write) for this. If it fails, fetch.yml's backup schedule fetches later that morning.
  async scheduled(_controller, env) {
    await startFetch(env, true);
  }
};
