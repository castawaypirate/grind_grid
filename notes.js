// Day notes for the chart pages. Needs common.js.
const NOTES_ENABLED_KEY = 'grindgrid.notesEnabled';
// v2: drafts are objects (see asDraft). A tab still open on the page from before reads the old key, and would show such
// a draft as "[object Object]" and save that, so they moved; moveOldDrafts brings the old plain-text ones over.
const NOTES_DRAFTS_KEY = 'grindgrid.noteDrafts.v2';
const OLD_NOTES_DRAFTS_KEY = 'grindgrid.noteDrafts';
const NOTE_MAX_LENGTH = 200;
const NOTE_DOT_COLOR = '#f59e0b';
const NOTES_LOAD_TIMEOUT_MS = 5000;
// After a 429 the worker refuses every try for up to a minute, so the saves queued meanwhile aren't sent.
const NOTE_SAVE_PAUSE_MS = 60000;
// notes.json keeps the notes' revisions under this key, next to the users (see worker/worker.js). It isn't a user.
const NOTE_REVISIONS_KEY = '_revisions';
// This tab's id, kept in each draft it writes. While it has a note box open or a save on its way, it holds the Web Lock
// TAB_LOCK + its id. The browser lets go of it when the tab goes, even when a phone kills it without a pagehide, so
// another tab can tell whether a draft's tab still works on it. Without Web Locks, every other tab counts as gone.
const TAB_ID = Math.random().toString(36).slice(2);
const TAB_LOCK = 'grindgrid.noteTab.';
const noteLocks = window.navigator?.locks;

let notes = {};
let notesWritable = false;
let openNote = null;
let noteBoxEls = null;
let noteSaveQueue = Promise.resolve();
let noteSavesPausedUntil = 0;
// While this tab holds or waits for its lock: { held, release } (see updateTabLock).
let tabLock = null;
// The newest save of each note (by draftKey) that is sent or waiting, as { username, date, text }. Only the newest
// one's result may clear the draft or put back the server's text, so a newer edit queued behind an older save isn't
// undone or forgotten.
const latestNoteSave = new Map();
// The notes as the server has them, as far as this page knows: what loaded from the worker, plus each save it took.
// When the newest save of a note fails, the note shows this text again.
let serverNotes = new Map();
// The same for the notes' revisions, by draftKey. The worker sends them with the notes, and checks the revision each
// save is sent with (see worker/worker.js). noteRevisionsKnown is false while the worker is still the one from before
// revisions, which doesn't; then drafts go by their bases alone (see draftFits).
let serverRevs = new Map();
let noteRevisionsKnown = false;
// What each note this tab is editing or saving was made on, as { rev, bases } (see asDraft), by draftKey. Kept here as
// well as in the draft, which another tab can take over or clear, until the note's last save has gone through.
const noteBases = new Map();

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
    const drafts = JSON.parse(readStorage(NOTES_DRAFTS_KEY) || '{}');
    return drafts && typeof drafts === 'object' && !Array.isArray(drafts) ? drafts : {};
  } catch (e) {
    return {};
  }
}

function draftKey(username, date) {
  return username + '|' + date;
}

function splitDraftKey(key) {
  const cut = key.lastIndexOf('|');
  return { username: key.slice(0, cut), date: key.slice(cut + 1) };
}

function serverNoteFor(key) {
  return serverNotes.get(key) || '';
}

// The note's revision on the server, as far as this page knows; undefined without revisions (see serverRevs).
function serverRevFor(key) {
  if (serverRevs.has(key)) return serverRevs.get(key);
  return noteRevisionsKnown ? 0 : undefined;
}

// A draft is { text, rev, bases, tab }. rev is the note's revision on the server when the edit began, and bases[0] its
// text then; the other bases are the texts sent for the note since, each with that rev. One of those may have arrived
// without its answer coming back, so the note may be one revision on, with one of them (see draftFits). tab is the
// tab that wrote it (see TAB_ID). A draft with conflict: true was refused because the note changed on another device
// meanwhile: it's kept for the user to see when they open the note, and is sent only once they edit it.
// Drafts from before: { text, bases } (no rev: the worker had no revisions then), { text, base } (one base) from the
// page before, and plain text, without any base, from the page before that.
function asDraft(value) {
  if (typeof value === 'string') return { text: value };
  if (!value || typeof value.text !== 'string') return null;
  if (value.conflict === true) return { text: value.text, conflict: true, tab: value.tab };
  let bases = Array.isArray(value.bases) ? value.bases.filter(base => typeof base === 'string') : undefined;
  if (!bases && typeof value.base === 'string') bases = [value.base];
  const rev = Number.isInteger(value.rev) && value.rev >= 0 ? value.rev : undefined;
  return { text: value.text, rev, bases, tab: value.tab };
}

