// The goals page's sums (goals.js): what a goal has logged, what it still needs a day, and the suggestions.
// The worker's rules for saving goals are in worker.test.mjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts, plain } = require('./load-scripts.js');

// Sunday 6 Dec 2026 at noon in Athens. data.json runs 1 Nov to 5 Dec: nothing on 1-2 Nov, 300 minutes on 18 Nov,
// 120 on 5 Dec, 60 on every other day.
const NOW = Date.parse('2026-12-06T10:00:00Z');
const DAYS = 35;
const minutes = Array.from({ length: DAYS }, (_, i) => (i < 2 ? 0 : i === 17 ? 300 : i === DAYS - 1 ? 120 : 60));

function page(goals = {}) {
  const p = loadScripts(['common.js', 'goals.js'], { now: NOW });
  p.context.user = { username: 'castawaypirate', dailyMinutes: minutes, daily: minutes.map(m => m / 60) };
  p.context.savedGoals = goals;
  p.run(`DATA_START = new Date('2026-11-01T00:00:00Z'); dataEnd = '2026-12-05'; goals = savedGoals;`);
  return p;
}
const goal = (kind, start, end, mins, id = kind) => ({ id, kind, start, end, minutes: mins });

test('periodOf: this week (Monday to Sunday) and this month', () => {
  const { run } = page();
  assert.deepEqual(plain(run(`periodOf('week', '2026-12-06')`)), { start: '2026-11-30', end: '2026-12-06' });
  assert.deepEqual(plain(run(`periodOf('month', '2026-12-06')`)), { start: '2026-12-01', end: '2026-12-31' });
  assert.deepEqual(plain(run(`periodOf('month', '2028-02-10')`)), { start: '2028-02-01', end: '2028-02-29' });
});

test('loggedMinutes counts both ends, and days outside data.json as 0', () => {
  const { run } = page();
  assert.equal(run(`loggedMinutes(user, '2026-12-05', '2026-12-05')`), 120);
  assert.equal(run(`loggedMinutes(user, '2026-11-16', '2026-11-22')`), 660);
  assert.equal(run(`loggedMinutes(user, '2026-10-01', '2026-11-03')`), 60);
  assert.equal(run(`loggedMinutes(user, '2026-12-04', '2027-01-31')`), 180);
  assert.equal(run(`loggedMinutes(user, '2026-12-06', '2026-12-31')`), 0);
});

test('goalProgress: a running week goal', () => {
  const { run, context } = page();
  context.g = goal('week', '2026-11-30', '2026-12-06', 600);
  // 30 Nov to 5 Dec: 5 x 60 + 120 = 420 logged. Today is the only day left. Before 5 Dec came in, 300 were left over 2 days.
  assert.deepEqual(plain(run('goalProgress(user, g)')), { logged: 420, remaining: 180, firstLeft: '2026-12-06', daysLeft: 1, perDay: 180, was: 150, lastDayMinutes: 120 });
});

test('goalProgress: per day rounds up, so doing that much reaches the goal', () => {
  const { run, context } = page();
  context.g = goal('month', '2026-12-01', '2026-12-31', 1000);
  const p = plain(run('goalProgress(user, g)'));
  assert.equal(p.logged, 360);
  assert.equal(p.daysLeft, 26);
  assert.equal(p.perDay, 25); // 640 / 26 = 24.6
  assert.ok(p.perDay * p.daysLeft >= p.remaining);
  assert.equal(p.was, 29); // (640 + 120) / 27 = 28.1
});

test('goalProgress: reached, ended, and not started yet', () => {
  const { run, context } = page();
  context.g = goal('week', '2026-11-30', '2026-12-06', 300);
  let p = plain(run('goalProgress(user, g)'));
  assert.equal(p.remaining, -120);
  assert.equal(p.perDay, 0);
  assert.equal(p.was, null);

  context.g = goal('week', '2026-11-23', '2026-11-29', 600);
  p = plain(run('goalProgress(user, g)'));
  assert.deepEqual([p.logged, p.daysLeft, p.perDay, p.was], [420, 0, 0, null]);

  context.g = goal('custom', '2026-12-10', '2026-12-20', 1100);
  p = plain(run('goalProgress(user, g)'));
  assert.deepEqual([p.logged, p.firstLeft, p.daysLeft, p.perDay, p.was], [0, '2026-12-10', 11, 100, null]);
});

