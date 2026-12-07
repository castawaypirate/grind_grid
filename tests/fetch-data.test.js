// fetch-data.js's checks on what lifeofdiscipline.com answers, and on what a fetch would do to data.json.
// Loading it doesn't fetch: main() runs only for `node fetch-data.js`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickHabit, habitSwitched, siteChanged, profileUrl, historyMatch, processHabit, historyDrops, lastFinishedDayUTC } = require('../fetch-data.js');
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
    { message: /^Habit not found for castawaypirate: .*"Noodling".*their habits: "Reading", "Gym"/ });
  assert.throws(() => pickHabit(USER, answer([])), { message: /their habits: none/ });
});

// data.json with castawaypirate's habit saved as "Noodling", 2026-12-01 to 2026-12-10: 10 days, 6 of them logged.
const history = [60, 0, 90, 45, 0, 120, 30, 0, 0, 75];
const savedNoodling = {
  startDate: '2026-12-01',
  users: [{ username: 'castawaypirate', habitTitle: 'Noodling', dailyMinutes: history }]
};
// A habit logging these minutes from 2026-12-01.
const habitWith = (title, minutes) => ({
  title,
  heatmap: minutes.flatMap((value, i) => value ? [{ day: addDays('2026-12-01', i), value }] : [])
});

test('pickHabit looks for the title in data.json first, then the one in USERS', () => {
  // An earlier fetch followed Noodling's rename to Guitar; USERS still says Noodling.
  const renamedBefore = { ...savedNoodling, users: [{ ...savedNoodling.users[0], habitTitle: 'Guitar', configuredHabit: 'Noodling' }] };
  const guitar = habitWith('Guitar', history);
  assert.equal(pickHabit(USER, answer([noodling, guitar]), renamedBefore), guitar);
  // Fixed by hand in USERS: data.json's title is gone, USERS' is found.
  assert.equal(pickHabit(USER, answer([habitWith('Reading', [5]), noodling]), renamedBefore), noodling);
});

test('pickHabit follows a renamed habit by its history', () => {
  const guitar = habitWith('Guitar', history);
  const reading = habitWith('Reading', [30, 30, 30, 30, 30, 30, 30, 30, 30, 30]);
  assert.equal(pickHabit(USER, answer([reading, guitar]), savedNoodling), guitar);
});

test('pickHabit: a renamed habit still matches with 90% of the logged days the same', () => {
  // 10 logged days, one of them changed: 90%.
  const tenDays = { ...savedNoodling, users: [{ ...savedNoodling.users[0], dailyMinutes: [60, 10, 90, 45, 20, 120, 30, 15, 5, 75] }] };
  const lateLogged = habitWith('Guitar', [60, 10, 90, 45, 20, 120, 30, 15, 5, 100]);
  assert.equal(pickHabit(USER, answer([lateLogged]), tenDays), lateLogged);
  // Two of them changed: 80%.
  const edited = habitWith('Guitar', [60, 10, 90, 45, 20, 120, 30, 15, 50, 100]);
  assert.throws(() => pickHabit(USER, answer([edited]), tenDays), { message: /^Habit not found/ });
});

test('pickHabit: a rename is "Habit not found" when no habit, or more than one, has the history', () => {
  const other = habitWith('Reading', [0, 30, 0, 0, 30]);
  assert.throws(() => pickHabit(USER, answer([other]), savedNoodling),
    { message: /^Habit not found for castawaypirate: no habit titled "Noodling" and none with their history/ });
  assert.throws(() => pickHabit(USER, answer([habitWith('Guitar', history), habitWith('Guitar 2', history)]), savedNoodling),
    { message: /^Habit not found/ });
  // No saved history to go by: a user new in USERS, or no data.json.
  assert.throws(() => pickHabit(USER, answer([habitWith('Guitar', history)]), { startDate: '2026-12-01', users: [] }),
    { message: /^Habit not found/ });
  assert.throws(() => pickHabit(USER, answer([habitWith('Guitar', history)]), null), { message: /^Habit not found/ });
});

