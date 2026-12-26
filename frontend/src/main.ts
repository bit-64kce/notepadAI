import { icons } from './icons';
import { loadOrCreate, loadShare, type Note } from './api';
import { el, KEY_PATTERN, syncAriaLabels } from './app/dom';
import { state, ws, saveTimer, clearSaveTimer, setSaveTimer } from './app/state';
import {
  applyNoteSettings, initEditorUI, scheduleStats, setUpdated, updateStats,
} from './app/editor';
import {
  getEditorValue, initCodeEditor, setEditorPlaceholder, setEditorReadOnly,
  setEditorValue,
} from './app/codeEditor';
import { setStatus, showToast, updateTitle } from './app/status';
import { initPasswordModal, openModal, updatePwdIndicator } from './app/passwordModal';
import { initViewMenu } from './app/viewAs';
import { initShare } from './app/share';
import { initKeyEditor } from './app/keyEditor';

declare const __APP_VERSION__: string;

// ---------- Static UI setup ----------
(document.querySelector('.brand-icon') as HTMLElement).innerHTML = icons.notebook;
{
  const gh = document.getElementById('btn-github');
  if (gh) gh.innerHTML = icons.github;
  const ver = document.getElementById('app-version');
  if (ver) ver.textContent = `v${__APP_VERSION__}`;
}
el.host.textContent = location.host;

// ---------- Feature init ----------
initEditorUI();
initCodeEditor(el.editor, () => {
  scheduleStats();
  setStatus('saving');
  clearSaveTimer();
  setSaveTimer(window.setTimeout(persist, 400));
});
initPasswordModal({ onUnlocked: (u) => applyLoadedNote(u) });
initViewMenu();
initShare();
initKeyEditor();
syncAriaLabels();

document.getElementById('btn-ai-mode')?.addEventListener('click', () => {
  location.href = '/ai-mode.html';
});

// ---------- WS wiring ----------
let unackedSaves = 0;

ws.onState = (s) => {
  if (s === 'connecting') {
    unackedSaves = 0;
  } else if (s === 'closed') {
    unackedSaves = 0;
    setStatus('closed');
  } else if (s === 'unauthorized') {
    unackedSaves = 0;
    setStatus('unauthorized');
  } else if (s === 'open' && (el.status.textContent === 'offline' || el.status.textContent === 'session expired')) {
    setStatus('');
  }
};

ws.listen((msg) => {
  if (msg === 'ok') {
    if (unackedSaves > 0) unackedSaves--;
    if (unackedSaves === 0 && saveTimer === undefined) {
      setStatus('saved');
      if (state.note) {
        state.note.lastUpdateTs = new Date().toISOString();
        setUpdated(state.note.lastUpdateTs);
      }
    }
  } else if (msg.startsWith('err:')) {
    if (unackedSaves > 0) unackedSaves--;
    console.error('[ws]', msg);
    showToast(msg.slice(4));
    if (unackedSaves === 0 && saveTimer === undefined) setStatus('');
  }
});

function persist() {
  clearSaveTimer();
  const text = getEditorValue();
  if (ws.send(text)) {
    unackedSaves++;
    setStatus('saving');
  } else {
    setStatus('closed');
  }
}

// ---------- Editor input ----------

// Cmd/Ctrl-S → force flush
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    clearSaveTimer();
    persist();
  }
});

// ---------- Boot / note loading ----------
function applyLoadedNote(n: Note) {
  el.key.value = n.noteKey;
  setEditorValue(n.content);
  setEditorReadOnly(n.locked);
  setEditorPlaceholder(n.locked ? '🔒 locked — enter password' : 'Start typing…');
  applyNoteSettings(n.noteKey);
  setUpdated(n.lastUpdateTs);
  updateStats();
  updatePwdIndicator();
  updateTitle();
  if (n.locked) {
    ws.close();
    setStatus('');
  } else {
    ws.connect(n.noteKey);
  }
}

async function bootShare(roUrl: string) {
  document.body.classList.add('share-mode');
  try {
    const n = await loadShare(roUrl);
    state.note = n;
    el.key.value = n.noteKey;
    el.key.readOnly = true;
    setEditorValue(n.content);
    setEditorReadOnly(true);
    setEditorPlaceholder('');
    applyNoteSettings(n.noteKey);
    setUpdated(n.lastUpdateTs);
    updateStats();
    setStatus('');
  } catch {
    setEditorValue('Share link not found.');
    setEditorReadOnly(true);
    setStatus('closed');
  }
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

async function boot() {
  const path = location.pathname;
  const shareMatch = path.match(/^\/share\/([^/]+)$/);
  if (shareMatch) {
    await bootShare(safeDecode(shareMatch[1]!));
    return;
  }
  const rawKey = safeDecode(path.replace(/^\//, '')) || undefined;
  const urlKey = rawKey && KEY_PATTERN.test(rawKey) ? rawKey : undefined;
  try {
    state.note = await loadOrCreate(urlKey);
  } catch (err) {
    console.error(err);
    setStatus('closed');
    return;
  }
  if (state.note.noteKey !== urlKey) {
    history.replaceState(null, '', '/' + state.note.noteKey);
  }
  applyLoadedNote(state.note);
  if (state.note.locked) openModal('unlock', { dismissable: false });
}

boot();

// Suppress unused-import warning for side-effect-only helpers used elsewhere
void openModal;
