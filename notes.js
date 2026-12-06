// Day notes for the chart pages. Needs common.js.
const NOTES_ENABLED_KEY = 'grindgrid.notesEnabled';
// v2: drafts are { text, base } (see asDraft). A tab still open on the page from before reads the old key, and would
// show such a draft as "[object Object]" and save that, so they moved; moveOldDrafts brings the old plain-text ones over.
const NOTES_DRAFTS_KEY = 'grindgrid.noteDrafts.v2';
const OLD_NOTES_DRAFTS_KEY = 'grindgrid.noteDrafts';
const NOTE_MAX_LENGTH = 200;
const NOTE_DOT_COLOR = '#f59e0b';
const NOTES_LOAD_TIMEOUT_MS = 5000;

let notes = {};
let notesWritable = false;
let openNote = null;
let noteBoxEls = null;
let noteSaveQueue = Promise.resolve();
// The newest save of each note (by draftKey) that is sent or waiting. Only the newest one's result may clear the draft
// or put back the server's text, so a newer edit queued behind an older save isn't undone or forgotten.
const latestNoteSave = new Map();
// The notes as the server has them, as far as this page knows: what loaded from the worker, plus each save it took.
// When the newest save of a note fails, the note shows this text again.
let serverNotes = new Map();

function notesEnabled() {
  return readStorage(NOTES_ENABLED_KEY) !== 'false';
}

function noteFor(username, date) {
  return notes[username]?.[date] || '';
}

function setNote(username, date, text) {
  if (!notes[username]) notes[username] = {};
  if (text) notes[username][date] = text;
  else delete notes[username][date];
}

function readDrafts() {
  try {
    return JSON.parse(readStorage(NOTES_DRAFTS_KEY) || '{}');
  } catch (e) {
    return {};
  }
}

function draftKey(username, date) {
  return username + '|' + date;
}

function serverNoteFor(key) {
  return serverNotes.get(key) || '';
}

// A draft is { text, base }: base is the note's text the edit was made on, so a draft isn't sent over a change made
// on the server since. A draft saved by an older version of this page is plain text, without a base.
function asDraft(value) {
  if (typeof value === 'string') return { text: value };
  return value && typeof value.text === 'string' ? value : null;
}

function draftFor(username, date) {
  return asDraft(readDrafts()[draftKey(username, date)]);
}

// text null deletes the draft; base is as in asDraft.
function setDraft(username, date, text, base) {
  const drafts = readDrafts();
  const key = draftKey(username, date);
  if (text === null) delete drafts[key];
  else drafts[key] = { text, base };
  writeStorage(NOTES_DRAFTS_KEY, JSON.stringify(drafts));
  // A full localStorage refuses the write; then don't leave an older draft of this note behind to show later.
  if (text !== null && draftFor(username, date)?.text !== text) {
    delete drafts[key];
    writeStorage(NOTES_DRAFTS_KEY, JSON.stringify(drafts));
  }
}

// Moves the drafts saved under the old key to the v2 one, keeping any draft already there for the same note.
function moveOldDrafts() {
  let old = null;
  try {
    old = JSON.parse(readStorage(OLD_NOTES_DRAFTS_KEY) || 'null');
  } catch (e) {}
  if (!old || typeof old !== 'object') return;
  const drafts = readDrafts();
  for (const [key, text] of Object.entries(old)) {
    if (!(key in drafts) && typeof text === 'string') drafts[key] = text;
  }
  const moved = JSON.stringify(drafts);
  writeStorage(NOTES_DRAFTS_KEY, moved);
  // The old key goes only once the move has stuck: a full localStorage can refuse it.
  if (readStorage(NOTES_DRAFTS_KEY) === moved) writeStorage(OLD_NOTES_DRAFTS_KEY, null);
}

// Runs after a load from the worker, for the drafts a closed page left. A draft is dropped when the server already has
// its text (the save went through after all) or when the note changed after the draft was written (it would overwrite
// that edit). The others are sent again, as closing the box would have; a draft from an older page, without a base,
// waits to be opened instead. A note with a save still on its way is left to that save.
function settleDrafts() {
  const drafts = readDrafts();
  const resend = [];
  let changed = false;
  for (const [key, value] of Object.entries(drafts)) {
    if (latestNoteSave.has(key)) continue;
    const draft = asDraft(value);
    const server = serverNoteFor(key);
    if (!draft || draft.text.trim() === server || (draft.base !== undefined && draft.base !== server)) {
      delete drafts[key];
      changed = true;
    } else if (draft.base !== undefined) {
      resend.push(key);
    }
  }
  if (changed) writeStorage(NOTES_DRAFTS_KEY, JSON.stringify(drafts));

  if (!canEditNotes()) return;
  for (const key of resend) {
    const cut = key.lastIndexOf('|');
    const username = key.slice(0, cut);
    const date = key.slice(cut + 1);
    // The note in the open box is saved when the box closes.
    if (openNote && openNote.username === username && openNote.date === date) continue;
    saveNote(username, date, drafts[key].text.trim());
  }
}

