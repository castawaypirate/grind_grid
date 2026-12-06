// fetch-data.js's checks on what lifeofdiscipline.com answers, and on what a fetch would do to data.json.
// Loading it doesn't fetch: main() runs only for `node fetch-data.js`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickHabit, processHabit, historyDrops, lastFinishedDayUTC } = require('../fetch-data.js');
const { groupToday, addDays } = require('../common.js');

const USER = { username: 'castawaypirate', habit: 'Noodling' };
const answer = habits => ({ result: { data: { habits } } });
const noodling = { title: 'Noodling', heatmap: [{ day: '2026-12-05', value: 90 }] };

test('pickHabit finds the habit by title, ignoring case and spaces around it', () => {
  const other = { title: 'Reading', heatmap: [] };
  assert.equal(pickHabit(USER, answer([other, noodling])), noodling);
  const loose = { title: '  noodLING ', heatmap: [] };
  assert.equal(pickHabit(USER, answer([other, loose])), loose);
});

test('pickHabit: a renamed habit is "Habit not found", listing the user\'s habits', () => {
  assert.throws(() => pickHabit(USER, answer([{ title: ' Reading ' }, { title: 'Gym' }])),
    { message: /^Habit not found for castawaypirate: .*"Noodling".*"Reading", "Gym"/ });
  assert.throws(() => pickHabit(USER, answer([])), { message: /their habits: none/ });
});

test('pickHabit: an answer in another shape is "API changed"', () => {
  const changed = [
    ['no result.data', {}],
    ['no result.data', null],
    ['no result.data', { result: { data: 'x' } }],
    ['habits is missing or not a list', { result: { data: {} } }],
    ['habits is missing or not a list', { result: { data: { habits: {} } } }],
    ['a habit has no title', answer([noodling, { heatmap: [] }])],
    ['a habit has no title', answer([null])],
    ['heatmap is not a list', answer([{ title: 'Noodling', heatmap: {} }])],
    ['is not YYYY-MM-DD', answer([{ title: 'Noodling', heatmap: [{ day: '5/12/2026', value: 1 }] }])],
    ['is not YYYY-MM-DD', answer([{ title: 'Noodling', heatmap: [null] }])],
    ['is not a number', answer([{ title: 'Noodling', heatmap: [{ day: '2026-12-05', value: '90' }] }])]
  ];
  for (const [what, body] of changed) {
    assert.throws(() => pickHabit(USER, body), { message: new RegExp('^API changed for castawaypirate: .*' + what) }, what);
  }
});

test('pickHabit accepts a habit with no heatmap and entries with no value', () => {
  assert.doesNotThrow(() => pickHabit(USER, answer([{ title: 'Noodling' }])));
  assert.doesNotThrow(() => pickHabit(USER, answer([{ title: 'Noodling', heatmap: [{ day: '2026-12-05', value: null }] }])));
});

test('processHabit gives whole minutes for every day of the range, 0 for days not logged', () => {
  const habit = { title: ' Noodling ', heatmap: [{ day: '2026-12-01', value: 30.4 }, { day: '2026-12-03', value: null }, { day: '2026-12-04', value: 59.6 }, { day: '2026-11-01', value: 5 }] };
  const user = processHabit('castawaypirate', 'CastawayPirate', habit, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-04T00:00:00Z'));
  assert.deepEqual(user, { username: 'castawaypirate', displayName: 'CastawayPirate', habitTitle: 'Noodling', dailyMinutes: [30, 0, 0, 60] });
});

test('lastFinishedDayUTC is the day before today in Athens', () => {
  assert.equal(lastFinishedDayUTC().toISOString(), addDays(groupToday(), -1) + 'T00:00:00.000Z');
});

// Saved data.json: two users from 2026-12-01, 4 days each.
const saved = {
  startDate: '2026-12-01',
  users: [
    { username: 'a', dailyMinutes: [600, 600, 600, 600] },
    { username: 'b', dailyMinutes: [60, 0, 0, 0] }
  ]
};
const fetched = (a, b) => [{ username: 'a', dailyMinutes: a }, { username: 'b', dailyMinutes: b }];

test('historyDrops: more data, or late logging, is no drop', () => {
  assert.deepEqual(historyDrops(saved, fetched([600, 600, 600, 600, 30], [60, 0, 0, 0, 0]), '2026-12-01'), []);
  assert.deepEqual(historyDrops(saved, fetched([600, 900, 600, 600, 0], [60, 45, 0, 0, 0]), '2026-12-01'), []);
});

test('historyDrops: a small correction is allowed, up to 120 minutes or 1% of the user\'s total', () => {
  // a has 2400 minutes: 1% is 24, so 120 is the limit.
  assert.deepEqual(historyDrops(saved, fetched([600, 600, 600, 480], [60, 0, 0, 0]), '2026-12-01'), []);
  assert.equal(historyDrops(saved, fetched([600, 600, 600, 479], [60, 0, 0, 0]), '2026-12-01').length, 1);
  // b loses all 60 of their minutes: under 120, so allowed.
  assert.deepEqual(historyDrops(saved, fetched([600, 600, 600, 600], [0, 0, 0, 0]), '2026-12-01'), []);
});

test('historyDrops: a user zeroed is refused, and only that user is named', () => {
  const drops = historyDrops(saved, fetched([0, 0, 0, 0], [60, 0, 0, 0]), '2026-12-01');
  assert.deepEqual(drops, ['a: 2400 minutes over the saved days, now 0']);
});

test('historyDrops lines the days up when the new data starts on another day', () => {
  // Starts 2 days earlier: the saved days are at index 2 on.
  assert.deepEqual(historyDrops(saved, fetched([5, 5, 600, 600, 600, 600], [0, 0, 60, 0, 0, 0]), '2026-11-29'), []);
  // Starts 2 days later: the first two saved days are gone.
  assert.equal(historyDrops(saved, fetched([600, 600], [0, 0]), '2026-12-03').length, 1);
});

test('historyDrops skips users no longer fetched, and a missing or broken data.json', () => {
  assert.deepEqual(historyDrops(saved, [{ username: 'b', dailyMinutes: [60, 0, 0, 0] }], '2026-12-01'), []);
  assert.deepEqual(historyDrops(null, fetched([], []), '2026-12-01'), []);
  assert.deepEqual(historyDrops({}, fetched([], []), '2026-12-01'), []);
  assert.deepEqual(historyDrops({ startDate: '2026-12-01', users: [{ username: 'a' }] }, fetched([], []), '2026-12-01'), []);
});