// The note's draft if this tab wrote it or took it over (see settleDrafts). Another tab's draft is left to that tab: it
// isn't shown here, so it can't be saved from here either.
function draftFor(username, date) {
  const draft = asDraft(readDrafts()[draftKey(username, date)]);
  return draft?.tab === TAB_ID ? draft : null;
}

// A draft as stored by this tab, made on base ({ rev, bases }, or null for a plain draft). base, the first of the
// bases, is for a tab still open on the page from before, which reads only that one.
function draftValue(text, base) {
  if (!base) return { text, tab: TAB_ID };
  return { text, base: base.bases[0], bases: base.bases, rev: base.rev, tab: TAB_ID };
}

// A conflict (see asDraft). It has no base, so a tab still open on the page from before doesn't send it either.
function conflictValue(text) {
  return { text, conflict: true, tab: TAB_ID };
}

// value null deletes the draft.
function setDraft(username, date, value) {
  const drafts = readDrafts();
  const key = draftKey(username, date);
  if (value === null) delete drafts[key];
  else drafts[key] = value;
  writeStorage(NOTES_DRAFTS_KEY, JSON.stringify(drafts));
  // A full localStorage refuses the write; then don't leave an older draft of this note behind to show later. Any
  // tab's draft counts here: one taken over from a closed tab still has that tab's id if the claim was refused too.
  if (value !== null && asDraft(readDrafts()[key])?.text !== value.text) {
    delete drafts[key];
    writeStorage(NOTES_DRAFTS_KEY, JSON.stringify(drafts));
  }
}

// Whether a draft (or a base: what matters is its rev and bases) was made on the note as the server has it now, as
// far as this page knows: at its revision, or one on with one of the texts sent since. Without revisions to go by
// (the worker from before them, or a draft from then), the server's text has to be one of the bases.
function draftFits(draft, key) {
  if (!draft.bases) return false;
  const text = serverNoteFor(key);
  const rev = serverRevFor(key);
  if (draft.rev === undefined || rev === undefined) return draft.bases.includes(text);
  return rev === draft.rev || (rev === draft.rev + 1 && draft.bases.includes(text));
}

// This tab's base for the note (see noteBases), made when it starts editing or sending it: the note on the server as
// this page knows it. The texts the stored draft sent at the same revision are bases too (a tab that took over a
// closed tab's draft, whose last save may still arrive).
function baseFor(key) {
  let base = noteBases.get(key);
  if (!base) {
    const server = serverNoteFor(key);
    base = { rev: serverRevFor(key), bases: [server] };
    const stored = asDraft(readDrafts()[key]);
    if (stored?.bases && stored.rev === base.rev) {
      for (const text of stored.bases) if (!base.bases.includes(text)) base.bases.push(text);
    }
    noteBases.set(key, base);
  }
  return base;
}

// Holds this tab's lock (see TAB_ID) while it has a note box open or a save on its way, and lets go of it after.
// Returns a promise that settles once the lock is held, while it should be.
function updateTabLock() {
  const busy = !!openNote || latestNoteSave.size > 0;
  if (noteLocks && busy !== !!tabLock) {
    if (busy) {
      const lock = tabLock = {};
      const done = new Promise(resolve => { lock.release = resolve; });
      lock.held = new Promise(resolve => {
        noteLocks.request(TAB_LOCK + TAB_ID, () => { resolve(); return done; }).catch(resolve);
      });
    } else {
      tabLock.release();
      tabLock = null;
    }
  }
  return tabLock?.held;
}

// Moves the drafts saved under the old key to the v2 one, keeping any draft already there for the same note.
function moveOldDrafts() {
  let old = null;
  try {
    old = JSON.parse(readStorage(OLD_NOTES_DRAFTS_KEY) || 'null');
  } catch (e) {}
  if (!old || typeof old !== 'object' || Array.isArray(old)) return;
  const drafts = readDrafts();
  for (const [key, text] of Object.entries(old)) {
    if (!(key in drafts) && typeof text === 'string') drafts[key] = text;
  }
  const moved = JSON.stringify(drafts);
  writeStorage(NOTES_DRAFTS_KEY, moved);
  // The old key goes only once the move has stuck: a full localStorage can refuse it.
  if (readStorage(NOTES_DRAFTS_KEY) === moved) writeStorage(OLD_NOTES_DRAFTS_KEY, null);
}