function refreshNoteDots() {
  activeCharts.forEach(chart => chart.update('none'));
}

async function loadNotes() {
  let loaded = {};
  let writable = false;
  try {
    loaded = await fetchJson(API_URL + '/notes', { signal: AbortSignal.timeout(NOTES_LOAD_TIMEOUT_MS) });
    writable = true;
  } catch (e) {
    try {
      loaded = await fetchJson('notes.json');
    } catch (e2) {}
  }

  if (!notesEnabled()) return;
  notes = loaded;
  notesWritable = writable;
  // Only the worker's copy is current; the notes.json fallback can be behind it, and nothing is saved then anyway.
  if (writable) {
    serverNotes = new Map();
    for (const [username, days] of Object.entries(loaded)) {
      for (const [date, text] of Object.entries(days || {})) serverNotes.set(draftKey(username, date), text);
    }
    settleDrafts();
  }
  refreshNoteDots();
  if (openNote) showNoteState();
}

// Spread into a chart's first dataset: days with a note get a larger amber dot; the rest take the dataset's fill color.
function noteDotOptions(username, startIdx, baseRadius, baseHoverRadius) {
  const hasNote = ctx => !!noteFor(username, toDateStr(idxToDate(startIdx + ctx.dataIndex)));
  const noteRadius = Math.max(baseRadius + 3, 5);
  return {
    pointRadius: ctx => hasNote(ctx) ? noteRadius : baseRadius,
    pointHoverRadius: ctx => hasNote(ctx) ? noteRadius + 1 : baseHoverRadius,
    pointBackgroundColor: ctx => hasNote(ctx) ? NOTE_DOT_COLOR : ctx.dataset.backgroundColor
  };
}

function attachNotes(chart, canvas, user, startIdx) {
  canvas.addEventListener('dblclick', event => {
    if (!notesEnabled()) return;
    const hit = chart.getElementsAtEventForMode(event, 'index', { intersect: false }, false);
    if (hit.length) openNoteBox(user, toDateStr(idxToDate(startIdx + hit[0].index)));
  });
}

function getNoteBoxEls() {
  if (noteBoxEls) return noteBoxEls;

  const box = document.createElement('div');
  box.id = 'noteBox';
  box.hidden = true;
  box.setAttribute('role', 'dialog');

  const title = document.createElement('div');
  title.className = 'note-title';

  const text = document.createElement('textarea');
  text.className = 'note-text';
  text.maxLength = NOTE_MAX_LENGTH;
  text.addEventListener('input', () => {
    showNoteCounter();
    // Kept as it's typed: a phone can close a tab in the background without a pagehide, and the text would be gone.
    if (openNote && !text.readOnly) setDraft(openNote.username, openNote.date, text.value, noteFor(openNote.username, openNote.date));
  });

  const status = document.createElement('div');
  status.className = 'note-status';

  const unlock = document.createElement('form');
  unlock.className = 'note-unlock';
  const passcode = document.createElement('input');
  passcode.type = 'password';
  passcode.placeholder = 'Passcode to edit';
  passcode.autocomplete = 'off';
  const unlockBtn = document.createElement('button');
  unlockBtn.type = 'submit';
  unlockBtn.textContent = 'OK';
  unlock.append(passcode, unlockBtn);
  unlock.addEventListener('submit', event => {
    event.preventDefault();
    verifyPasscode(passcode.value);
  });

  box.append(title, text, status, unlock);
  document.body.appendChild(box);

  noteBoxEls = { box, title, text, status, unlock, passcode };
  return noteBoxEls;
}

function canEditNotes() {
  return notesWritable && !!readStorage(PASSCODE_KEY);
}

function showNoteCounter() {
  const { text, status } = getNoteBoxEls();
  status.textContent = text.value.length + '/' + NOTE_MAX_LENGTH;
}

function showNoteState() {
  const { text, status, unlock, passcode } = getNoteBoxEls();
  const editable = canEditNotes();
  const draft = draftFor(openNote.username, openNote.date);

  text.value = editable && draft ? draft.text : noteFor(openNote.username, openNote.date);
  text.readOnly = !editable;
  unlock.hidden = editable || !notesWritable;
  passcode.value = '';

  if (editable) {
    showNoteCounter();
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
  } else {
    status.textContent = notesWritable ? '' : 'Read-only';
    if (notesWritable) passcode.focus();
  }
}

