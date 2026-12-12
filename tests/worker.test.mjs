// worker/worker.js in Node, with a fake GitHub (fake-github.mjs) and a fake PASSCODE_LIMITER.
// The clock is fixed at Sunday 6 Dec 2026, noon in Athens, for the goal rules.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/worker.js';
import { fakeGitHub, makeEnv, call } from './fake-github.mjs';

mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T10:00:00Z') });

const U = 'castawaypirate';
const NOTES = { [U]: { '2026-11-01': 'Athens expedition' } };
const quiet = t => t.mock.method(console, 'error', () => {});

// --- Notes ---

test('GET /notes: the notes alone, or with ?revisions their revisions too', async () => {
  fakeGitHub({ 'notes.json': { ...NOTES, _revisions: { [U]: { '2026-11-01': 2 } } } });
  const env = makeEnv();
  assert.deepEqual((await call(worker, env, 'GET', '/notes')).json, NOTES);
  assert.deepEqual((await call(worker, env, 'GET', '/notes?revisions')).json, { notes: NOTES, revisions: { [U]: { '2026-11-01': 2 } } });
});

test('a note save with the right revision saves, as one commit, and raises the revision', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  const r = await call(worker, makeEnv(), 'POST', '/notes', { username: U, date: '2026-11-01', text: '  edited  ', rev: 0 });
  assert.deepEqual([r.status, r.json], [200, { ok: true, rev: 1 }]);
  assert.deepEqual(gh.data('notes.json'), { [U]: { '2026-11-01': 'edited' }, _revisions: { [U]: { '2026-11-01': 1 } } });
  assert.deepEqual(gh.commits, [{ file: 'notes.json', message: `chore: update note for ${U} on 2026-11-01`, branch: 'main' }]);
});

test('a note save on an older revision is refused with the note as it is now', async () => {
  const gh = fakeGitHub({ 'notes.json': { ...NOTES, _revisions: { [U]: { '2026-11-01': 3 } } } });
  const env = makeEnv();
  let r = await call(worker, env, 'POST', '/notes', { username: U, date: '2026-11-01', text: 'stale', rev: 2 });
  assert.deepEqual([r.status, r.json.text, r.json.rev], [409, 'Athens expedition', 3]);
  // A save sent again (its answer lost) finds its own text there: no conflict, no commit.
  r = await call(worker, env, 'POST', '/notes', { username: U, date: '2026-11-01', text: 'Athens expedition', rev: 0 });
  assert.deepEqual([r.status, r.json.rev], [200, 3]);
  // A page from before revisions sends none: saved unchecked.
  r = await call(worker, env, 'POST', '/notes', { username: U, date: '2026-11-01', text: 'old page' });
  assert.deepEqual([r.status, r.json.rev], [200, 4]);
  assert.equal(gh.commits.length, 1);
});

test('a note delete raises the revision, so a draft from before it is refused', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  const env = makeEnv();
  let r = await call(worker, env, 'POST', '/notes', { username: U, date: '2026-11-01', text: '', rev: 0 });
  assert.deepEqual([r.status, r.json.rev], [200, 1]);
  assert.deepEqual(gh.data('notes.json'), { _revisions: { [U]: { '2026-11-01': 1 } } });
  r = await call(worker, env, 'POST', '/notes', { username: U, date: '2026-11-01', text: 'draft', rev: 0 });
  assert.deepEqual([r.status, r.json.text, r.json.rev], [409, '', 1]);
});

test('the first note save creates notes.json', async () => {
  const gh = fakeGitHub();
  const r = await call(worker, makeEnv(), 'POST', '/notes', { username: U, date: '2026-12-01', text: 'hello', rev: 0 });
  assert.equal(r.status, 200);
  assert.equal(gh.data('notes.json')[U]['2026-12-01'], 'hello');
});

test('a save that lands between the read and the write: read again, keeping both', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  gh.beforePut = () => gh.put('notes.json', { ...NOTES, barbalias: { '2026-12-01': 'other' } });
  const r = await call(worker, makeEnv(), 'POST', '/notes', { username: U, date: '2026-12-01', text: 'mine', rev: 0 });
  assert.equal(r.status, 200);
  const notes = gh.data('notes.json');
  assert.equal(notes[U]['2026-12-01'], 'mine');
  assert.equal(notes.barbalias['2026-12-01'], 'other');
});