// barbalias charts USMLE STEP 1, and USERS is changed to USMLE STEP 2 while STEP 1 is still on the site.
const STEP1 = 'USMLE STEP 1', STEP2 = 'USMLE STEP 2';
const barbalias = habit => ({ username: 'barbalias', habit });
const savedStep1 = (extra = {}) => ({
  startDate: '2026-12-01',
  users: [{ username: 'barbalias', habitTitle: STEP1, configuredHabit: STEP1, dailyMinutes: history, ...extra }]
});
const step1 = habitWith(STEP1, history);
const step2 = habitWith(STEP2, [0, 0, 0, 0, 0, 0, 0, 0, 0, 200]);

test('habitSwitched: USERS differs from the title it had when data.json was written', () => {
  assert.equal(habitSwitched(barbalias(STEP2), savedStep1().users[0]), true);
  assert.equal(habitSwitched(barbalias(' usmle step 1 '), savedStep1().users[0]), false);
  // A followed rename changes habitTitle, not configuredHabit.
  assert.equal(habitSwitched(barbalias(STEP1), savedStep1({ habitTitle: 'Boards' }).users[0]), false);
  // A data.json from before configuredHabit: the habit's title stands in for it.
  const old = { username: 'barbalias', habitTitle: STEP1, dailyMinutes: history };
  assert.equal(habitSwitched(barbalias(STEP1), old), false);
  assert.equal(habitSwitched(barbalias(STEP2), old), true);
  // Not in data.json: a new user, or no data.json.
  assert.equal(habitSwitched(barbalias(STEP2), null), false);
  assert.equal(habitSwitched(barbalias(STEP2), { username: 'barbalias' }), false);
});

test('pickHabit switches to the habit USERS was changed to, while the old one is still there', () => {
  assert.equal(pickHabit(barbalias(STEP2), answer([step1, step2]), savedStep1()), step2);
  // The same from a data.json written before configuredHabit was kept.
  const old = { startDate: '2026-12-01', users: [{ username: 'barbalias', habitTitle: STEP1, dailyMinutes: history }] };
  assert.equal(pickHabit(barbalias(STEP2), answer([step1, step2]), old), step2);
  // And back again.
  assert.equal(pickHabit(barbalias(STEP1), answer([step1, step2]), savedStep1({ habitTitle: STEP2, configuredHabit: STEP2 })), step1);
});

test('pickHabit: a USERS title not on the site fails, rather than keeping the old habit', () => {
  assert.throws(() => pickHabit(barbalias('USMLE STEP 22'), answer([step1, step2]), savedStep1()),
    { message: /^Habit not found for barbalias: no habit titled "USMLE STEP 22", the title USERS was changed to \(their habits: "USMLE STEP 1", "USMLE STEP 2"\)/ });
  // Not by history either: the old habit renamed on the site that night isn't followed.
  assert.throws(() => pickHabit(barbalias(STEP2), answer([habitWith('Boards', history)]), savedStep1()), { message: /the title USERS was changed to/ });
});

test('historyDrops skips the users whose habit USERS switched', () => {
  const saved = savedStep1();
  const now = [{ username: 'barbalias', dailyMinutes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 200] }];
  assert.equal(historyDrops(saved, now, '2026-12-01').length, 1);
  assert.deepEqual(historyDrops(saved, now, '2026-12-01', ['barbalias']), []);
});

test('historyMatch is the share of days with minutes in either that log the same', () => {
  assert.equal(historyMatch(habitWith('x', history), '2026-12-01', history), 1);
  // One logged day missing, one extra logged day: 5 of 7 days the same.
  assert.equal(historyMatch(habitWith('x', [60, 10, 90, 45, 0, 120, 30, 0, 0, 0]), '2026-12-01', history), 5 / 7);
  // Minutes are rounded as data.json rounds them; days outside the history don't count.
  assert.equal(historyMatch({ heatmap: [{ day: '2026-12-01', value: 59.6 }, { day: '2026-11-30', value: 99 }] }, '2026-12-01', [60, 0]), 1);
  assert.equal(historyMatch({ heatmap: [] }, '2026-12-01', [0, 0]), 0);
  assert.equal(historyMatch({}, '2026-12-01', [60]), 0);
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
  const user = processHabit({ username: 'castawaypirate', displayName: 'CastawayPirate', habit: 'noodling ' }, habit, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-04T00:00:00Z'));
  assert.deepEqual(user, { username: 'castawaypirate', displayName: 'CastawayPirate', siteUsername: 'castawaypirate', habitTitle: 'Noodling', configuredHabit: 'noodling', dailyMinutes: [30, 0, 0, 60] });
  const moved = processHabit({ username: 'castawaypirate', site: 'pirate2', displayName: 'CastawayPirate', habit: 'Noodling' }, habit, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));
  assert.equal(moved.username, 'castawaypirate');
  assert.equal(moved.siteUsername, 'pirate2');
});

