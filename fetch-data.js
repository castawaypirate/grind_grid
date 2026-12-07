const fs = require('fs');

const USER_AGENT = 'GrindGrid/1.0 (github.com/castawaypirate/grind_grid)';
// The nightly run waits a random 0-4 hours before fetching, so lifeofdiscipline.com doesn't see the requests at the
// same minute every night (we don't want to get blocked). Manual runs and the backup run don't wait (fetch.yml).
const SLEEP_MIN = 0;
const SLEEP_MAX = 240;
const RETRY_DELAY_MS = 30000;

function randomSleep(min, max) {
  const ms = (Math.random() * (max - min) + min) * 60000;
  console.log(`Sleeping ${(ms / 60000).toFixed(0)} min before fetch...`);
  return new Promise(r => setTimeout(r, ms));
}

// habit is the title of the habit to chart (case and spaces around it don't matter). Everyone has several habits and
// the API doesn't list them in a fixed order, so it's picked by title. data.json keeps the habit's latest title, and a
// habit renamed on the site is found by its history (pickHabit), so this needn't follow a rename. Change it to chart
// another of their habits: the next fetch switches to it. It also needs the new title when the fetch fails with
// "Habit not found", which lists their habits.
// username is the person's ID in Grind Grid: goals, notes and data.json are kept under it, so it never changes. It is
// also their username on lifeofdiscipline.com, unless site is set: when they change it there, add site with the new
// one and change nothing else. The next fetch uses the new account only if one of its habits has their saved history.
const USERS = [
  { username: 'castawaypirate', displayName: 'CastawayPirate', habit: 'Noodling' },
  { username: 'barbalias', displayName: 'Barbalias', habit: 'USMLE STEP 1' },
  { username: 'Spl4sssh', displayName: 'Spl4sssh', habit: 'Creating Worlds' },
  { username: 'jimmy_hawkins', displayName: 'Jimmy_hawkins', habit: 'Research' }
];

// Hours a day. The pages make the weekly goal 7 days of it and each month's goal that month's days of it.
const GOALS = { daily: 5 };

// The group's time zone, set in common.js. data.json stops at the last day that is over there,
// so the charts never end on a half-logged day; that day is picked up by the next run.
// groupToday() is the date there, the same "today" the pages and the worker use.
const { GROUP_TIME_ZONE, groupToday, addDays, utcDate } = require('./common.js');

function lastFinishedDayUTC() {
  return utcDate(addDays(groupToday(), -1));
}

function startOfCurrentYearUTC() {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), 0, 1));
}

// The API isn't a public one and can change without notice. Errors say which it was: the site not answering,
// or an answer in a shape this script doesn't know (the API changed, so this script needs updating).
function apiChanged(who, what) {
  return new Error(`API changed for ${who}: ${what}`);
}

// The user's username on lifeofdiscipline.com (see USERS).
const siteName = user => user.site || user.username;

// The user as errors and logs name them: their username, and the one on the site when that differs.
const whoIs = user => siteName(user) === user.username ? user.username : `${user.username} (site: ${siteName(user)})`;

// The API's address for the user's profile.
function profileUrl(user) {
  return 'https://www.lifeofdiscipline.com/api/trpc/profile.getProfilePageForUsername?input='
    + encodeURIComponent(JSON.stringify({ username: siteName(user) }));
}

// Whether the user's site username in USERS was changed since data.json was written (before: their entry there, which
// keeps it as siteUsername; a data.json from before that fetched by the username itself).
function siteChanged(user, before) {
  if (!before) return false;
  const was = typeof before.siteUsername === 'string' ? before.siteUsername : before.username;
  return was !== siteName(user);
}

const sameTitle = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

// A habit counts as the user's renamed habit when it logs the same minutes as data.json on at least this share of the
// days either of them has minutes on. Logging late or fixing a few days still matches; another of their habits doesn't.
const RENAME_MATCH_SHARE = 0.9;

// The share of the days with minutes, in the saved history (dailyMinutes from startDate) or in the habit, on which the
// habit logs the same whole minutes as the history. 0 when neither has any minutes.
function historyMatch(habit, startDate, dailyMinutes) {
  const minutes = {};
  for (const e of Array.isArray(habit.heatmap) ? habit.heatmap : []) {
    if (typeof e?.day === 'string') minutes[e.day] = Math.round(Number(e.value) || 0);
  }
  let logged = 0, same = 0;
  dailyMinutes.forEach((saved, i) => {
    const now = minutes[addDays(startDate, i)] || 0;
    if (!saved && !now) return;
    logged++;
    if (saved === now) same++;
  });
  return logged ? same / logged : 0;
}