test('the same note changed between the read and the write: the retry gives 409', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  gh.beforePut = () => gh.put('notes.json', { [U]: { '2026-12-01': 'phone' }, _revisions: { [U]: { '2026-12-01': 1 } } });
  const r = await call(worker, makeEnv(), 'POST', '/notes', { username: U, date: '2026-12-01', text: 'laptop', rev: 0 });
  assert.deepEqual([r.status, r.json.text, r.json.rev], [409, 'phone', 1]);
});

test('bad note saves are 400 and write nothing', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  const env = makeEnv();
  const bad = [
    { username: 'nobody', date: '2026-12-01', text: 'x' },
    { username: U, date: '2026-02-30', text: 'x' },
    { username: U, date: '2026-12-01', text: 5 },
    { username: U, date: '2026-12-01', text: 'x'.repeat(201) },
    ...['1', -1, 1.5, null, true].map(rev => ({ username: U, date: '2026-12-01', text: 'x', rev }))
  ];
  for (const body of bad) assert.equal((await call(worker, env, 'POST', '/notes', body)).status, 400, JSON.stringify(body));
  assert.equal((await call(worker, env, 'POST', '/notes', '{')).status, 400);
  assert.equal((await call(worker, env, 'POST', '/notes', 'null')).status, 400);
  assert.equal(gh.commits.length, 0);
});

// --- Meetings ---

test('meetings: set, move and remove, each one commit', async () => {
  const gh = fakeGitHub({ 'meetings.json': { '2026-12-01': '18:00' } });
  const env = makeEnv();
  assert.equal((await call(worker, env, 'POST', '/meetings', { date: '2026-12-08', time: '19:00', expected: '' })).status, 200);
  assert.equal((await call(worker, env, 'POST', '/meetings', { date: '2026-12-03', time: '20:30', from: '2026-12-01', expected: '', fromExpected: '18:00' })).status, 200);
  assert.deepEqual(gh.data('meetings.json'), { '2026-12-03': '20:30', '2026-12-08': '19:00' });
  assert.equal((await call(worker, env, 'POST', '/meetings', { date: '2026-12-08', time: '', expected: '19:00' })).status, 200);
  assert.deepEqual(gh.data('meetings.json'), { '2026-12-03': '20:30' });
  assert.deepEqual(gh.commits.map(c => c.message), [
    'chore: set meeting on 2026-12-08 at 19:00',
    'chore: move meeting from 2026-12-01 to 2026-12-03 at 20:30',
    'chore: remove meeting on 2026-12-08'
  ]);
  assert.deepEqual((await call(worker, env, 'GET', '/meetings')).json, { '2026-12-03': '20:30' });
});

test('meetings: a day someone else changed is 409, naming the day', async () => {
  const gh = fakeGitHub({ 'meetings.json': { '2026-12-01': '18:00', '2026-12-03': '10:00' } });
  const env = makeEnv();
  let r = await call(worker, env, 'POST', '/meetings', { date: '2026-12-01', time: '19:00', expected: '17:00' });
  assert.deepEqual([r.status, r.json.date], [409, '2026-12-01']);
  // Moving onto a day that has a meeting.
  r = await call(worker, env, 'POST', '/meetings', { date: '2026-12-03', time: '19:00', from: '2026-12-01' });
  assert.deepEqual([r.status, r.json.date], [409, '2026-12-03']);
  // Moving a meeting that changed on the day it moves from.
  r = await call(worker, env, 'POST', '/meetings', { date: '2026-12-05', time: '19:00', from: '2026-12-01', expected: '', fromExpected: '17:00' });
  assert.deepEqual([r.status, r.json.date], [409, '2026-12-01']);
  assert.equal(gh.commits.length, 0);
});

