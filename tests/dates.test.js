// The date helpers in common.js, which the pages, fetch-data.js and the worker all use.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts } = require('./load-scripts.js');

const at = iso => Date.parse(iso);
const common = (now = at('2026-12-06T12:00:00Z')) => loadScripts(['common.js'], { now }).context;

test('groupToday turns over at midnight in Athens, not UTC', () => {
  // Winter: Athens is UTC+2.
  assert.equal(common(at('2026-12-06T21:59:59Z')).groupToday(), '2026-12-06');
  assert.equal(common(at('2026-12-06T22:00:00Z')).groupToday(), '2026-12-07');
  // Summer: UTC+3.
  assert.equal(common(at('2026-07-01T20:59:59Z')).groupToday(), '2026-07-01');
  assert.equal(common(at('2026-07-01T21:00:00Z')).groupToday(), '2026-07-02');
});

test('addDays', () => {
  const c = common();
  assert.equal(c.addDays('2026-12-06', 1), '2026-12-07');
  assert.equal(c.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(c.addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(c.addDays('2028-03-01', -1), '2028-02-29');
  assert.equal(c.addDays('2026-12-06', 0), '2026-12-06');
  assert.equal(c.addDays('2026-12-06', -400), '2025-11-01');
  // Days are UTC dates, so a daylight saving change doesn't shift them.
  assert.equal(c.addDays('2026-03-28', 2), '2026-03-30');
  assert.equal(c.addDays('2026-10-24', 2), '2026-10-26');
});

test('daysInRange counts both ends', () => {
  const c = common();
  assert.equal(c.daysInRange('2026-12-06', '2026-12-06'), 1);
  assert.equal(c.daysInRange('2026-12-01', '2026-12-31'), 31);
  assert.equal(c.daysInRange('2026-03-28', '2026-03-30'), 3);
  assert.equal(c.daysInRange('2026-01-01', '2026-12-31'), 365);
});

test('weekStartOf gives the Monday', () => {
  const c = common();
  assert.equal(c.weekStartOf('2026-11-30'), '2026-11-30'); // a Monday
  assert.equal(c.weekStartOf('2026-12-06'), '2026-11-30'); // a Sunday
  assert.equal(c.weekStartOf('2026-12-02'), '2026-11-30');
  assert.equal(c.weekStartOf('2027-01-01'), '2026-12-28'); // across a year
});

test('monthEndOf', () => {
  const c = common();
  assert.equal(c.monthEndOf('2026-12-06'), '2026-12-31');
  assert.equal(c.monthEndOf('2026-02-01'), '2026-02-28');
  assert.equal(c.monthEndOf('2028-02-15'), '2028-02-29');
  assert.equal(c.monthEndOf('2026-04-30'), '2026-04-30');
});

test('addMonths keeps the day, or takes the shorter month\'s last', () => {
  const c = common();
  assert.equal(c.addMonths('2026-12-06', 3), '2027-03-06');
  assert.equal(c.addMonths('2026-08-31', 3), '2026-11-30');
  assert.equal(c.addMonths('2026-11-30', 3), '2027-02-28');
  assert.equal(c.addMonths('2027-11-30', 3), '2028-02-29');
  assert.equal(c.addMonths('2026-03-31', -1), '2026-02-28');
  assert.equal(c.addMonths('2026-01-15', -12), '2025-01-15');
});

test('isoWeekOf', () => {
  const c = common();
  assert.equal(c.isoWeekOf('2026-12-06'), 49);
  assert.equal(c.isoWeekOf('2026-01-01'), 1); // a Thursday
  assert.equal(c.isoWeekOf('2027-01-01'), 53); // a Friday, so still 2026's last week
  assert.equal(c.isoWeekOf('2027-01-04'), 1);
  assert.equal(c.isoWeekOf('2024-12-30'), 1); // a Monday in 2025's week 1
});

test('the helpers agree with each other on every day of 2024-2028', () => {
  const c = common();
  for (let day = '2024-01-01'; day <= '2028-12-31'; day = c.addDays(day, 1)) {
    const monday = c.weekStartOf(day);
    assert.equal(new Date(monday + 'T00:00:00Z').getUTCDay(), 1, day);
    assert.ok(c.daysInRange(monday, day) >= 1 && c.daysInRange(monday, day) <= 7, day);
    assert.equal(c.addDays(c.monthEndOf(day), 1).slice(8), '01', day);
    assert.equal(c.addDays(c.addDays(day, 37), -37), day);
    assert.equal(c.isoWeekOf(day), c.isoWeekOf(monday), day);
  }
});

test('meetingTime is the Athens wall-clock time, across daylight saving changes', () => {
  const c = common();
  assert.equal(c.meetingTime('2026-12-06', '18:00'), at('2026-12-06T16:00:00Z'));
  assert.equal(c.meetingTime('2026-07-01', '18:00'), at('2026-07-01T15:00:00Z'));
  // Clocks go forward at 03:00 on 29 Mar 2026 and back at 04:00 on 25 Oct 2026.
  assert.equal(c.meetingTime('2026-03-29', '12:00'), at('2026-03-29T09:00:00Z'));
  assert.equal(c.meetingTime('2026-03-28', '12:00'), at('2026-03-28T10:00:00Z'));
  assert.equal(c.meetingTime('2026-10-25', '12:00'), at('2026-10-25T10:00:00Z'));
  assert.equal(c.meetingTime('2026-10-24', '23:30'), at('2026-10-24T20:30:00Z'));
});

test('Node gets the settings and helpers from require', () => {
  const c = require('../common.js');
  assert.equal(c.GROUP_TIME_ZONE, 'Europe/Athens');
  for (const name of ['utcDate', 'groupToday', 'addDays', 'daysInRange', 'weekStartOf', 'monthEndOf', 'addMonths']) {
    assert.equal(typeof c[name], 'function', name);
  }
  assert.equal(c.addDays('2026-12-31', 1), '2027-01-01');
});