// The user's entry in data.json (saved, as it was), or null.
function savedUser(saved, username) {
  return (Array.isArray(saved?.users) && saved.users.find(u => u?.username === username)) || null;
}

// Whether user.habit in USERS was changed since data.json was written, to chart another habit. data.json keeps the
// title USERS had (configuredHabit); a data.json from before that has the habit's title, which was the same.
// A user not in data.json isn't a change: their habit is looked for by user.habit alone anyway.
function habitSwitched(user, before) {
  const was = typeof before?.configuredHabit === 'string' ? before.configuredHabit : before?.habitTitle;
  return typeof was === 'string' && !sameTitle(was, user.habit);
}

// Returns the user's habit from the API's answer. When their site username in USERS was changed (siteChanged), only the
// one habit whose history matches theirs in data.json, so a wrong username can't take over their chart, unless
// allowDrop (allow_history_drop) says their history changed on purpose. When their habit in USERS was changed
// (habitSwitched), only the one titled user.habit, so a title not on the site (yet) fails until it is, rather than the
// old habit being kept. Otherwise the one with its title in data.json (saved, as it was), else the one titled
// user.habit, else the one whose history matches theirs in data.json (they renamed it on the site).
function pickHabit(user, body, saved = null, allowDrop = false) {
  const { username, habit: wanted } = user;
  const who = whoIs(user);
  const data = body?.result?.data;
  if (!data || typeof data !== 'object') throw apiChanged(who, 'no result.data in the response');
  // What the site answers for a username nobody has, e.g. one its owner changed.
  if (data.profile === null) {
    throw new Error(`No account for ${who}: lifeofdiscipline.com has no user ${JSON.stringify(siteName(user))}. If they changed their username, set the new one as site in USERS in fetch-data.js`);
  }
  if (!Array.isArray(data.habits)) throw apiChanged(who, 'result.data.habits is missing or not a list');
  if (data.habits.some(h => typeof h?.title !== 'string')) throw apiChanged(who, 'a habit has no title');
  const before = savedUser(saved, username);
  const switched = habitSwitched({ habit: wanted }, before);
  const list = () => data.habits.map(h => JSON.stringify(h.title.trim())).join(', ') || 'none';
  if (siteChanged(user, before) && !allowDrop) {
    if (switched) {
      throw new Error(`Both changed for ${who}: USERS changed their site username and their habit at once, so neither can be checked. Change the site username, let a fetch run, then the habit`);
    }
    const matches = Array.isArray(before.dailyMinutes) && saved.startDate
      ? data.habits.filter(h => historyMatch(h, saved.startDate, before.dailyMinutes) >= RENAME_MATCH_SHARE) : [];
    if (matches.length !== 1) {
      throw new Error(`Not their account for ${who}: the site username in USERS changed, and ${matches.length ? 'more than one' : 'none'} of the account's habits has ${username}'s saved history (its habits: ${list()}). Check site in USERS in fetch-data.js. If their history really changed, run the workflow by hand with allow_history_drop ticked`);
    }
    return checkedHeatmap(who, matches[0]);
  }
  const titles = switched ? [wanted] : [before?.habitTitle, wanted].filter(t => typeof t === 'string');
  let habit = null;
  for (const title of titles) habit ||= data.habits.find(h => sameTitle(h.title, title));
  if (!habit && !switched && Array.isArray(before?.dailyMinutes) && saved.startDate) {
    const matches = data.habits.filter(h => historyMatch(h, saved.startDate, before.dailyMinutes) >= RENAME_MATCH_SHARE);
    if (matches.length === 1) habit = matches[0];
  }
  if (!habit) {
    if (switched) throw new Error(`Habit not found for ${who}: no habit titled ${JSON.stringify(wanted)}, the title USERS was changed to (their habits: ${list()}). Fix USERS in fetch-data.js`);
    throw new Error(`Habit not found for ${who}: no habit titled ${JSON.stringify(titles[0])} and none with their history (their habits: ${list()}). Update USERS in fetch-data.js`);
  }
  return checkedHeatmap(who, habit);
}

// The habit, once its heatmap is checked to be in the shape processHabit reads.
function checkedHeatmap(who, habit) {
  if (habit.heatmap != null && !Array.isArray(habit.heatmap)) throw apiChanged(who, 'the habit heatmap is not a list');
  for (const e of habit.heatmap || []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e?.day)) throw apiChanged(who, `heatmap day ${JSON.stringify(e?.day)} is not YYYY-MM-DD`);
    if (e.value != null && typeof e.value !== 'number') throw apiChanged(who, `heatmap value ${JSON.stringify(e.value)} is not a number`);
  }
  return habit;
}