test('meetings: no change, no commit; bad requests are 400', async () => {
  const gh = fakeGitHub({ 'meetings.json': { '2026-12-01': '18:00' } });
  const env = makeEnv();
  assert.equal((await call(worker, env, 'POST', '/meetings', { date: '2026-12-01', time: '18:00' })).status, 200);
  const bad = [
    { date: 'bad', time: '10:00' },
    { date: '2026-12-01', time: '24:00' },
    { date: '2026-12-01' },
    { date: '2026-12-01', time: '10:00', from: '2026-13-01' },
    { date: '2026-12-01', time: '10:00', expected: '9:00' },
    { date: '2026-12-01', time: '10:00', fromExpected: '' }
  ];
  for (const body of bad) assert.equal((await call(worker, env, 'POST', '/meetings', body)).status, 400, JSON.stringify(body));
  assert.equal(gh.commits.length, 0);
});

// --- Goals ---

const week = { kind: 'week', start: '2026-11-30', end: '2026-12-06', minutes: 600 };
const custom = (end, minutes = 60) => ({ kind: 'custom', start: '2026-12-06', end, minutes });
const setGoal = (env, goal, username = U) => call(worker, env, 'POST', '/goals', { username, action: 'set', goal });

test('goals: this week\'s and this month\'s goal can be set, and replace the one already set', async () => {
  const gh = fakeGitHub();
  const env = makeEnv();
  let r = await setGoal(env, week);
  assert.equal(r.status, 200);
  r = await setGoal(env, { ...week, minutes: 900 });
  assert.deepEqual(r.json.goals.map(g => g.minutes), [900]);
  r = await setGoal(env, { kind: 'month', start: '2026-12-01', end: '2026-12-31', minutes: 6000 });
  assert.deepEqual(r.json.goals.map(g => g.kind), ['week', 'month']);
  assert.deepEqual(gh.data('goals.json')[U].map(g => g.kind), ['week', 'month']);
  assert.equal(gh.commits.at(-1).message, `chore: set month goal for ${U} (2026-12-01 to 2026-12-31)`);
  assert.deepEqual((await call(worker, env, 'GET', '/goals')).json, gh.data('goals.json'));
});

test('goals: only this week, this month, and custom deadlines up to 3 months ahead', async () => {
  fakeGitHub();
  const env = makeEnv();
  const refused = [
    { ...week, start: '2026-11-23', end: '2026-11-29' },
    { ...week, start: '2026-12-07', end: '2026-12-13' },
    { ...week, end: '2026-12-05' },
    { kind: 'month', start: '2026-11-01', end: '2026-11-30', minutes: 60 },
    { kind: 'month', start: '2026-12-01', end: '2026-12-30', minutes: 60 },
    custom('2026-12-05'),
    custom('2027-03-07'),
    { ...custom('2026-12-20'), start: '2026-12-21' },
    { ...custom('2027-03-07'), start: '2027-03-07' },
    { ...week, minutes: 0 },
    { ...week, minutes: 1.5 },
    { ...week, minutes: 7 * 1440 + 1 },
    { ...week, kind: 'year' },
    { ...week, start: '2026-12-32' }
  ];
  for (const goal of refused) assert.equal((await setGoal(env, goal)).status, 400, JSON.stringify(goal));
  assert.equal((await setGoal(env, custom('2027-03-06'))).status, 200);
  assert.equal((await setGoal(env, { ...custom('2026-12-06'), start: '2025-01-01', minutes: 7 * 1440 })).status, 200);
  assert.equal((await setGoal(env, { ...week, minutes: 7 * 1440 })).status, 200);
});

test('goals: a custom goal may start on a later day, up to its deadline, and counts as running', async () => {
  fakeGitHub();
  const env = makeEnv();
  assert.equal((await setGoal(env, { ...custom('2026-12-20', 7 * 1440 + 1), start: '2026-12-14' })).status, 400);
  assert.equal((await setGoal(env, { ...custom('2026-12-20'), start: '2026-12-14' })).status, 200);
  assert.equal((await setGoal(env, { ...custom('2027-03-06'), start: '2027-03-06' })).status, 200);
  assert.equal((await setGoal(env, custom('2026-12-10'))).status, 200);
  const r = await setGoal(env, { ...custom('2027-01-31'), start: '2027-01-01' });
  assert.deepEqual([r.status, r.json.error], [409, 'There are already 3 custom goals running']);
});