function openNoteBox(user, date) {
  closeNoteBox();
  const { box, title } = getNoteBoxEls();
  openNote = { username: user.username, date };
  title.textContent = user.displayName + ' — ' + formatChartLabel(new Date(date + 'T00:00:00Z'));
  box.hidden = false;
  showNoteState();
}

function closeNoteBox() {
  if (!openNote) return;
  const { box, text } = getNoteBoxEls();
  const { username, date } = openNote;
  const editable = canEditNotes();
  const value = text.value.trim();

  openNote = null;
  box.hidden = true;

  if (!editable) return;
  // Compared with the note as it is now, not as the box opened: a save that failed meanwhile has put the old text back.
  if (value !== noteFor(username, date)) saveNote(username, date, value);
  // Unchanged, so the draft can go, unless a save of this note is still on its way (its result clears the draft).
  else if (!latestNoteSave.has(draftKey(username, date))) setDraft(username, date, null);
}

function saveNote(username, date, text) {
  const key = draftKey(username, date);
  const save = {};
  latestNoteSave.set(key, save);
  // The draft stays until the server has the text. On pagehide the request still goes out (keepalive), but its result
  // never comes back to a closed page, and a save queued behind another isn't sent at all.
  setDraft(username, date, text, noteFor(username, date));
  setNote(username, date, text);
  refreshNoteDots();

  // Saves go one at a time. An error is logged and passed over, so it can't stop every save queued after it.
  noteSaveQueue = noteSaveQueue.then(async () => {
    const newest = () => latestNoteSave.get(key) === save;
    try {
      const passcode = readStorage(PASSCODE_KEY);
      // Once a 401 has cleared the passcode, the saves still queued aren't sent: each would be refused and use a try.
      if (!passcode) throw new Error('wrong passcode');
      const res = await fetch(API_URL + '/notes', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Notes-Passcode': passcode },
        body: JSON.stringify({ username, date, text })
      });
      if (res.status === 401) {
        // Not if it was typed in again meanwhile: that one may be right.
        if (readStorage(PASSCODE_KEY) === passcode) writeStorage(PASSCODE_KEY, null);
        throw new Error('wrong passcode');
      }
      if (res.status === 429) throw new Error('too many tries, wait a minute');
      if (res.status === 400) throw new Error('refused');
      if (!res.ok) throw new Error('server error');
      serverNotes.set(key, text);
      // A newer edit may have replaced the draft since; it isn't saved yet.
      if (newest() && draftFor(username, date)?.text === text) setDraft(username, date, null);
    } catch (err) {
      const refused = err.message === 'refused';
      if (newest()) {
        // The last save of this note failed, so the server still has its earlier text: show that again, and keep the
        // draft (this text, or a newer edit) as made on it, to send again. A note the server refused (unknown user,
        // bad date, too long) would be refused each time, so its draft goes.
        if (noteFor(username, date) === text) setNote(username, date, serverNoteFor(key));
        const draft = draftFor(username, date);
        if (draft && refused && draft.text === text) setDraft(username, date, null);
        else if (draft) setDraft(username, date, draft.text, serverNoteFor(key));
      } else {
        // A newer save of this note is queued, and its draft was made on this text, which the server never got.
        const draft = draftFor(username, date);
        if (draft && draft.base === text) setDraft(username, date, draft.text, serverNoteFor(key));
      }
      refreshNoteDots();
      const reason = ['wrong passcode', 'too many tries, wait a minute'].includes(err.message) ? err.message
        : refused ? 'the server refused it' : 'connection problem';
      showToast('Note not saved (' + reason + ').' + (refused ? '' : ' Your text is kept for next time.'));
    } finally {
      if (newest()) latestNoteSave.delete(key);
    }
  }).catch(err => console.error(err));
}

async function verifyPasscode(passcode) {
  const note = openNote;
  const { status } = getNoteBoxEls();
  status.textContent = 'Checking...';
  const message = await checkPasscode(passcode);

  if (openNote !== note) return;
  if (message) status.textContent = message;
  else showNoteState();
}

function initNotes() {
  const toggle = document.getElementById('notesToggle');
  toggle.checked = notesEnabled();
  toggle.addEventListener('change', () => {
    closeNoteBox();
    writeStorage(NOTES_ENABLED_KEY, String(toggle.checked));
    if (toggle.checked) {
      loadNotes();
    } else {
      notes = {};
      notesWritable = false;
      refreshNoteDots();
    }
  });

  document.addEventListener('mousedown', event => {
    if (openNote && !getNoteBoxEls().box.contains(event.target)) closeNoteBox();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeNoteBox();
  });
  window.addEventListener('pagehide', closeNoteBox);

  moveOldDrafts();
  if (notesEnabled()) loadNotes();
}