// Runs after a load from the worker. Two tabs loading at once take turns (with Web Locks), so only one of them takes
// and sends each draft: this tab holds its lock before the next one looks.
async function settleDrafts() {
  if (!noteLocks) return takeDrafts([]);
  await noteLocks.request('grindgrid.noteDrafts', async () => {
    const { held } = await noteLocks.query();
    takeDrafts(held.map(lock => lock.name));
    await updateTabLock();
  });
}

// Takes the drafts no tab works on any more: left by a tab that was closed, or killed while typing or saving. A draft
// whose tab still holds its lock (heldLocks), or with a save still on its way from this tab, is left alone. Of the
// others, a draft is dropped when the server already has its text (the save went through after all). One made on the
// note as the server has it (see draftFits) is sent again, as closing the box would have. Any other was made before a
// change on another device, and would undo it: it becomes a conflict (see asDraft) and isn't sent. An old plain-text
// draft doesn't say what it was made on, so it waits to be opened where the server has no note, and is a conflict
// where it has one. The drafts kept become this tab's.
function takeDrafts(heldLocks) {
  const drafts = readDrafts();
  const resend = [];
  const conflicts = [];
  let changed = false;
  for (const [key, value] of Object.entries(drafts)) {
    const draft = asDraft(value);
    const otherTab = draft?.tab && draft.tab !== TAB_ID;
    if (latestNoteSave.has(key) || (otherTab && heldLocks.includes(TAB_LOCK + draft.tab))) continue;
    const server = serverNoteFor(key);
    changed = true;
    if (!draft || draft.text.trim() === server) {
      delete drafts[key];
    } else if (draft.conflict) {
      drafts[key] = conflictValue(draft.text);
    } else if (!draft.bases && server === '') {
      drafts[key] = draftValue(draft.text, null);
    } else if (draftFits(draft, key)) {
      drafts[key] = draftValue(draft.text, draft);
      resend.push(key);
    } else {
      drafts[key] = conflictValue(draft.text);
      conflicts.push(key);
    }
  }
  if (changed) writeStorage(NOTES_DRAFTS_KEY, JSON.stringify(drafts));
  if (conflicts.length) showConflictToast(conflicts);

  if (!canEditNotes()) return;
  for (const key of resend) {
    const { username, date } = splitDraftKey(key);
    // The note in the open box is saved when the box closes.
    if (openNote && openNote.username === username && openNote.date === date) continue;
    saveNote(username, date, drafts[key].text.trim());
  }
}

// Tells the user that the notes (by draftKey) weren't saved because they changed on another device.
function showConflictToast(keys) {
  const names = keys.map(key => {
    const { username, date } = splitDraftKey(key);
    return username + ', ' + formatChartLabel(utcDate(date));
  });
  showToast((keys.length === 1 ? 'Note' : 'Notes') + ' not saved (' + names.join('; ') + '): changed on another '
    + 'device. Your text is kept: open the note to choose.');
}

function refreshNoteDots() {
  activeCharts.forEach(chart => chart.update('none'));
}

