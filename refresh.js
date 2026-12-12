// Refresh icon next to the calendar icon on every page: starts a data fetch and spins until the new data.json is
// published, then reloads the page. Needs common.js, theme.js and reminder.js (it sits after that one's icon).
// The running refresh, as { before, startedAt }, so the icon keeps spinning on the next page you open.
const REFRESH_KEY = 'grindgrid.refresh';
const REFRESH_POLL_MS = 5000;
// Pages publishing can add a minute or more after the data.json commit, so allow for it.
const REFRESH_TIMEOUT_MS = 6 * 60 * 1000;
const REFRESH_ACTIONS_URL = 'https://github.com/castawaypirate/grind_grid/actions/workflows/fetch.yml';
const REFRESH_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>';

let refreshEls = null;

const refreshWait = ms => new Promise(resolve => setTimeout(resolve, ms));

// When the published data.json was made, or undefined if it can't be read.
async function publishedAt() {
  try {
    return (await fetchJson('data.json?t=' + Date.now(), { cache: 'no-store' })).updatedAt;
  } catch (e) {
    return undefined;
  }
}

// The refresh started on this or another page, or null when there is none or it took too long.
function runningRefresh() {
  try {
    const run = JSON.parse(readStorage(REFRESH_KEY));
    return run && run.before && Date.now() - run.startedAt < REFRESH_TIMEOUT_MS ? run : null;
  } catch (e) {
    return null;
  }
}

function setRefreshSpinning(spinning) {
  const { button } = refreshEls;
  const label = spinning ? 'Fetching new data…' : 'Refresh data';
  button.classList.toggle('spinning', spinning);
  button.disabled = spinning;
  button.title = label;
  button.setAttribute('aria-label', label);
}

function setRefreshOpen(open) {
  refreshEls.box.classList.toggle('open', open);
  refreshEls.button.setAttribute('aria-expanded', String(open));
}

// Stops the spinning and says why in the popup; askPasscode shows the passcode field there too.
function stopRefresh(message, { askPasscode = false, showActions = false } = {}) {
  const { unlock, passcode, status, link } = refreshEls;
  writeStorage(REFRESH_KEY, null);
  setRefreshSpinning(false);
  unlock.hidden = !askPasscode;
  link.hidden = !showActions;
  status.textContent = message;
  setRefreshOpen(true);
  if (askPasscode) passcode.focus();
}

async function waitForNewData({ before, startedAt }) {
  setRefreshSpinning(true);
  while (Date.now() - startedAt < REFRESH_TIMEOUT_MS) {
    const now = await publishedAt();
    if (now && now !== before) {
      writeStorage(REFRESH_KEY, null);
      // A reload would close an open note, meeting or goal box and lose what's typed in it.
      while (document.querySelector('[role="dialog"]:not([hidden])')) await refreshWait(500);
      location.reload();
      return;
    }
    await refreshWait(REFRESH_POLL_MS);
  }
  stopRefresh('The fetch didn’t finish.', { showActions: true });
}

async function startRefresh() {
  const passcode = readStorage(PASSCODE_KEY);
  if (!passcode) return stopRefresh('', { askPasscode: true });

  setRefreshOpen(false);
  setRefreshSpinning(true);
  const before = await publishedAt();
  if (!before) return stopRefresh('Connection problem');

  let res;
  try {
    res = await fetch(API_URL + '/refresh', { method: 'POST', headers: { 'X-Notes-Passcode': passcode } });
  } catch (e) {
    return stopRefresh('Connection problem');
  }
  if (res.status === 401) {
    writeStorage(PASSCODE_KEY, null);
    return stopRefresh('Wrong passcode', { askPasscode: true });
  }
  if (res.status === 429) return stopRefresh(TOO_MANY_TRIES);
  if (!res.ok) return stopRefresh('Server error');

  const run = { before, startedAt: Date.now() };
  writeStorage(REFRESH_KEY, JSON.stringify(run));
  await waitForNewData(run);
}

async function unlockRefresh(event) {
  event.preventDefault();
  const { passcode, status } = refreshEls;
  status.textContent = 'Checking…';
  const message = await checkPasscode(passcode.value);
  if (message) {
    status.textContent = message;
    return;
  }
  passcode.value = '';
  startRefresh();
}

function buildRefresh() {
  const box = document.createElement('div');
  box.className = 'data-refresh';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'refresh-btn';
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', 'refreshTip');
  button.innerHTML = REFRESH_ICON;
  button.addEventListener('click', () => {
    if (box.classList.contains('open')) setRefreshOpen(false);
    else startRefresh();
  });

  const tip = document.createElement('div');
  tip.className = 'refresh-tip';
  tip.id = 'refreshTip';
  const unlock = document.createElement('form');
  unlock.className = 'refresh-unlock';
  const passcode = document.createElement('input');
  passcode.type = 'password';
  passcode.placeholder = 'Passcode to refresh';
  passcode.setAttribute('aria-label', 'Passcode to refresh');
  passcode.autocomplete = 'off';
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = 'OK';
  unlock.append(passcode, submit);
  unlock.addEventListener('submit', unlockRefresh);
  const status = document.createElement('span');
  status.className = 'refresh-status';
  status.setAttribute('role', 'status');
  const link = document.createElement('a');
  link.className = 'reminder-link';
  link.textContent = 'See Actions →';
  link.href = REFRESH_ACTIONS_URL;
  link.target = '_blank';
  link.rel = 'noopener';
  link.hidden = true;
  tip.append(unlock, status, link);

  box.append(button, tip);
  cornerTools().appendChild(box);
  refreshEls = { box, button, unlock, passcode, status, link };
  setRefreshSpinning(false);

  document.addEventListener('mousedown', event => {
    if (!box.contains(event.target)) setRefreshOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && box.classList.contains('open')) {
      setRefreshOpen(false);
      button.focus();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  if (typeof cornerTools !== 'function') return;
  buildRefresh();
  const run = runningRefresh();
  if (run) waitForNewData(run);
  else writeStorage(REFRESH_KEY, null);
});
