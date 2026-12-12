// Shared by every page. Needs theme.js.
// fetch-data.js and worker/worker.js also load this file for the group's settings and the date helpers (see the
// end), so its top level must run outside a browser too: declare things there, and only touch the page inside functions.
const DAY_MS = 86400000;
// v3: the end date can be 'latest'. Ranges saved under v2 had a fixed end date that stopped following new data.
const STORAGE_KEY = 'grindgrid.dateRange.v3';
// The group's time zone, set only here. A day, week or month is one there: the pages, the nightly fetch (when a day
// is over) and the worker (which week or month a goal is for) all count in it. Meeting times are its wall-clock times.
const GROUP_TIME_ZONE = 'Europe/Athens';
const GROUP_TIME_ZONE_LABEL = 'Athens time';
// Custom goals (the goals page offers them, the worker checks them): at most this many running at once, each with a
// deadline from today up to this many months ahead.
const MAX_CUSTOM_GOALS = 3;
// The longest note, in characters: the note box stops there and the worker refuses longer ones.
const NOTE_LENGTH_LIMIT = 200;
const CUSTOM_MONTHS_AHEAD = 3;
// The worker that saves notes, meetings and goals (worker/worker.js).
const API_URL = 'https://grind-grid-worker.castawayfocuspirate-a34.workers.dev';
const PASSCODE_KEY = 'grindgrid.notesPasscode';
const TOAST_MS = 5000;
// One per page load: a reload gets a new value, so the Pages CDN can't serve the previous data.json.
const PAGE_LOAD_TS = Date.now();
// The worker allows a few passcode tries a minute (worker/wrangler.toml) and answers 429 after that.
const TOO_MANY_TRIES = 'Too many tries, wait a minute';
const MEETINGS_LOAD_TIMEOUT_MS = 5000;
const activeCharts = [];
let DATA_START = null;
let jsonData = null;
let toastTimer = null;
let meetingsRequest = null;

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch (e) {}
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

// Checks the passcode with the worker and remembers it when it's right.
// Returns null on success, otherwise a message to show.
async function checkPasscode(passcode) {
  try {
    const res = await fetch(API_URL + '/verify', {
      method: 'POST',
      headers: { 'X-Notes-Passcode': passcode }
    });
    if (res.ok) {
      writeStorage(PASSCODE_KEY, passcode);
      return null;
    }
    if (res.status === 401) return 'Wrong passcode';
    if (res.status === 429) return TOO_MANY_TRIES;
    return 'Server error';
  } catch (e) {
    return 'Connection problem';
  }
}

function showToast(message) {
  let toast = document.getElementById('toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, TOAST_MS);
}

function toDateStr(d) {
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

function idxToDate(i) {
  return new Date(DATA_START.getTime() + i * DAY_MS);
}

function formatChartLabel(d) {
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function utcDate(dateStr) {
  return new Date(dateStr + 'T00:00:00Z');
}

// The viewer's local date as YYYY-MM-DD.
function todayStr() {
  const now = new Date();
  return toDateStr(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())));
}

function formatDayTitle(dateStr) {
  const d = utcDate(dateStr);
  return d.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }) + ' ' + formatChartLabel(d);
}

// How far ahead of UTC a time zone's clocks are at a moment, in ms.
function zoneOffset(timeZone, ms) {
  const parts = {};
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
  });
  for (const part of format.formatToParts(ms)) parts[part.type] = Number(part.value);
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

// The moment it is HH:MM on YYYY-MM-DD in a time zone.
function zonedTime(dateStr, time, timeZone) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  // The second pass corrects the offset when a daylight saving change falls between the guess and the answer.
  const guess = wall - zoneOffset(timeZone, wall);
  return wall - zoneOffset(timeZone, guess);
}