test('goals: at most 3 custom goals running; edit and delete by id', async () => {
  const gh = fakeGitHub({ 'goals.json': { [U]: [{ id: 'ended', kind: 'custom', start: '2026-11-01', end: '2026-12-05', minutes: 60 }] } });
  const env = makeEnv();
  for (const end of ['2026-12-10', '2026-12-20', '2026-12-30']) assert.equal((await setGoal(env, custom(end))).status, 200);
  let r = await setGoal(env, custom('2027-01-10'));
  assert.deepEqual([r.status, r.json.error], [409, 'There are already 3 custom goals running']);

  const id = gh.data('goals.json')[U].find(g => g.end === '2026-12-20').id;
  r = await setGoal(env, { ...custom('2026-12-25', 120), id });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.goals.find(g => g.id === id), { id, ...custom('2026-12-25', 120) });
  assert.equal((await setGoal(env, { ...custom('2026-12-25'), id: 'ended' })).status, 409);
  assert.equal((await setGoal(env, { ...custom('2026-12-25'), id: 'gone' })).status, 409);

  r = await call(worker, env, 'POST', '/goals', { username: U, action: 'delete', id });
  assert.equal(r.status, 200);
  assert.ok(!gh.data('goals.json')[U].some(g => g.id === id));
  r = await call(worker, env, 'POST', '/goals', { username: U, action: 'delete', id });
  assert.deepEqual([r.status, r.json.error], [409, 'That goal was already deleted']);
});

test('goals: bad requests are 400 and write nothing', async () => {
  const gh = fakeGitHub({ 'goals.json': {} });
  const env = makeEnv();
  const bad = [
    { username: U, action: 'set' },
    { username: U, action: 'set', goal: null },
    { username: U, action: 'set', goal: [] },
    { username: U, action: 'set', goal: 5 },
    { username: U, action: 'set', goal: { ...week, id: 5 } },
    { username: U },
    { username: U, action: 'nope', goal: week },
    { username: U, action: 'delete' },
    { username: 'nobody', action: 'set', goal: week },
    null,
    'x'
  ];
  for (const body of bad) assert.equal((await call(worker, env, 'POST', '/goals', JSON.stringify(body))).status, 400, JSON.stringify(body));
  assert.equal((await call(worker, env, 'POST', '/goals', '{')).status, 400);
  assert.equal(gh.commits.length, 0);
});

// --- Passcode, limiter, routes, CORS and errors ---

test('a wrong passcode is 401; past the limiter\'s count it is 429 before the passcode is checked', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  const env = makeEnv();
  assert.equal((await call(worker, env, 'POST', '/verify', undefined, { passcode: 'nope' })).status, 401);
  assert.equal((await call(worker, env, 'POST', '/verify', undefined, { passcode: null })).status, 401);
  assert.deepEqual((await call(worker, env, 'POST', '/verify')).json, { ok: true });
  assert.equal((await call(worker, makeEnv({ NOTES_PASSCODE: '' }), 'POST', '/verify', undefined, { passcode: '' })).status, 401);
  env.PASSCODE_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await call(worker, env, 'POST', '/notes', { username: U, date: '2026-12-01', text: 'x' })).status, 429);
  assert.equal(gh.commits.length, 0);
});

test('unknown routes are 404; OPTIONS answers CORS for the site and localhost only', async () => {
  fakeGitHub();
  const env = makeEnv();
  assert.equal((await call(worker, env, 'GET', '/nothing')).status, 404);
  assert.equal((await call(worker, env, 'POST', '/nothing')).status, 404);
  assert.equal((await call(worker, env, 'GET', '/verify')).status, 404);
  let r = await call(worker, env, 'OPTIONS', '/notes');
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://castawaypirate.github.io');
  r = await call(worker, env, 'OPTIONS', '/notes', undefined, { origin: 'http://localhost:8000' });
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8000');
  r = await call(worker, env, 'OPTIONS', '/notes', undefined, { origin: 'https://example.com' });
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
});

