// The worker's copy of each file in KV (GITHUB_CACHE), sent back to GitHub by ETag so an unchanged file is a 304.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/worker.js';
import { fakeGitHub, fakeKV, makeEnv, call } from './fake-github.mjs';

mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T10:00:00Z') });

const U = 'castawaypirate';
const NOTES = { [U]: { '2026-11-01': 'Athens expedition' } };
const reads = gh => gh.requests.filter(r => r.method === 'GET');

test('the second read sends the ETag, gets a 304 and answers from the copy', async () => {
  const gh = fakeGitHub({ 'meetings.json': { '2026-12-08': '19:00' } });
  const kv = fakeKV();
  const env = makeEnv({ GITHUB_CACHE: kv });
  assert.deepEqual((await call(worker, env, 'GET', '/meetings')).json, { '2026-12-08': '19:00' });
  assert.equal(reads(gh)[0].headers['If-None-Match'], undefined);
  assert.equal(kv.data('contents:meetings.json').etag, 'W/"' + gh.files['meetings.json'].sha + '"');

  assert.deepEqual((await call(worker, env, 'GET', '/meetings')).json, { '2026-12-08': '19:00' });
  assert.equal(reads(gh)[1].headers['If-None-Match'], kv.data('contents:meetings.json').etag);
});

test('a file changed since the copy is read again, and the copy updated', async () => {
  const gh = fakeGitHub({ 'meetings.json': { '2026-12-08': '19:00' } });
  const kv = fakeKV();
  const env = makeEnv({ GITHUB_CACHE: kv });
  await call(worker, env, 'GET', '/meetings');
  gh.put('meetings.json', { '2026-12-09': '20:00' }); // a commit made elsewhere
  assert.deepEqual((await call(worker, env, 'GET', '/meetings')).json, { '2026-12-09': '20:00' });
  assert.deepEqual(kv.data('contents:meetings.json').data, { '2026-12-09': '20:00' });
});

test('an older copy from KV (not yet caught up) still gives the file as it is', async () => {
  const gh = fakeGitHub({ 'goals.json': { [U]: [] } });
  const kv = fakeKV({ 'contents:goals.json': { etag: 'W/"old"', data: { [U]: [{ id: 'stale' }] }, sha: 'old' } });
  const r = await call(worker, makeEnv({ GITHUB_CACHE: kv }), 'GET', '/goals');
  assert.deepEqual(r.json, { [U]: [] });
  assert.equal(reads(gh)[0].headers['If-None-Match'], 'W/"old"');
});

test('saves read through the copy too, and a 304 gives the sha to write on', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  const kv = fakeKV();
  const env = makeEnv({ GITHUB_CACHE: kv });
  await call(worker, env, 'GET', '/notes');
  const r = await call(worker, env, 'POST', '/notes', { username: U, date: '2026-12-01', text: 'hello', rev: 0 });
  assert.equal(r.status, 200);
  assert.equal(gh.commits.length, 1);
  assert.deepEqual(gh.data('notes.json')[U], { '2026-11-01': 'Athens expedition', '2026-12-01': 'hello' });
  // The read before the write was a 304: it sent the ETag of the read before it.
  assert.equal(reads(gh)[1].headers['If-None-Match'], 'W/"sha1"');
  // The next read sees the new file, not the copy from before the save.
  assert.equal((await call(worker, env, 'GET', '/notes')).json[U]['2026-12-01'], 'hello');
});

test('a sha conflict after a 304 reads again and saves', async () => {
  const gh = fakeGitHub({ 'notes.json': NOTES });
  const env = makeEnv({ GITHUB_CACHE: fakeKV() });
  await call(worker, env, 'GET', '/notes');
  gh.beforePut = () => gh.put('notes.json', { ...NOTES, barbalias: { '2026-12-01': 'other' } });
  const r = await call(worker, env, 'POST', '/notes', { username: U, date: '2026-12-01', text: 'mine', rev: 0 });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(gh.data('notes.json')).sort(), ['_revisions', 'barbalias', U]);
});

test('KV failing, a bad copy, or no binding: reads go to GitHub as before', async t => {
  t.mock.method(console, 'error', () => {});
  const gh = fakeGitHub({ 'meetings.json': { '2026-12-08': '19:00' } });
  const kv = fakeKV();
  kv.fail = true;
  assert.equal((await call(worker, makeEnv({ GITHUB_CACHE: kv }), 'GET', '/meetings')).status, 200);
  kv.fail = false;
  kv.store.set('contents:meetings.json', JSON.stringify({ etag: 5 }));
  assert.equal((await call(worker, makeEnv({ GITHUB_CACHE: kv }), 'GET', '/meetings')).status, 200);
  assert.equal((await call(worker, makeEnv(), 'GET', '/meetings')).status, 200);
  assert.ok(reads(gh).slice(0, 2).every(r => r.headers['If-None-Match'] === undefined));
  assert.equal(reads(gh)[2].headers['If-None-Match'], undefined);
});

test('a file that doesn\'t exist reads as empty, with nothing kept', async () => {
  const gh = fakeGitHub();
  const kv = fakeKV();
  assert.deepEqual((await call(worker, makeEnv({ GITHUB_CACHE: kv }), 'GET', '/goals')).json, {});
  assert.equal(kv.store.size, 0);
  assert.equal(reads(gh).length, 1);
});