// A moment's date as YYYY-MM-DD in a time zone (undefined means the viewer's).
function dateStrAt(ms, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

// --- Dates as YYYY-MM-DD strings (they compare in date order), also used by the worker and fetch-data.js ---

// The date in the group's time zone right now.
function groupToday() {
  return dateStrAt(Date.now(), GROUP_TIME_ZONE);
}

function addDays(dateStr, days) {
  return toDateStr(new Date(utcDate(dateStr).getTime() + days * DAY_MS));
}

// The number of days from start to end, both included.
function daysInRange(start, end) {
  return Math.round((utcDate(end) - utcDate(start)) / DAY_MS) + 1;
}

// The Monday of the date's week.
function weekStartOf(dateStr) {
  return addDays(dateStr, -((utcDate(dateStr).getUTCDay() + 6) % 7));
}

function monthEndOf(dateStr) {
  const d = utcDate(dateStr);
  return toDateStr(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
}

// The same day some months later, or that month's last day when it is shorter (31 Aug + 3 months = 30 Nov).
function addMonths(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return toDateStr(new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))));
}

// The ISO week number: weeks run Monday to Sunday, and week 1 is the one with the year's first Thursday.
function isoWeekOf(dateStr) {
  const t = utcDate(dateStr);
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / DAY_MS + 1) / 7);
}

// Meeting times are the group's wall-clock time, so the same meeting is the same moment for every viewer.
function meetingTime(dateStr, time) {
  return zonedTime(dateStr, time, GROUP_TIME_ZONE);
}

function viewerInGroupZone(ms) {
  return zoneOffset(GROUP_TIME_ZONE, ms) === -new Date(ms).getTimezoneOffset() * 60000;
}

// "19:42 your time" (with the weekday when it falls on another day there), or '' for viewers in the group's time zone.
function meetingLocalNote(dateStr, time) {
  const at = meetingTime(dateStr, time);
  if (viewerInGroupZone(at)) return '';
  const local = new Date(at);
  const clock = local.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const day = dateStrAt(at) === dateStr ? '' : local.toLocaleDateString('en-GB', { weekday: 'short' }) + ' ';
  return day + clock + ' your time';
}

// "20:42", or "20:42 Athens time (19:42 your time)" for viewers elsewhere.
function formatMeetingClock(dateStr, time) {
  const note = meetingLocalNote(dateStr, time);
  return note ? time + ' ' + GROUP_TIME_ZONE_LABEL + ' (' + note + ')' : time;
}

function formatMeetingWhen(dateStr, time) {
  return formatDayTitle(dateStr) + ' · ' + formatMeetingClock(dateStr, time);
}

// meetings is { 'YYYY-MM-DD': 'HH:MM' }. Returns the date of the next meeting that hasn't started, or null.
function nextMeetingIn(meetings) {
  return Object.keys(meetings).sort().find(d => meetingTime(d, meetings[d]) >= Date.now()) || null;
}

// Days are counted on the viewer's calendar, so "tomorrow" means their tomorrow.
function meetingCountdown(dateStr, time) {
  const at = meetingTime(dateStr, time);
  const days = Math.round((utcDate(dateStrAt(at)) - utcDate(todayStr())) / DAY_MS);
  if (days === 0) return 'in ' + formatDuration(Math.max(1, (at - Date.now()) / 60000));
  if (days === 1) return 'tomorrow';
  return 'in ' + days + ' days';
}

// Loads meetings once per page (the calendar and the reminder icon share it); fresh asks the server again.
// writable is false when only the static meetings.json could be read.
function fetchMeetings(fresh) {
  if (!meetingsRequest || fresh) {
    meetingsRequest = (async () => {
      try {
        const meetings = await fetchJson(API_URL + '/meetings', { signal: AbortSignal.timeout(MEETINGS_LOAD_TIMEOUT_MS) });
        return { meetings, writable: true };
      } catch (e) {
        try {
          return { meetings: await fetchJson('meetings.json'), writable: false };
        } catch (e2) {
          return { meetings: {}, writable: false };
        }
      }
    })();
  }
  return meetingsRequest;
}

function formatRangeLabel(start, end) {
  const startText = formatChartLabel(start);
  const endText = formatChartLabel(end);
  if (start.getUTCFullYear() === end.getUTCFullYear()) {
    return startText.replace(/ \d{4}$/, '') + ' – ' + endText;
  }
  return startText + ' – ' + endText;
}