test('GitHub down or failing is 502 "Could not reach GitHub"; a bug in the worker is 500', async t => {
  quiet(t);
  const gh = fakeGitHub();
  const env = makeEnv();
  gh.override = () => { throw new Error('network down'); };
  assert.deepEqual(Object.values(await call(worker, env, 'GET', '/goals')).slice(0, 2), [502, { error: 'Could not reach GitHub' }]);
  gh.override = () => new Response('', { status: 500 });
  assert.equal((await call(worker, env, 'POST', '/goals', { username: U, action: 'set', goal: week })).status, 502);
  // A sha conflict every time: gives up after 3 tries.
  gh.override = (_url, options) => options.method === 'PUT' ? new Response('{}', { status: 409 }) : Response.json({ content: btoa('{}'), sha: 'x' });
  assert.equal((await call(worker, env, 'POST', '/goals', { username: U, action: 'set', goal: week })).status, 502);
  assert.equal(gh.requests.filter(r => r.method === 'PUT').length, 3);
  // goals.json in a shape the worker doesn't expect.
  gh.override = () => Response.json({ content: btoa(`{"${U}": 5}`), sha: 'x' });
  assert.deepEqual(Object.values(await call(worker, env, 'POST', '/goals', { username: U, action: 'set', goal: week })).slice(0, 2), [500, { error: 'Server error' }]);
  assert.equal((await call(worker, makeEnv({ PASSCODE_LIMITER: undefined }), 'POST', '/verify')).status, 500);
});

// --- The nightly start ---

test('scheduled starts fetch.yml on main with random_delay', async () => {
  const gh = fakeGitHub();
  gh.override = () => new Response(null, { status: 204 });
  await worker.scheduled({ cron: '7 22 * * *' }, makeEnv());
  const [req] = gh.requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://api.github.com/repos/castawaypirate/grind_grid/actions/workflows/fetch.yml/dispatches');
  assert.equal(req.headers.Authorization, 'Bearer token');
  assert.deepEqual(JSON.parse(req.body), { ref: 'main', inputs: { random_delay: 'true' } });
});

test('scheduled throws when GitHub refuses, so the run shows as failed in the worker\'s logs', async () => {
  const gh = fakeGitHub();
  gh.override = () => new Response('{"message":"Resource not accessible by personal access token"}', { status: 403 });
  await assert.rejects(worker.scheduled({ cron: '7 22 * * *' }, makeEnv()), { message: /HTTP 403 .*Resource not accessible/ });
});

// --- Refresh now ---

test('POST /refresh starts fetch.yml at once, with the passcode', async () => {
  const gh = fakeGitHub();
  gh.override = () => new Response(null, { status: 204 });
  const env = makeEnv();
  const r = await call(worker, env, 'POST', '/refresh');
  assert.equal(r.status, 202);
  const req = gh.requests.at(-1);
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://api.github.com/repos/castawaypirate/grind_grid/actions/workflows/fetch.yml/dispatches');
  assert.equal(req.headers.Authorization, 'Bearer token');
  assert.deepEqual(JSON.parse(req.body), { ref: 'main', inputs: { random_delay: 'false' } });
});

test('POST /refresh needs the passcode and the limiter, and dispatches nothing otherwise', async () => {
  const gh = fakeGitHub();
  gh.override = () => new Response(null, { status: 204 });
  const env = makeEnv();
  assert.equal((await call(worker, env, 'POST', '/refresh', undefined, { passcode: 'nope' })).status, 401);
  env.PASSCODE_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await call(worker, env, 'POST', '/refresh')).status, 429);
  assert.equal(gh.requests.length, 0);
});

test('POST /refresh reports a refused dispatch as 502', async t => {
  quiet(t);
  const gh = fakeGitHub();
  gh.override = () => new Response('{"message":"Resource not accessible by personal access token"}', { status: 403 });
  const r = await call(worker, makeEnv(), 'POST', '/refresh');
  assert.deepEqual([r.status, r.json], [502, { error: 'Could not reach GitHub' }]);
});