async function loadNotes() {
  let loaded = {};
  let revisions = null;
  let writable = false;
  try {
    const reply = await fetchJson(API_URL + '/notes?revisions=1', { signal: AbortSignal.timeout(NOTES_LOAD_TIMEOUT_MS) });
    // The worker from before revisions sends the notes alone.
    if (reply?.notes && typeof reply.notes === 'object' && reply.revisions && typeof reply.revisions === 'object') {
      loaded = reply.notes;
      revisions = reply.revisions;
    } else {
      loaded = reply;
    }
    writable = true;
  } catch (e) {
    try {
      loaded = await fetchJson('notes.json');
    } catch (e2) {}
  }
  if (!loaded || typeof loaded !== 'object') loaded = {};
  delete loaded[NOTE_REVISIONS_KEY];

  if (!notesEnabled()) return;
  notes = loaded;
  notesWritable = writable;
  // A save still on its way shows its text, as before the load: the server may not have it yet.
  for (const save of latestNoteSave.values()) setNote(save.username, save.date, save.text);
  // Only the worker's copy is current; the notes.json fallback can be behind it, and nothing is saved then anyway.
  if (writable) {
    serverNotes = new Map();
    for (const [username, days] of Object.entries(loaded)) {
      for (const [date, text] of Object.entries(days || {})) serverNotes.set(draftKey(username, date), text);
    }
    serverRevs = new Map();
    noteRevisionsKnown = !!revisions;
    for (const [username, days] of Object.entries(revisions || {})) {
      for (const [date, rev] of Object.entries(days || {})) {
        if (Number.isInteger(rev)) serverRevs.set(draftKey(username, date), rev);
      }
    }
    // The base of a note with no save on its way starts again from this load.
    for (const key of [...noteBases.keys()]) if (!latestNoteSave.has(key)) noteBases.delete(key);
    // Web Locks can be refused (site data blocked); the notes still show then, and the drafts wait for another load.
    try {
      await settleDrafts();
    } catch (e) {
      console.error(e);
    }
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
    // An edit of a conflict makes it a draft again, made on the note the box showed it with.
    if (openNote && !text.readOnly) {
      const { username, date } = openNote;
      setDraft(username, date, draftValue(text.value, baseFor(draftKey(username, date))));
    }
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

  // A refused edit (a conflict, see asDraft), offered under the note as the server has it, until it's taken or dropped.
  const conflict = document.createElement('div');
  conflict.hidden = true;
  const conflictText = document.createElement('div');
  conflictText.className = 'note-status';
  const conflictBtns = document.createElement('div');
  conflictBtns.className = 'note-unlock';
  const useMine = document.createElement('button');
  useMine.type = 'button';
  useMine.textContent = 'Use mine';
  useMine.addEventListener('click', () => resolveConflict(true));
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.textContent = 'Discard';
  discard.addEventListener('click', () => resolveConflict(false));
  conflictBtns.append(useMine, discard);
  conflict.append(conflictText, conflictBtns);

  box.append(title, text, status, conflict, unlock);
  document.body.appendChild(box);

  noteBoxEls = { box, title, text, status, unlock, passcode, conflict, conflictText };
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
  const { text, status, unlock, passcode, conflict, conflictText } = getNoteBoxEls();
  const editable = canEditNotes();
  const { username, date } = openNote;
  const draft = editable ? draftFor(username, date) : null;

  // A conflict shows the note as the server has it, read-only until the refused text under it is taken or dropped.
  text.value = draft && !draft.conflict ? draft.text : noteFor(username, date);
  text.readOnly = !editable || !!draft?.conflict;
  conflict.hidden = !draft?.conflict;
  unlock.hidden = editable || !notesWritable;
  passcode.value = '';

  if (editable) {
    if (draft?.conflict) {
      status.textContent = noteFor(username, date) ? 'Changed on another device.' : 'Deleted on another device.';
      conflictText.textContent = 'Yours, not saved: "' + draft.text + '"';
    } else {
      showNoteCounter();
    }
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
  updateTabLock();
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

  const draft = editable ? draftFor(username, date) : null;
  // A conflict that wasn't edited stays as it is, unsent (see asDraft).
  if (editable && !draft?.conflict) {
    const key = draftKey(username, date);
    // Compared with the note as it is now, not as the box opened: a failed save meanwhile has put the old text back.
    if (value !== noteFor(username, date)) saveNote(username, date, value);
    // Unchanged, so this tab's draft can go, unless a save of this note is still on its way (its result clears it).
    else if (!latestNoteSave.has(key)) {
      if (draft) setDraft(username, date, null);
      noteBases.delete(key);
    }
  }
  updateTabLock();
}

function saveNote(username, date, text) {
  const key = draftKey(username, date);
  const save = { username, date, text };
  latestNoteSave.set(key, save);
  updateTabLock();
  // The draft stays until the server has the text. On pagehide the request still goes out (keepalive), but its result
  // never comes back to a closed page, and a save queued behind another isn't sent at all.
  setDraft(username, date, draftValue(text, baseFor(key)));
  setNote(username, date, text);
  refreshNoteDots();

  // Saves go one at a time. An error is logged and passed over, so it can't stop every save queued after it.
  noteSaveQueue = noteSaveQueue.then(async () => {
    const newest = () => latestNoteSave.get(key) === save;
    try {
      const passcode = readStorage(PASSCODE_KEY);
      // Once a 401 has cleared the passcode, the saves still queued aren't sent: each would be refused and use a try.
      if (!passcode) throw new Error('wrong passcode');
      // The same after a 429, until the minute is over.
      if (Date.now() < noteSavesPausedUntil) throw new Error('too many tries, wait a minute');
      // Sent with the revision the base is at, so the worker refuses it if the note changed elsewhere since. The text
      // joins the bases first: it may reach the server without this page hearing so. So does the draft's copy.
      const base = baseFor(key);
      if (!base.bases.includes(text)) base.bases.push(text);
      const draft = draftFor(username, date);
      if (draft && !draft.conflict) setDraft(username, date, draftValue(draft.text, base));
      const res = await fetch(API_URL + '/notes', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Notes-Passcode': passcode },
        body: JSON.stringify({ username, date, text, rev: base.rev })
      });
      if (res.status === 401) {
        // Not if it was typed in again meanwhile: that one may be right.
        if (readStorage(PASSCODE_KEY) === passcode) writeStorage(PASSCODE_KEY, null);
        throw new Error('wrong passcode');
      }
      if (res.status === 429) {
        noteSavesPausedUntil = Date.now() + NOTE_SAVE_PAUSE_MS;
        throw new Error('too many tries, wait a minute');
      }
      if (res.status === 400) throw new Error('refused');
      let reply = null;
      try {
        reply = await res.json();
      } catch (e) {}
      if (res.status === 409) {
        // The note changed elsewhere: reply is the note now. A newer save of it waiting here goes by that too.
        if (typeof reply?.text !== 'string' || !Number.isInteger(reply.rev)) throw new Error('server error');
        serverNotes.set(key, reply.text);
        serverRevs.set(key, reply.rev);
        if (newest()) noteRefused(username, date, text, base);
        return;
      }
      if (!res.ok) throw new Error('server error');
      serverNotes.set(key, text);
      // The worker from before revisions answers without one; then the base keeps every text sent.
      if (Number.isInteger(reply?.rev)) {
        serverRevs.set(key, reply.rev);
        noteBases.set(key, { rev: reply.rev, bases: [text] });
      }
      // A newer edit may have replaced the draft since; it isn't saved yet, and is now made on this save.
      const now = draftFor(username, date);
      if (newest() && now?.text === text) {
        setDraft(username, date, null);
        noteBases.delete(key);
      } else if (now && !now.conflict) {
        setDraft(username, date, draftValue(now.text, baseFor(key)));
      }
    } catch (err) {
      const refused = err.message === 'refused';
      // The last save of this note failed, so the server likely still has its earlier text: show that again, unless
      // notes were turned off meanwhile. The draft (this text, or a newer edit) stays, to send again; its base keeps
      // this text, which may have arrived after all. A note the server refused (unknown user, bad date, too long)
      // would be refused each time, so its draft goes.
      if (newest()) {
        if (notesEnabled() && noteFor(username, date) === text) setNote(username, date, serverNoteFor(key));
        if (refused && draftFor(username, date)?.text === text) {
          setDraft(username, date, null);
          noteBases.delete(key);
        }
      }
      refreshNoteDots();
      const reason = ['wrong passcode', 'too many tries, wait a minute'].includes(err.message) ? err.message
        : refused ? 'the server refused it' : 'connection problem';
      showToast('Note not saved (' + reason + ').' + (refused ? '' : ' Your text is kept for next time.'));
    } finally {
      if (newest()) latestNoteSave.delete(key);
      updateTabLock();
    }
  }).catch(err => console.error(err));
}

// The newest save of a note was refused (409): the note changed on the server after the edit began, and serverNotes
// and serverRevs have it as it is now. If that change is a save of this edit's own whose answer was lost (see
// draftFits), the edit is sent again on it, or when the box is open on the note, once it closes. A draft whose text
// the note already has goes. Otherwise the draft becomes a conflict (see asDraft), and the note shows the server's text.
function noteRefused(username, date, text, base) {
  const key = draftKey(username, date);
  const draft = draftFor(username, date);
  const mine = draft ? draft.text : text;
  const server = serverNoteFor(key);
  const boxOpen = openNote && openNote.username === username && openNote.date === date;
  noteBases.delete(key);
  if (notesEnabled()) setNote(username, date, server);
  if (mine.trim() === server) {
    if (draft) setDraft(username, date, null);
  } else if (draftFits(base, key)) {
    noteBases.set(key, { rev: serverRevFor(key), bases: [server] });
    if (boxOpen) setDraft(username, date, draftValue(mine, baseFor(key)));
    else saveNote(username, date, mine.trim());
  } else {
    setDraft(username, date, conflictValue(mine));
    showConflictToast([key]);
    if (boxOpen) showNoteState();
  }
  refreshNoteDots();
}

// The open note's conflict: mine puts the refused text in the box, made on the note as the server has it, to edit and
// save on close; otherwise it's dropped, and the note stays as the server has it.
function resolveConflict(mine) {
  if (!openNote) return;
  const { username, date } = openNote;
  const key = draftKey(username, date);
  const draft = draftFor(username, date);
  if (draft?.conflict) {
    noteBases.delete(key);
    setDraft(username, date, mine ? draftValue(draft.text, baseFor(key)) : null);
    refreshNoteDots();
  }
  showNoteState();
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