function sliceWithPadding(arr, startIdx, endIdx) {
  const out = [];
  for (let i = startIdx; i <= endIdx; i++) {
    out.push(i >= 0 && i < arr.length ? arr[i] : 0);
  }
  return out;
}

// { from, to }: from is a date; to is a date, or 'latest' to keep following new data.
function loadSavedRange() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
    if (saved && isDate(saved.from) && (saved.to === 'latest' || isDate(saved.to))) {
      return saved;
    }
  } catch (e) {}
  return null;
}

function saveRange(from, to) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ from, to }));
  } catch (e) {}
}

function formatDuration(mins) {
  const total = Math.round(mins);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return m + ' min';
  if (m === 0) return h + 'h';
  return h + 'h ' + m + ' min';
}

// Reads a color token from theme.css for the current theme.
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function applyChartTheme() {
  if (typeof Chart === 'undefined') return;
  Chart.defaults.color = cssVar('--chart-text');
  Chart.defaults.borderColor = cssVar('--chart-grid');
}

// Chart colors from theme.css: spread themed({ borderColor: '--chart-daily' }) into a dataset. It sets the colors
// and keeps the token names, so a theme change can recolor the chart in place (recolorCharts).
function themed(tokens) {
  const colors = { themeTokens: tokens };
  for (const [prop, token] of Object.entries(tokens)) colors[prop] = cssVar(token);
  return colors;
}

// Legend swatches to repaint after a recolor, by chart.
const legendPainters = new WeakMap();

// Gives a drawn chart the current theme's colors without drawing it from scratch.
function recolorChart(chart) {
  const text = cssVar('--chart-text');
  const grid = cssVar('--chart-grid');
  // Each chart keeps the axis colors it resolved when it was made, so they are set on it directly.
  for (const scale of Object.values(chart.options.scales)) {
    scale.ticks.color = text;
    scale.title.color = text;
    scale.grid.color = grid;
    scale.border.color = grid;
  }
  for (const dataset of chart.data.datasets) {
    for (const [prop, token] of Object.entries(dataset.themeTokens || {})) dataset[prop] = cssVar(token);
  }
  chart.update('none');
  legendPainters.get(chart)?.();
}

// Charts on screen are recolored at once, inside the theme fade; the rest when the browser is idle,
// so the fade can start sooner. Each takes the theme current when its turn comes.
function recolorCharts() {
  applyChartTheme();
  const onScreen = chart => {
    const r = chart.canvas.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight;
  };
  const later = fn => window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 500 }) : setTimeout(fn, 50);
  for (const chart of activeCharts) {
    if (onScreen(chart)) recolorChart(chart);
    else later(() => activeCharts.includes(chart) && recolorChart(chart));
  }
}

function destroyCharts() {
  activeCharts.forEach(chart => chart.destroy());
  activeCharts.length = 0;
}

function renderLegend(chart, legendEl) {
  legendEl.innerHTML = '';
  const swatches = [];

  chart.data.datasets.forEach((dataset, i) => {
    const item = document.createElement('label');

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = true;

    const line = document.createElement('span');
    line.className = 'legend-line' + (dataset.borderDash ? ' dashed' : '');
    swatches.push({ checkbox, line, dataset });

    const text = document.createElement('span');
    text.className = 'legend-text';
    text.textContent = dataset.label;

    checkbox.addEventListener('change', () => {
      chart.setDatasetVisibility(i, checkbox.checked);
      chart.update();
      item.classList.toggle('off', !checkbox.checked);
    });

    item.append(checkbox, line, text);
    legendEl.appendChild(item);
  });

  const paint = () => swatches.forEach(({ checkbox, line, dataset }) => {
    checkbox.style.accentColor = dataset.borderColor;
    line.style.borderTopColor = dataset.borderColor;
  });
  paint();
  legendPainters.set(chart, paint);
}

// Loads data.json into jsonData and DATA_START.
// data.json has each user's dailyMinutes; the pages use user.daily, the same days in hours.
async function loadData() {
  const res = await fetch('data.json?t=' + PAGE_LOAD_TS);
  if (!res.ok) throw new Error('Failed to load data.json');
  jsonData = await res.json();

  if (!jsonData.startDate) throw new Error('data.json is missing startDate');
  for (const user of jsonData.users) user.daily = user.dailyMinutes.map(m => m / 60);
  DATA_START = new Date(jsonData.startDate + 'T00:00:00Z');
}