// The site username: castawaypirate's ID stays, their account on lifeofdiscipline.com is now "pirate2".
const MOVED = { ...USER, site: 'pirate2' };

test('profileUrl asks for the site username, or the username when there is none', () => {
  assert.match(profileUrl(USER), /input=%7B%22username%22%3A%22castawaypirate%22%7D$/);
  assert.match(profileUrl(MOVED), /input=%7B%22username%22%3A%22pirate2%22%7D$/);
});

test('siteChanged: the site username in USERS differs from the one data.json was fetched with', () => {
  const before = savedNoodling.users[0];
  // A data.json from before site usernames fetched by the username.
  assert.equal(siteChanged(USER, before), false);
  assert.equal(siteChanged(MOVED, before), true);
  assert.equal(siteChanged(MOVED, { ...before, siteUsername: 'pirate2' }), false);
  assert.equal(siteChanged(USER, { ...before, siteUsername: 'pirate2' }), true);
  // Not in data.json yet: nothing to check against.
  assert.equal(siteChanged(MOVED, null), false);
});

test('pickHabit: a username nobody has on the site is "No account", saying to set the new one', () => {
  // What the site answered for a made-up username.
  const nobody = { result: { data: { profile: null, habits: [] } } };
  assert.throws(() => pickHabit(USER, nobody, savedNoodling),
    { message: /^No account for castawaypirate: lifeofdiscipline.com has no user "castawaypirate"\. If they changed their username, set the new one as site/ });
  assert.throws(() => pickHabit(MOVED, nobody, savedNoodling), { message: /^No account for castawaypirate \(site: pirate2\): .*no user "pirate2"/ });
});

test('pickHabit: after the site username changes, the account is used only if a habit has their history', () => {
  const guitar = habitWith('Guitar', history);
  assert.equal(pickHabit(MOVED, answer([habitWith('Reading', [30]), guitar]), savedNoodling), guitar);
  // Someone else's account with a habit of the same title: the title alone isn't enough.
  const strangers = habitWith('Noodling', [90, 90, 90, 90, 90, 90, 90, 90, 90, 90]);
  assert.throws(() => pickHabit(MOVED, answer([strangers]), savedNoodling),
    { message: /^Not their account for castawaypirate \(site: pirate2\): .*none of the account's habits has castawaypirate's saved history \(its habits: "Noodling"\)/ });
  assert.throws(() => pickHabit(MOVED, answer([guitar, habitWith('Guitar 2', history)]), savedNoodling),
    { message: /more than one of the account's habits/ });
  // Once data.json has the new site username, it's back to the title.
  const fetchedAsPirate2 = { ...savedNoodling, users: [{ ...savedNoodling.users[0], siteUsername: 'pirate2' }] };
  assert.equal(pickHabit(MOVED, answer([strangers]), fetchedAsPirate2), strangers);
});

test('pickHabit: the site username and the habit changed at once is refused', () => {
  assert.throws(() => pickHabit({ ...MOVED, habit: 'Guitar' }, answer([habitWith('Guitar', history)]), savedNoodling),
    { message: /^Both changed for castawaypirate \(site: pirate2\)/ });
});

test('pickHabit: allow_history_drop takes the new account by title, for history that really changed', () => {
  const restarted = habitWith('Noodling', [0, 0, 0, 0, 0, 0, 0, 0, 0, 30]);
  assert.throws(() => pickHabit(MOVED, answer([restarted]), savedNoodling), { message: /^Not their account/ });
  assert.equal(pickHabit(MOVED, answer([restarted]), savedNoodling, true), restarted);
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