async function fetchUserData(user, saved, allowDrop) {
  const who = whoIs(user);
  let res;
  try {
    res = await fetch(profileUrl(user), { headers: { 'User-Agent': USER_AGENT } });
  } catch (err) {
    throw new Error(`Site not reachable for ${who}: ${err.cause?.message || err.message}`);
  }
  // A username nobody has is a 200 with no profile (pickHabit), so a 404 means the API's address moved.
  if (res.status === 404) throw apiChanged(who, 'HTTP 404 (the profile endpoint is gone)');
  if (!res.ok) throw new Error(`Site error for ${who}: HTTP ${res.status}`);
  let body;
  try {
    body = await res.json();
  } catch (err) {
    throw apiChanged(who, 'the response is not JSON');
  }
  return pickHabit(user, body, saved, allowDrop);
}

async function fetchUserDataWithRetry(user, saved, allowDrop) {
  try {
    return await fetchUserData(user, saved, allowDrop);
  } catch (err) {
    console.error(`Retrying ${whoIs(user)} after error: ${err.message}`);
    await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
    return fetchUserData(user, saved, allowDrop);
  }
}

// user is the user's entry in USERS. configuredHabit is the title USERS had, to tell when it changes (habitSwitched),
// and siteUsername the username fetched, to tell when that changes (siteChanged).
function processHabit(user, habit, globalStart, globalEnd) {
  const { username, displayName, habit: configured } = user;
  const hm = habit.heatmap || [];
  const map = {};
  for (const e of hm) {
    map[e.day] = e.value || 0;
  }

  // Whole minutes, so totals over any range are exact; the pages turn them into hours (loadData in common.js)
  // and work out the weekly and monthly running totals from them (index.html).
  const dailyMinutes = [];
  const cur = new Date(globalStart);
  while (cur <= globalEnd) {
    dailyMinutes.push(Math.round(map[cur.toISOString().slice(0, 10)] || 0));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  return { username, displayName, siteUsername: siteName(user), habitTitle: habit.title.trim(), configuredHabit: configured.trim(), dailyMinutes };
}

// A user's minutes may drop this much over the days data.json already has before the new data is refused: the larger
// of HISTORY_DROP_MINUTES and HISTORY_DROP_SHARE of what they had. Logging late only adds minutes, so a bigger drop
// likely means the site lost data or answered with less of it, which would zero that history on the charts.
const HISTORY_DROP_MINUTES = 120;
const HISTORY_DROP_SHARE = 0.01;

// The users whose total minutes over the days in saved (data.json as it was) drop by more than the tolerance in users
// (the new data, starting at startDate), as messages. Users no longer in USERS aren't checked: dropping one is on purpose.
// Nor are the usernames in switched, whose habit USERS changed: their new habit's minutes aren't the old one's.
function historyDrops(saved, users, startDate, switched = []) {
  const drops = [];
  if (!saved || !Array.isArray(saved.users) || !saved.startDate) return drops;
  const offset = Math.round((utcDate(saved.startDate) - utcDate(startDate)) / 86400000);
  for (const old of saved.users) {
    const now = users.find(u => u.username === old.username);
    if (!now || switched.includes(old.username) || !Array.isArray(old.dailyMinutes)) continue;
    let before = 0, after = 0;
    old.dailyMinutes.forEach((minutes, i) => {
      before += minutes || 0;
      after += now.dailyMinutes[i + offset] || 0;
    });
    if (before - after > Math.max(HISTORY_DROP_MINUTES, before * HISTORY_DROP_SHARE)) {
      drops.push(`${old.username}: ${before} minutes over the saved days, now ${after}`);
    }
  }
  return drops;
}

// data.json as it is, or null when there is no readable one.
function savedData() {
  try {
    return JSON.parse(fs.readFileSync('data.json', 'utf8'));
  } catch (e) {
    return null;
  }
}

// The last day data.json has, or null when there is no readable data.json.
function savedEndDate() {
  return savedData()?.endDate || null;
}

async function main() {
  // The backup run (ONLY_IF_BEHIND, from fetch.yml's schedule) only fetches when the nightly run didn't bring
  // data.json up to the last finished day, so on a normal night it sends no requests at all.
  if (process.env.ONLY_IF_BEHIND === 'true') {
    const have = savedEndDate();
    const want = lastFinishedDayUTC().toISOString().slice(0, 10);
    if (have && have >= want) {
      console.log(`data.json already reaches ${have}, the last finished day: nothing to fetch`);
      return;
    }
    // Shown on the run's page: the nightly run the worker starts didn't happen or failed.
    console.log(`::warning::data.json ${have ? 'stops at ' + have : 'is missing'}, not ${want}: the nightly run didn't update it, so this backup run does`);
    // fetch.yml opens the "Nightly start failed" issue for this, once the data fetched here is committed.
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'caught_up=true\n');
  }

  if (process.env.SKIP_SLEEP !== 'true') await randomSleep(SLEEP_MIN, SLEEP_MAX);
  const saved = savedData();
  const allowDrop = process.env.ALLOW_HISTORY_DROP === 'true';
  const rawResults = await Promise.all(USERS.map(async u => {
    try {
      const habit = await fetchUserDataWithRetry(u, saved, allowDrop);
      return { user: u, habit };
    } catch (err) {
      console.error('Failed to fetch ' + whoIs(u) + ': ' + err.message);
      return null;
    }
  }));

  // Keep the last complete data.json rather than publish one with users missing.
  const validResults = rawResults.filter(Boolean);
  if (validResults.length !== USERS.length) {
    console.error(`Fetched ${validResults.length} of ${USERS.length} users; leaving data.json unchanged`);
    process.exit(1);
  }

  const lastDay = lastFinishedDayUTC();
  const lastDayStr = lastDay.toISOString().slice(0, 10);

  let globalStart = null;
  let unfinished = 0;
  for (const { habit } of validResults) {
    const hm = habit.heatmap || [];
    for (const e of hm) {
      const d = new Date(e.day + 'T00:00:00Z');
      if (d > lastDay) {
        unfinished++;
        continue;
      }
      if (!globalStart || d < globalStart) globalStart = d;
    }
  }
  if (unfinished) console.log(`Leaving out ${unfinished} entr${unfinished === 1 ? 'y' : 'ies'} after ${lastDayStr} (day not over yet in ${GROUP_TIME_ZONE})`);

  if (!globalStart || globalStart > lastDay) globalStart = startOfCurrentYearUTC();
  // Always run up to the last finished day, zero-filling days nobody logged.
  const globalEnd = lastDay < globalStart ? new Date(globalStart) : lastDay;

  const users = validResults.map(r => processHabit(r.user, r.habit, globalStart, globalEnd));
  const switched = USERS.filter(u => habitSwitched(u, savedUser(saved, u.username))).map(u => u.username);
  // Shown on the run's page. The pages show the new title from data.json, and the next fetch looks for it.
  for (const u of users) {
    const before = savedUser(saved, u.username);
    if (siteChanged({ username: u.username, site: u.siteUsername }, before)) console.log(`::notice::${u.username} is now fetched as ${JSON.stringify(u.siteUsername)} on lifeofdiscipline.com: USERS was changed`);
    const was = before?.habitTitle;
    if (switched.includes(u.username)) console.log(`::notice::${u.username} now charts ${JSON.stringify(u.habitTitle)}, not ${JSON.stringify(was)}: USERS was changed`);
    else if (was && was !== u.habitTitle) console.log(`::notice::${u.username} renamed their habit from ${JSON.stringify(was)} to ${JSON.stringify(u.habitTitle)}`);
  }

  // Keep the saved history rather than lose some of it, unless ALLOW_HISTORY_DROP says the drop is meant (old entries
  // were deleted or cut on the site): see fetch.yml's allow_history_drop. A habit switched in USERS isn't checked.
  const drops = historyDrops(saved, users, globalStart.toISOString().slice(0, 10), switched);
  if (drops.length) {
    console.error('History lost: ' + drops.join('; '));
    if (allowDrop) {
      console.log('ALLOW_HISTORY_DROP is set, so writing data.json anyway');
    } else {
      console.error('Leaving data.json unchanged. If the drop is meant, run the workflow by hand with allow_history_drop ticked.');
      process.exit(1);
    }
  }

  fs.writeFileSync('data.json', JSON.stringify({
    updatedAt: new Date().toISOString(),
    startDate: globalStart.toISOString().slice(0, 10),
    endDate: globalEnd.toISOString().slice(0, 10),
    goals: GOALS,
    users
  }, null, 2));
  console.log('Wrote data.json with ' + users.length + ' user(s)');
}

// node fetch-data.js fetches; loaded by the tests (tests/fetch-data.test.js), it only defines things.
if (require.main === module) main();
else module.exports = { pickHabit, habitSwitched, siteChanged, profileUrl, historyMatch, processHabit, historyDrops, lastFinishedDayUTC };