test('currentGoal, runningCustomGoals and isPast go by the date in Athens', () => {
  const week = goal('week', '2026-11-30', '2026-12-06', 600);
  const lastWeek = goal('week', '2026-11-23', '2026-11-29', 600, 'old');
  const month = goal('month', '2026-12-01', '2026-12-31', 3000);
  const later = goal('custom', '2026-12-01', '2026-12-31', 900, 'c1');
  const sooner = goal('custom', '2026-11-20', '2026-12-10', 900, 'c2');
  const ended = goal('custom', '2026-11-01', '2026-12-05', 900, 'c3');
  const endsToday = goal('custom', '2026-11-01', '2026-12-06', 900, 'c4');
  const { run } = page({ castawaypirate: [lastWeek, week, month, later, sooner, ended, endsToday] });
  assert.equal(run(`currentGoal(user, 'week').id`), 'week');
  assert.equal(run(`currentGoal(user, 'month').id`), 'month');
  assert.deepEqual(plain(run('runningCustomGoals(user).map(g => g.id)')), ['c4', 'c2', 'c1']);
  assert.equal(run(`isPast(goals.castawaypirate[0])`), true);
  assert.equal(run(`currentGoal({ username: 'barbalias' }, 'week')`), null);
});

test('periodSuggestions: past weeks with time logged, most recent first, the best marked', () => {
  const { run } = page();
  assert.deepEqual(plain(run(`periodSuggestions(user, 'week')`)), [
    { label: '23–29 Nov', minutes: 420, fills: 'total', best: false },
    { label: '16–22 Nov', minutes: 660, fills: 'total', best: true },
    { label: '9–15 Nov', minutes: 420, fills: 'total', best: false },
    { label: '2–8 Nov', minutes: 360, fills: 'total', best: false }
  ]);
  assert.deepEqual(plain(run(`periodSuggestions(user, 'month')`)), [
    { label: 'November', minutes: 1920, fills: 'total', best: false }
  ]);
});

test('customSuggestion: the same number of days just before the days left', () => {
  const { run } = page();
  assert.deepEqual(plain(run(`customSuggestion(user, '2026-11-03', '2026-12-08')`)), [
    { label: 'Previous 3 days (3–5 Dec)', minutes: 240, fills: 'plus' }
  ]);
  assert.deepEqual(plain(run(`customSuggestion(user, '2026-11-03', '2026-12-05')`)), []);
  assert.deepEqual(plain(run(`customSuggestion(user, '2026-11-03', '')`)), []);
  assert.deepEqual(plain(run(`customSuggestion(user, '', '2026-12-08')`)), []);
});

test('customSuggestion: a goal that starts on a later day goes by its own days', () => {
  const { run } = page();
  // Mon 14 Dec to Sun 20 Dec is 7 days: the 7 days up to 5 Dec are 29 Nov to 4 Dec at 60 and 5 Dec at 120.
  assert.deepEqual(plain(run(`customSuggestion(user, '2026-12-14', '2026-12-20')`)), [
    { label: 'Previous 7 days (29 Nov – 5 Dec)', minutes: 480, fills: 'plus' }
  ]);
  assert.deepEqual(plain(run(`customSuggestion(user, '2026-12-14', '2026-12-13')`)), []);
});

test('goalName', () => {
  const { run, context } = page();
  const name = g => { context.g = g; return run('goalName(user, g)'); };
  assert.equal(name(goal('week', '2026-11-30', '2026-12-06', 1)), 'Week 49 · 30 Nov – 6 Dec');
  assert.equal(name(goal('week', '2026-11-23', '2026-11-29', 1)), 'Week 48 · 23–29 Nov');
  assert.equal(name(goal('month', '2026-12-01', '2026-12-31', 1)), 'December');
  assert.equal(name(goal('month', '2027-01-01', '2027-01-31', 1)), 'January 2027');
  // The first day with time logged is 3 Nov, so a custom goal from then or before is all-time.
  assert.equal(name(goal('custom', '2026-11-03', '2026-12-31', 1)), 'Custom · all-time → 31 Dec');
  assert.equal(name(goal('custom', '2026-11-04', '2027-01-15', 1)), 'Custom · 4 Nov → 15 Jan 2027');
});

test('formatMinutes and formatShort', () => {
  const { run } = page();
  assert.equal(run('formatMinutes(74405)'), '1,240h 05m');
  assert.equal(run('formatMinutes(-5)'), '0h 00m');
  assert.equal(run('formatShort(0)'), '0h');
  assert.equal(run('formatShort(45)'), '45m');
  assert.equal(run('formatShort(120)'), '2h');
  assert.equal(run('formatShort(370)'), '6h 10m');
});