// The index of the newest day in data.json (its endDate).
function lastDataIdx() {
  return Math.round((utcDate(jsonData.endDate) - DATA_START) / DAY_MS);
}

function showError(errorEl, err) {
  const box = document.createElement('div');
  box.className = 'error';
  box.textContent = 'Error: ' + err.message;
  errorEl.replaceChildren(box);
}

// Loads data.json and wires up the date range picker.
// render(startIdx, endIdx) draws the page; onData(lastIdx) runs once after loading.
async function initRangePage({ render, errorEl, onData }) {
  const fromInput = document.getElementById('dateFrom');
  const toInput = document.getElementById('dateTo');
  let shownRange = null;

  function draw(startIdx, endIdx) {
    shownRange = [startIdx, endIdx];
    applyChartTheme();
    render(startIdx, endIdx);
  }

  // A theme change recolors the charts in place; this runs while the page fades (theme.js), so it has to be quick.
  // A page without charts is drawn again. The check keeps an old cached page without theme.js working.
  if (typeof onThemeChange === 'function') {
    onThemeChange(() => {
      if (!shownRange) return;
      if (activeCharts.length) recolorCharts();
      else draw(...shownRange);
    });
  }

  function applyRange({ save }) {
    const dateFrom = new Date(fromInput.value + 'T00:00:00Z');
    const dateTo = new Date(toInput.value + 'T00:00:00Z');

    if (isNaN(dateFrom) || isNaN(dateTo)) return;

    let startIdx = Math.round((dateFrom - DATA_START) / DAY_MS);
    let endIdx = Math.round((dateTo - DATA_START) / DAY_MS);

    if (startIdx > endIdx) {
      const tmp = startIdx;
      startIdx = endIdx;
      endIdx = tmp;
    }

    // Future dates still stop at the latest available data point.
    const lastIdx = lastDataIdx();
    endIdx = Math.min(endIdx, lastIdx);
    startIdx = Math.min(startIdx, endIdx);

    fromInput.value = toDateStr(idxToDate(startIdx));
    toInput.value = toDateStr(idxToDate(endIdx));

    // Only an explicit click saves. A range that ends on the newest day is saved as 'latest',
    // so it keeps growing as new days come in instead of freezing on the day it was saved.
    if (save) saveRange(fromInput.value, endIdx === lastIdx ? 'latest' : toInput.value);

    draw(startIdx, endIdx);
  }

  try {
    await loadData();

    const lastIdx = lastDataIdx();
    const lastDate = toDateStr(idxToDate(lastIdx));
    // By default: from the start of the newest day's year up to the newest day.
    const defaultFrom = lastDate.slice(0, 4) + '-01-01';

    fromInput.max = lastDate;
    toInput.max = lastDate;

    const updatedEl = document.getElementById('updated');
    if (updatedEl) {
      updatedEl.textContent = 'Last updated: ' + new Date(jsonData.updatedAt).toLocaleString();
    }

    if (onData) onData(lastIdx);

    const saved = loadSavedRange();
    fromInput.value = saved ? saved.from : defaultFrom;
    toInput.value = saved && saved.to !== 'latest' ? saved.to : lastDate;

    applyRange({ save: false });

    document.getElementById('applyBtn').addEventListener('click', () => applyRange({ save: true }));
    document.getElementById('latestBtn').addEventListener('click', () => {
      if (!fromInput.value) fromInput.value = defaultFrom;
      toInput.value = lastDate;
      applyRange({ save: true });
    });
  } catch (err) {
    showError(errorEl, err);
  }
}

// For fetch-data.js (Node) and the worker; a page has no `module`, so this does nothing there.
if (typeof module !== 'undefined') {
  module.exports = {
    GROUP_TIME_ZONE, MAX_CUSTOM_GOALS, CUSTOM_MONTHS_AHEAD, NOTE_LENGTH_LIMIT,
    utcDate, groupToday, addDays, daysInRange, weekStartOf, monthEndOf, addMonths
  };
}
