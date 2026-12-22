import { renderMarkdown, splitAnswer } from './markdown.js';
import { enhanceDiagrams } from './diagrams.js';
import { AudioCapture, TARGET_RATE } from './audio.js';
import { BrowserTranscriber, PCM_RATE, speechSupported } from './browser-stt.js';
import { Subtitles, subtitlesSupported } from './subtitles.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (selector, root = document) => root.querySelector(selector);

/** Creates an element; text children are inserted as text (never as HTML). */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const LANG_LABELS = { it: 'Italian', en: 'English', fr: 'French', es: 'Spanish', de: 'German' };

function fmtTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDate(ts) {
  return new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function fmtDateLong(ts) {
  return new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// What the browser says ("Failed to fetch") when the local server is not running.
const SERVER_DOWN = 'Transcriptor is not responding: the server is probably not running. In a terminal, go to the app folder and run «npm start», keep the window open and reload this page.';

async function api(method, url, body) {
  const options = { method, headers: {} };
  if (body instanceof FormData) options.body = body;
  else if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    const err = new Error(SERVER_DOWN);
    err.offline = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 422) {
    const err = new Error(data.error || `Error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('Copy failed');
  }
}

/** Starts a download of a file served by the app. */
function downloadFile(url) {
  const link = el('a', { href: url, download: '' });
  document.body.append(link);
  link.click();
  link.remove();
}

let toastTimer;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 3200);
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable (e.g. private window): the preference lasts until reload
  }
}

function readJson(text, fallback) {
  try {
    return JSON.parse(text) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Lower case without accents, as the server compares when searching. */
const fold = (text) => String(text).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** `text` with the occurrences of `query` in <mark> (case and accent insensitive). */
function highlight(text, query) {
  const q = fold(query || '').trim();
  if (!q) return [text];
  let folded = '';
  const origin = []; // position in `folded` -> position in `text`
  for (let i = 0; i < text.length; i += 1) {
    const piece = fold(text[i]);
    for (let k = 0; k < piece.length; k += 1) origin.push(i);
    folded += piece;
  }
  const out = [];
  let pos = 0;
  for (let at = folded.indexOf(q); at >= 0; at = folded.indexOf(q, at + q.length)) {
    const start = origin[at];
    const end = origin[at + q.length - 1] + 1;
    if (start < pos) continue;
    if (start > pos) out.push(text.slice(pos, start));
    out.push(el('mark', {}, text.slice(start, end)));
    pos = end;
  }
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}

function fmtLength(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return '< 1 min';
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  config: null,
  sessions: [],
  folders: [],
  session: null,
  ws: null,
  wsSessionId: null,
  wsRetry: 0,
  rec: { state: 'idle', owner: false, startedAt: 0 },
  capture: null, // AudioCapture (paid services) or BrowserTranscriber (free)
  interim: [],
  streams: new Map(), // blockId -> {controller, phase, query, notice}
  autoScroll: true,
  errors: [], // dismissible error banners
  tab: storageGet('tab') || 'context',
  sort: storageGet('sort') || 'updated',
  query: '', // sidebar search
  results: null, // search results, or null before the first one arrives
  collapsed: new Set(readJson(storageGet('collapsedFolders'), [])),
  drag: null, // {type: 'session'|'folder', id} while dragging in the sidebar
  speechLang: null, // «Transcription only»: the language being recognized
  speechSpeakerId: null, // «Transcription only»: who is speaking now
  view: 'transcript', // 'transcript' | 'recap'
  transcriptScroll: 0,
  recapEditing: false, // editing the summary
  recapDraft: '',
};

const blockEls = new Map(); // blockId -> element references

const dom = {
  sessionList: $('#sessionList'),
  title: $('#sessionTitle'),
  langs: $('#sessionLangs'),
  recordBtn: $('#recordBtn'),
  recordLabel: $('#recordLabel'),
  pauseBtn: $('#pauseBtn'),
  audioSource: $('#audioSource'),
  meterFill: $('#meterFill'),
  recTime: $('#recTime'),
  banners: $('#banners'),
  transcript: $('#transcript'),
  turns: $('#turns'),
  liveRow: $('#liveRow'),
  empty: $('#emptyState'),
  jumpBtn: $('#jumpBtn'),
  panel: $('#panel'),
  sidebar: $('#sidebar'),
  scrim: $('#scrim'),
  speakerMenu: $('#speakerMenu'),
  listMenu: $('#listMenu'),
  search: $('#sessionSearch'),
  sort: $('#sessionSort'),
  viewBar: $('#viewBar'),
  recapView: $('#recapView'),
  recapSummary: $('#recapSummary'),
  notesText: $('#notesText'),
  notesStatus: $('#notesStatus'),
};

function speakerById(id) {
  return state.session?.speakers.find((s) => s.id === id) || null;
}

const isRecordingHere = () => state.rec.owner && state.rec.state !== 'idle';
const isRecordingAnywhere = () => state.rec.state !== 'idle';
/** «Transcription only»: free browser speech recognition, no AI. */
const isFree = (session = state.session) => session?.mode === 'transcription';

// ---------------------------------------------------------------------------
// Config, settings and banners
// ---------------------------------------------------------------------------
async function loadConfig() {
  state.config = await api('GET', '/api/config');
  renderBanners();
  renderVersion();
}

/** «Version of …»: shows whether the latest update has arrived. */
function renderVersion() {
  const node = $('#appVersion');
  const when = state.config?.version ? new Date(state.config.version) : null;
  node.hidden = !when || Number.isNaN(when.getTime());
  if (node.hidden) return;
  node.textContent = `Version of ${when.toLocaleDateString('en-GB')} at ${when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}

function renderBanners() {
  dom.banners.replaceChildren();
  if (state.serverDown) dom.banners.append(el('div', { class: 'banner error', role: 'alert' }, SERVER_DOWN));
  const cfg = state.config;
  if (cfg?.demo && storageGet('demoBannerHidden') !== '1') {
    dom.banners.append(
      el('div', { class: 'banner demo' },
        el('span', { class: 'grow' },
          el('strong', {}, 'Offline demo. '),
          cfg.demo === 'static'
            ? 'Everything runs in your browser: press Start to replay a scripted meeting, then try «Find the answer» on a question, the assistant chat and the summary. No microphone, server or API keys.'
            : 'Press Start to replay a scripted meeting through the real server: local stand-ins replace the speech-to-text service and Claude, so no microphone or API keys are needed.',
        ),
        el('button', {
          class: 'btn btn-small btn-ghost',
          type: 'button',
          onclick: () => {
            storageSet('demoBannerHidden', '1');
            renderBanners();
          },
        }, 'Hide'),
      ),
    );
  }
  const keyBanner = (text) =>
    el('div', { class: 'banner' },
      el('span', { class: 'grow' }, text),
      el('button', { class: 'btn btn-small', type: 'button', onclick: openSettings }, 'Configure'),
    );
  if (state.session?.settings.translateTo && cfg && !cfg.ai.configured) {
    dom.banners.append(keyBanner('Live translation needs an Anthropic API key.'));
  }
  if (state.session && isFree()) {
    if (!speechSupported()) {
      dom.banners.append(el('div', { class: 'banner' }, 'This browser has no free speech recognition: open Transcriptor in Chrome or Edge.'));
    }
  } else if (state.session && cfg) {
    if (!cfg.stt.configured) {
      dom.banners.append(keyBanner('Full mode needs a Soniox or Deepgram API key to transcribe. Without keys, choose «Transcription only» in Options: it is free.'));
    }
    if (!cfg.ai.configured) dom.banners.append(keyBanner('«Find the answer» and the live context need an Anthropic API key.'));
  }
  if (isRecordingAnywhere() && !state.rec.owner) {
    dom.banners.append(el('div', { class: 'banner' }, 'This session is recording in another window.'));
  }
  state.errors.forEach((message, i) => {
    dom.banners.append(
      el('div', { class: 'banner error' },
        el('span', { class: 'grow' }, message),
        el('button', {
          class: 'btn btn-small btn-ghost',
          type: 'button',
          onclick: () => {
            state.errors.splice(i, 1);
            renderBanners();
          },
        }, 'Close'),
      ),
    );
  });
}

function showError(message) {
  if (!state.errors.includes(message)) state.errors.push(message);
  if (state.errors.length > 3) state.errors.shift();
  renderBanners();
}

function openSettings() {
  const dialog = $('#settingsDialog');
  const form = $('#settingsForm');
  form.reset();
  $('#settingsError').hidden = true;
  const cfg = state.config;
  form.sttProvider.value = cfg?.stt.choice || '';
  form.sttProvider.disabled = Boolean(cfg?.stt.choiceFromEnv);
  const states = { soniox: cfg?.stt.soniox, deepgram: cfg?.stt.deepgram, ai: cfg?.ai.configured };
  for (const node of form.querySelectorAll('.key-state')) {
    const ok = states[node.dataset.key];
    node.textContent = ok ? '✓ configured' : 'not configured';
    node.className = `key-state ${ok ? 'ok' : 'missing'}`;
  }
  dialog.showModal();
}

$('#settingsBtn').addEventListener('click', openSettings);
$('#settingsForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const body = form.sttProvider.disabled ? {} : { sttProvider: form.sttProvider.value };
  for (const key of ['sonioxApiKey', 'deepgramApiKey', 'anthropicApiKey']) {
    if (form[key].value.trim()) body[key] = form[key].value.trim();
  }
  try {
    state.config = await api('PUT', '/api/settings', body);
    renderBanners();
    renderRecControls();
    $('#settingsDialog').close();
    toast('Settings saved');
  } catch (err) {
    $('#settingsError').textContent = err.message;
    $('#settingsError').hidden = false;
  }
});

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}

// ---------------------------------------------------------------------------
// Sessions sidebar: folders, sorting and search
// ---------------------------------------------------------------------------
const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
const SORTS = {
  updated: { cmp: (a, b) => b.updatedAt - a.updatedAt, meta: (s) => fmtDate(s.updatedAt) },
  created: { cmp: (a, b) => b.createdAt - a.createdAt, meta: (s) => `created ${fmtDate(s.createdAt)}` },
  title: { cmp: (a, b) => collator.compare(a.title, b.title), meta: (s) => fmtDate(s.updatedAt) },
  duration: { cmp: (a, b) => b.durationMs - a.durationMs, meta: (s) => (s.durationMs ? fmtLength(s.durationMs) : 'never recorded') },
  blocks: { cmp: (a, b) => b.blockCount - a.blockCount, meta: (s) => interventions(s.blockCount) },
};
const MATCH_LABELS = {
  transcript: 'Transcript',
  answer: 'Answer',
  recap: 'Summary',
  notes: 'Personal notes',
  context: 'Context',
  document: 'Document',
  folder: 'Folder',
};

const currentSort = () => SORTS[state.sort] || SORTS.updated;
const sortSessions = (list) => [...list].sort((a, b) => currentSort().cmp(a, b) || b.updatedAt - a.updatedAt);

// Folders can contain folders: each has a parentId (null at the top level).
const folderById = (id) => (id && state.folders.find((f) => f.id === id)) || null;
/** The folder's parent, or null at the top level (also when the parent no longer exists). */
const parentOf = (folder) => (folderById(folder.parentId) ? folder.parentId : null);

/** Visits a folder and the ones above it, nearest first. */
function* foldersUp(id) {
  const seen = new Set();
  for (let f = folderById(id); f && !seen.has(f.id); f = folderById(parentOf(f))) {
    seen.add(f.id);
    yield f;
  }
}

/** "Clients › Acme": names from the top-level folder down to this one. */
const folderPath = (id) => [...foldersUp(id)].reverse().map((f) => f.name).join(' › ');
/** Whether folder `id` is `ancestorId` or somewhere inside it. */
const isInsideFolder = (id, ancestorId) => [...foldersUp(id)].some((f) => f.id === ancestorId);

/** parentId (or null) -> the folders directly inside it. */
function childFolders() {
  const children = new Map();
  for (const folder of state.folders) {
    const parent = parentOf(folder);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(folder);
  }
  return children;
}

/** Every folder in tree order (alphabetical at each level), with its depth and path. */
function folderTree() {
  const children = childFolders();
  const out = [];
  const walk = (parentId, depth) => {
    for (const folder of [...(children.get(parentId) || [])].sort((a, b) => collator.compare(a.name, b.name))) {
      out.push({ folder, depth, path: folderPath(folder.id) });
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** Opens a folder and the folders above it, so what is inside can be seen. */
function expandFolder(id) {
  let changed = false;
  for (const f of foldersUp(id)) if (state.collapsed.delete(f.id)) changed = true;
  if (changed) saveCollapsed();
}

/**
 * Folders follow the same criterion, applied to all the sessions they contain,
 * subfolders included (`inside(id)` lists them).
 */
function sortFolders(folders, inside) {
  const total = (f, key) => inside(f.id).reduce((n, s) => n + (s[key] || 0), 0);
  const latest = (f) => inside(f.id).reduce((t, s) => Math.max(t, s.updatedAt), f.createdAt || 0);
  const cmp = {
    created: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
    title: (a, b) => collator.compare(a.name, b.name),
    duration: (a, b) => total(b, 'durationMs') - total(a, 'durationMs'),
    blocks: (a, b) => total(b, 'blockCount') - total(a, 'blockCount'),
  }[state.sort] || ((a, b) => latest(b) - latest(a));
  return [...folders].sort((a, b) => cmp(a, b) || collator.compare(a.name, b.name));
}

async function loadSessions() {
  const [sessions, folders] = await Promise.all([api('GET', '/api/sessions'), api('GET', '/api/folders')]);
  state.sessions = sessions;
  state.folders = folders;
  renderSessionList();
  renderFolderSelects();
  if (state.query) void searchSessions();
}

function renderSessionList() {
  closeListMenu();
  if (state.query) {
    renderSearchResults();
    return;
  }
  const children = childFolders();
  const sessionsIn = new Map(); // folderId -> the sessions directly inside it
  const loose = [];
  for (const s of state.sessions) {
    if (!folderById(s.folderId)) loose.push(s);
    else if (sessionsIn.has(s.folderId)) sessionsIn.get(s.folderId).push(s);
    else sessionsIn.set(s.folderId, [s]);
  }
  const insideCache = new Map();
  const inside = (id) => {
    if (!insideCache.has(id)) {
      insideCache.set(id, []); // guards against loops
      const all = [...(sessionsIn.get(id) || [])];
      for (const child of children.get(id) || []) all.push(...inside(child.id));
      insideCache.set(id, all);
    }
    return insideCache.get(id);
  };
  const tree = { children, sessionsIn, inside };
  const nodes = sortFolders(children.get(null) || [], inside).map((f) => folderNode(f, tree));
  if (loose.length && state.folders.length) nodes.push(el('div', { class: 'list-label' }, 'No folder'));
  nodes.push(...sortSessions(loose).map((s) => sessionRow(s)));
  if (!state.sessions.length && !state.folders.length) {
    nodes.push(el('p', { class: 'list-note' }, 'No sessions yet. Create one to get started.'));
  }
  dom.sessionList.replaceChildren(...nodes);
}

function renderSearchResults() {
  if (!state.results) {
    dom.sessionList.replaceChildren(el('p', { class: 'list-note' }, 'Searching…'));
    return;
  }
  const live = new Map(state.sessions.map((s) => [s.id, s]));
  const results = state.results.map((r) => ({ ...r, ...live.get(r.id), match: r.match }));
  const n = results.length;
  dom.sessionList.replaceChildren(
    el('div', { class: 'list-label' }, n ? `${n} result${n === 1 ? '' : 's'}` : 'No results'),
    ...sortSessions(results).map((r) => sessionRow(r, r.match)),
  );
}

function sessionRow(s, match = null) {
  const active = state.session?.id === s.id;
  const query = match ? state.query : '';
  const folder = match && match.where !== 'folder' && folderById(s.folderId);
  return el('div', { class: 'session-row', draggable: match ? null : 'true', dataset: { id: s.id } },
    el('button', {
      class: `session-item${active ? ' active' : ''}`,
      type: 'button',
      'aria-current': active ? 'true' : null,
      onclick: () => openSession(s.id),
    },
      el('span', { class: 's-title' }, ...highlight(s.title, query)),
      el('span', { class: 's-meta' },
        s.recording ? el('span', { class: 's-live', title: 'Recording' }) : null,
        isFree(s) ? el('span', { class: 'mode-tag', title: 'Transcription only: free' }, 'Free') : null,
        el('span', {}, [currentSort().meta(s), s.languages.map((l) => l.toUpperCase()).join(' · ')].join(' · ')),
      ),
      match && match.where !== 'title'
        ? el('span', { class: 'search-hit' }, el('strong', {}, `${MATCH_LABELS[match.where] || 'Text'}: `), ...highlight(match.text, query))
        : null,
      folder ? el('span', { class: 's-folder' }, `in «${folderPath(folder.id)}»`) : null,
    ),
    el('button', {
      class: 'more-btn',
      type: 'button',
      title: 'Move or delete',
      'aria-label': `Actions for «${s.title}»`,
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      onclick: (e) => openSessionMenu(s.id, e.currentTarget),
    }, '⋯'),
  );
}

function folderNode(folder, tree) {
  const collapsed = state.collapsed.has(folder.id);
  const subfolders = sortFolders(tree.children.get(folder.id) || [], tree.inside);
  const sessions = sortSessions(tree.sessionsIn.get(folder.id) || []);
  const count = tree.inside(folder.id).length;
  return el('div', { class: `folder${collapsed ? ' collapsed' : ''}`, dataset: { folder: folder.id } },
    el('div', { class: 'folder-head', draggable: 'true', dataset: { dragFolder: folder.id } },
      el('button', {
        class: 'twist',
        type: 'button',
        'aria-expanded': String(!collapsed),
        title: collapsed ? 'Open the folder' : 'Close the folder',
        onclick: () => toggleFolder(folder.id),
      },
        el('span', { class: 'chev', 'aria-hidden': 'true' }, '▾'),
        el('span', { class: 'folder-icon', 'aria-hidden': 'true' }),
        el('span', { class: 'folder-name' }, folder.name),
        el('span', { class: 'folder-count', title: `${count} session${count === 1 ? '' : 's'}, subfolders included` }, String(count)),
      ),
      el('button', {
        class: 'more-btn',
        type: 'button',
        title: 'Subfolders, move, rename or delete',
        'aria-label': `Actions for the folder «${folder.name}»`,
        'aria-haspopup': 'menu',
        'aria-expanded': 'false',
        onclick: (e) => openFolderMenu(folder.id, e.currentTarget),
      }, '⋯'),
    ),
    el('div', { class: 'folder-body' },
      ...subfolders.map((f) => folderNode(f, tree)),
      ...sessions.map((s) => sessionRow(s)),
      subfolders.length || sessions.length ? null : el('p', { class: 'list-note' }, 'Empty: drag a session here.'),
    ),
  );
}

function saveCollapsed() {
  storageSet('collapsedFolders', JSON.stringify([...state.collapsed]));
}

function toggleFolder(id) {
  if (state.collapsed.has(id)) state.collapsed.delete(id);
  else state.collapsed.add(id);
  saveCollapsed();
  renderSessionList();
}

function renderFolderSelects() {
  const tree = folderTree();
  for (const select of [$('#newFolder'), $('#optFolder')]) {
    const value = select.id === 'optFolder' ? state.session?.folderId || '' : select.value;
    select.replaceChildren(
      el('option', { value: '' }, 'No folder'),
      ...tree.map(({ folder, path }) => el('option', { value: folder.id }, path)),
    );
    select.value = tree.some(({ folder }) => folder.id === value) ? value : '';
  }
}

// Search: titles, folders, transcripts, answers, context and document names.
async function searchSessions() {
  const q = state.query;
  if (!q) return;
  try {
    const results = await api('GET', `/api/sessions?q=${encodeURIComponent(q)}`);
    if (state.query !== q) return;
    state.results = results;
    renderSessionList();
  } catch (err) {
    toast(err.message);
  }
}
const scheduleSearch = debounce(() => void searchSessions(), 200);

dom.search.addEventListener('input', () => {
  const q = dom.search.value.trim();
  if (q === state.query) return;
  state.query = q;
  if (!q) state.results = null;
  else scheduleSearch();
  renderSessionList();
});
dom.search.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !dom.search.value) return;
  event.stopPropagation();
  dom.search.value = '';
  dom.search.dispatchEvent(new Event('input'));
});

dom.sort.addEventListener('change', () => {
  state.sort = dom.sort.value;
  storageSet('sort', state.sort);
  renderSessionList();
});

// Menus of sessions and folders
let menuAnchor = null;

function placePopover(menu, anchor) {
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  menu.style.top = `${rect.bottom + 6 + height > window.innerHeight ? Math.max(8, rect.top - height - 6) : rect.bottom + 6}px`;
}

function openListMenu(anchor, items) {
  if (menuAnchor === anchor && !dom.listMenu.hidden) {
    closeListMenu();
    return;
  }
  closeListMenu();
  dom.listMenu.replaceChildren(
    ...items.map((item) => {
      if (item.label) return el('div', { class: 'pop-label' }, item.label);
      if (item.separator) return el('div', { class: 'pop-sep', role: 'separator' });
      return el('button', {
        class: `pop-item${item.current ? ' current' : ''}${item.danger ? ' danger' : ''}`,
        type: 'button',
        role: 'menuitem',
        disabled: item.disabled,
        style: item.depth ? `padding-left:${8 + item.depth * 14}px` : null,
        onclick: () => {
          closeListMenu();
          item.action();
        },
      }, item.text);
    }),
  );
  dom.listMenu.hidden = false;
  placePopover(dom.listMenu, anchor);
  anchor.setAttribute('aria-expanded', 'true');
  menuAnchor = anchor;
}

function closeListMenu() {
  if (dom.listMenu.hidden) return;
  dom.listMenu.hidden = true;
  menuAnchor?.setAttribute('aria-expanded', 'false');
  menuAnchor = null;
}

function openSessionMenu(id, anchor) {
  const s = state.sessions.find((x) => x.id === id);
  if (!s) return;
  openListMenu(anchor, [
    { label: 'Move to' },
    ...folderTree().map(({ folder: f, depth }) => ({
      text: s.folderId === f.id ? `${f.name} ✓` : f.name,
      depth,
      current: s.folderId === f.id,
      disabled: s.folderId === f.id,
      action: () => moveSession(id, f.id),
    })),
    { text: 'No folder', current: !s.folderId, disabled: !s.folderId, action: () => moveSession(id, null) },
    { text: '+ New folder…', action: () => openFolderDialog({ onCreated: (folder) => moveSession(id, folder.id) }) },
    { separator: true },
    { text: 'Download text (.txt)', action: () => downloadFile(`/api/sessions/${id}/export.txt`) },
    { text: 'Delete session', danger: true, action: () => deleteSession(id) },
  ]);
}

function openFolderMenu(id, anchor) {
  const folder = folderById(id);
  if (!folder) return;
  const parent = parentOf(folder);
  // A folder can go anywhere except inside itself or one of its subfolders.
  const targets = folderTree().filter(({ folder: f }) => !isInsideFolder(f.id, id));
  openListMenu(anchor, [
    { text: '+ New session here…', action: () => openNewSession({ folderId: id }) },
    { text: '+ New subfolder…', action: () => openFolderDialog({ parentId: id }) },
    { text: 'Rename…', action: () => openFolderDialog({ folder }) },
    { label: 'Move to' },
    { text: parent ? 'Top level' : 'Top level ✓', current: !parent, disabled: !parent, action: () => moveFolder(id, null) },
    ...targets.map(({ folder: f, depth }) => ({
      text: f.id === parent ? `${f.name} ✓` : f.name,
      depth: depth + 1,
      current: f.id === parent,
      disabled: f.id === parent,
      action: () => moveFolder(id, f.id),
    })),
    { separator: true },
    { text: 'Delete folder', danger: true, action: () => deleteFolder(folder) },
  ]);
}

async function moveFolder(id, parentId) {
  const folder = folderById(id);
  if (!folder || parentOf(folder) === parentId) return;
  if (parentId && isInsideFolder(parentId, id)) {
    toast('A folder cannot go inside itself or one of its subfolders.');
    return;
  }
  try {
    Object.assign(folder, await api('PATCH', `/api/folders/${id}`, { parentId }));
    if (parentId) expandFolder(parentId);
    renderSessionList();
    renderFolderSelects();
    toast(parentId ? `Folder moved to «${folderPath(parentId)}»` : 'Folder moved to the top level');
  } catch (err) {
    toast(err.message);
  }
}

async function moveSession(id, folderId) {
  const entry = state.sessions.find((s) => s.id === id);
  if (!entry || (entry.folderId || null) === folderId) return;
  try {
    await api('PATCH', `/api/sessions/${id}`, { folderId });
    entry.folderId = folderId;
    if (state.session?.id === id) state.session.folderId = folderId;
    if (folderId) expandFolder(folderId);
    renderSessionList();
    renderFolderSelects();
    toast(folderId ? `Moved to «${folderPath(folderId)}»` : 'Moved out of folders');
  } catch (err) {
    toast(err.message);
  }
}

async function deleteFolder(folder) {
  const where = parentOf(folder) ? `into the folder «${folderPath(parentOf(folder))}»` : 'out of folders';
  if (!confirm(`Delete the folder «${folder.name}»? The sessions and subfolders it contains are not lost: they move ${where}.`)) return;
  try {
    const result = await api('DELETE', `/api/folders/${folder.id}`);
    if (state.collapsed.delete(folder.id)) saveCollapsed();
    if (state.session?.folderId === folder.id) state.session.folderId = result.parentId ?? null;
    await loadSessions();
    toast('Folder deleted');
  } catch (err) {
    toast(err.message);
  }
}

async function deleteSession(id) {
  const entry = state.sessions.find((s) => s.id === id);
  const title = entry?.title || state.session?.title || '';
  if (!confirm(`Delete the session «${title}» with its transcript, answers and documents?`)) return;
  const current = state.session?.id === id;
  if (current && isRecordingHere()) await stopRecording();
  try {
    await api('DELETE', `/api/sessions/${id}`);
  } catch (err) {
    toast(err.message);
    return;
  }
  if (current) {
    if (state.ws) {
      state.ws.onclose = null;
      state.ws.close();
      state.ws = null;
    }
    state.recapEditing = false;
    state.recapDraft = '';
    clearTimeout(notes.timer);
    notes.pending = false;
    state.session = null;
    history.replaceState(null, '', location.pathname);
  }
  await loadSessions();
  if (!current) return;
  const next = sortSessions(state.sessions)[0];
  if (next) await openSession(next.id);
  else renderSession();
}

let folderDialogState = { folder: null, parentId: null, onCreated: null };

/** Renames `folder`, or creates a new folder (inside `parentId` when given). */
function openFolderDialog({ folder = null, parentId = null, onCreated = null } = {}) {
  const form = $('#folderForm');
  form.reset();
  folderDialogState = { folder, parentId, onCreated };
  $('#folderDialogTitle').textContent = folder
    ? 'Rename folder'
    : parentId
      ? `New folder inside «${folderById(parentId)?.name || ''}»`
      : 'New folder';
  const input = form.elements.namedItem('name');
  input.value = folder?.name || '';
  $('#folderDialog').showModal();
  input.select();
}

$('#newFolderBtn').addEventListener('click', () => openFolderDialog());
$('#folderForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = event.currentTarget.elements.namedItem('name');
  const name = input.value.trim();
  if (!name) {
    input.focus();
    return;
  }
  const { folder, parentId, onCreated } = folderDialogState;
  try {
    if (folder) {
      const updated = await api('PATCH', `/api/folders/${folder.id}`, { name });
      Object.assign(folderById(folder.id) || {}, updated);
    } else {
      const created = await api('POST', '/api/folders', { name, parentId });
      state.folders.push(created);
      if (parentId) expandFolder(parentId);
      if (onCreated) await onCreated(created);
    }
    $('#folderDialog').close();
    renderSessionList();
    renderFolderSelects();
  } catch (err) {
    toast(err.message);
  }
});

// Drag a session or a folder onto a folder (or onto the list, to bring it to the top level).
const dropTargetOf = (event) => event.target.closest?.('.folder') || dom.sessionList;

function clearDropTarget() {
  dom.sessionList.classList.remove('drop-target');
  for (const node of dom.sessionList.querySelectorAll('.drop-target')) node.classList.remove('drop-target');
}

dom.sessionList.addEventListener('dragstart', (event) => {
  if (state.query) return;
  const row = event.target.closest?.('.session-row');
  const head = row ? null : event.target.closest?.('.folder-head');
  if (!row && !head) return;
  state.drag = row ? { type: 'session', id: row.dataset.id } : { type: 'folder', id: head.dataset.dragFolder };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', (row ? row.querySelector('.s-title') : head.querySelector('.folder-name'))?.textContent || '');
  (row || head.closest('.folder')).classList.add('dragging');
  closeListMenu();
});
dom.sessionList.addEventListener('dragend', () => {
  state.drag = null;
  clearDropTarget();
  for (const node of dom.sessionList.querySelectorAll('.dragging')) node.classList.remove('dragging');
});
dom.sessionList.addEventListener('dragover', (event) => {
  if (!state.drag) return;
  const into = dropTargetOf(event).dataset.folder || null;
  if (state.drag.type === 'folder' && into && isInsideFolder(into, state.drag.id)) {
    clearDropTarget(); // not inside itself: no drop here
    return;
  }
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const target = dropTargetOf(event);
  if (!target.classList.contains('drop-target')) {
    clearDropTarget();
    target.classList.add('drop-target');
  }
});
dom.sessionList.addEventListener('dragleave', (event) => {
  if (!dom.sessionList.contains(event.relatedTarget)) clearDropTarget();
});
dom.sessionList.addEventListener('drop', (event) => {
  if (!state.drag) return;
  event.preventDefault();
  const { type, id } = state.drag;
  const folderId = dropTargetOf(event).dataset.folder || null;
  state.drag = null;
  clearDropTarget();
  if (type === 'session') void moveSession(id, folderId);
  else void moveFolder(id, folderId);
});
dom.sessionList.addEventListener('scroll', closeListMenu);
window.addEventListener('resize', closeListMenu);

// ---------------------------------------------------------------------------
// New session
// ---------------------------------------------------------------------------
function languageChips(container, name, selected, disabled = false) {
  container.replaceChildren(
    ...(state.config?.languages || Object.entries(LANG_LABELS).map(([code, label]) => ({ code, label }))).map((lang) =>
      el('label', { class: 'chip' },
        el('input', { type: 'checkbox', name, value: lang.code, checked: selected.includes(lang.code), disabled }),
        lang.label,
      ),
    ),
  );
}

/** `folderId`: the folder the new session goes into (default: the open session's). */
function openNewSession({ folderId: into } = {}) {
  const dialog = $('#newSessionDialog');
  const form = $('#newSessionForm');
  form.reset();
  $('#newSessionError').hidden = true;
  languageChips($('#newLanguages'), 'languages', ['en']);
  // The mode chosen last time; without API keys only the free mode can transcribe.
  const mode = storageGet('newMode') || (state.config && !state.config.stt.configured ? 'transcription' : 'full');
  for (const radio of form.querySelectorAll('input[name="mode"]')) radio.checked = radio.value === mode;
  renderFolderSelects();
  const folderId = into || state.session?.folderId;
  $('#newFolder').value = folderId && state.folders.some((f) => f.id === folderId) ? folderId : '';
  updateNewSessionMode();
  dialog.showModal();
  form.elements.namedItem('title').focus();
}

function updateNewSessionMode() {
  const free = $('#newSessionForm').querySelector('input[name="mode"]:checked')?.value === 'transcription';
  $('#newInstructionsField').hidden = free;
}

$('#newSessionBtn').addEventListener('click', () => openNewSession());
$('#newSessionForm').addEventListener('change', (event) => {
  if (event.target.name === 'mode') updateNewSessionMode();
});
$('#newSessionForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const languages = [...form.querySelectorAll('input[name="languages"]:checked')].map((i) => i.value);
  const mode = form.querySelector('input[name="mode"]:checked')?.value || 'full';
  const error = $('#newSessionError');
  if (!languages.length) {
    error.textContent = 'Choose at least one language.';
    error.hidden = false;
    return;
  }
  try {
    const session = await api('POST', '/api/sessions', {
      title: form.elements.namedItem('title').value,
      languages,
      mode,
      folderId: $('#newFolder').value || null,
      settings: { instructions: form.elements.namedItem('instructions').value },
    });
    storageSet('newMode', mode);
    $('#newSessionDialog').close();
    await loadSessions();
    await openSession(session.id);
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
});

async function openSession(id) {
  if (state.session?.id === id && state.ws) return closeDrawers();
  if (!(await leaveSessionEdits())) return;
  if (isRecordingHere()) {
    if (!confirm('The current recording will be stopped. Continue?')) return;
    await stopRecording();
  }
  closeDrawers();
  for (const stream of state.streams.values()) stream.controller.abort();
  state.streams.clear();
  let session;
  try {
    session = await api('GET', `/api/sessions/${id}`);
  } catch (err) {
    toast(err.message);
    return;
  }
  state.session = session;
  state.interim = [];
  state.errors = [];
  state.rec = { state: session.recording ? 'live' : 'idle', owner: false, startedAt: 0 };
  const savedLang = storageGet(`speechLang:${id}`);
  state.speechLang = session.languages.includes(savedLang) ? savedLang : session.languages[0];
  state.speechSpeakerId = session.speakers.some((sp) => sp.id === session.currentSpeakerId) ? session.currentSpeakerId : null;
  speech.utter = null;
  if (session.folderId) expandFolder(session.folderId);
  history.replaceState(null, '', `#${id}`);
  renderSession();
  renderSessionList();
  connectSocket(id);
}

function renderSession() {
  const s = state.session;
  subtitles.refresh(); // they follow the open session
  document.body.classList.toggle('transcription-mode', isFree());
  dom.title.disabled = !s;
  dom.title.value = s?.title || '';
  renderSessionHeader();
  renderTranslationLayout();
  dom.turns.replaceChildren();
  blockEls.clear();
  if (s) for (const block of s.blocks) upsertBlock(block);
  renderInterim();
  renderEmpty();
  renderLiveControls();
  renderRecControls();
  renderBanners();
  renderPanel();
  if (!notes.pending && document.activeElement !== dom.notesText) {
    dom.notesStatus.textContent = '';
    dom.notesText.value = s?.recapNotes?.text || '';
  }
  state.autoScroll = true;
  renderView();
  scrollToBottom(true);
}

/** Languages and mode under the title. */
function renderSessionHeader() {
  const s = state.session;
  const tags = (s?.languages || []).map((l) => el('span', { class: 'lang-tag', title: LANG_LABELS[l] }, l.toUpperCase()));
  if (s && isFree()) {
    const translating = Boolean(s.settings.translateTo);
    tags.push(el('span', {
      class: 'mode-badge',
      title: translating
        ? 'Free transcription with the browser’s speech recognition; live translation uses Claude Haiku 5.5 (a few cents per hour)'
        : 'Transcription with the browser’s speech recognition, at no cost',
    }, translating ? 'Transcription only · AI translation' : 'Transcription only · free'));
  }
  dom.langs.replaceChildren(...tags);
}

/** Shows or hides what depends on the session's mode (AI features, free-mode controls). */
function applyMode() {
  document.body.classList.toggle('transcription-mode', isFree());
  renderSessionHeader();
  renderLiveControls();
  renderBanners();
  renderEmpty();
  renderRecControls();
  renderPanel();
}

// ---------------------------------------------------------------------------
// Real-time channel
// ---------------------------------------------------------------------------
function connectSocket(sessionId) {
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws/sessions/${encodeURIComponent(sessionId)}`);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;
  state.wsSessionId = sessionId;
  ws.onopen = () => {
    state.wsRetry = 0;
    if (state.serverDown) {
      state.serverDown = false;
      renderBanners();
    }
  };
  ws.onmessage = (event) => {
    if (state.ws !== ws) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleMessage(msg);
    subtitles.refresh();
  };
  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.ws = null;
    if (state.capture) {
      stopCapture();
      showError('Connection to the server lost: recording was interrupted.');
    }
    state.rec = { state: 'idle', owner: false, startedAt: 0 };
    renderRecControls();
    // Reconnect and resynchronize the session.
    const delay = Math.min(10_000, 1000 * 2 ** state.wsRetry);
    state.wsRetry += 1;
    setTimeout(async () => {
      if (state.session?.id !== sessionId || state.ws) return;
      try {
        state.session = await api('GET', `/api/sessions/${sessionId}`);
        renderSession();
      } catch (err) {
        if (err.offline && !state.serverDown) {
          state.serverDown = true; // shown until the connection comes back
          renderBanners();
        }
        if (err.status === 404) {
          showError('This session no longer exists.');
          return;
        }
        // server still down: connectSocket retries
      }
      connectSocket(sessionId);
    }, delay);
  };
}

// ---------------------------------------------------------------------------
// Subtitles: the live transcript in an always-on-top window
// ---------------------------------------------------------------------------
const SUBTITLE_BLOCKS = 4; // recent blocks shown (two lines keep only the end)

/**
 * What the subtitles show: the last blocks, then the words still being recognized.
 * Only the words, without who said them; and the translation, when it is on.
 */
function subtitleContent() {
  const s = state.session;
  const languages = Object.entries(LANG_LABELS);
  if (!s) return { original: [], translation: null, translateTo: null, languages, note: '' };
  const translateTo = s.settings.translateTo || null;
  const original = [];
  const translation = [];
  for (const block of s.blocks.slice(-SUBTITLE_BLOCKS)) {
    original.push({ text: block.text || '' });
    const pending = state.interim.filter((seg) => seg.attachTo === block.id).map((seg) => seg.text).join('');
    if (pending) original.push({ text: pending, pending: true });
    if (translateTo) translation.push({ text: block.translation?.lang === translateTo ? block.translation.text : block.provisionalTranslation || '' });
  }
  const loose = state.interim.filter((seg) => !seg.attachTo || !s.blocks.some((b) => b.id === seg.attachTo));
  for (const seg of loose) original.push({ text: seg.text, pending: true });
  if (translateTo && loose.length && state.liveTranslation?.lang === translateTo) translation.push({ text: state.liveTranslation.text, pending: true });
  const note = translateTo && !state.config?.ai.configured ? 'Translation needs the Anthropic API key (Settings).' : '';
  return { original, translation: translateTo ? translation : null, translateTo, languages, note };
}

const subtitles = new Subtitles({
  content: subtitleContent,
  // The same simultaneous translation as in the transcript.
  setTranslation: (code) => {
    const select = $('#translateSelect');
    select.value = code || '';
    select.dispatchEvent(new Event('change'));
  },
  onChange: (open) => {
    $('#subtitlesBtn').setAttribute('aria-pressed', String(open));
    $('#subtitlesBtn').textContent = open ? 'Subtitles on' : 'Subtitles';
  },
});

$('#subtitlesBtn').addEventListener('click', async () => {
  if (subtitles.open) {
    subtitles.close();
    return;
  }
  if (!subtitlesSupported()) {
    toast('Subtitles on top of other apps work in an up-to-date Chrome or Edge (version 116 or later).');
    return;
  }
  try {
    await subtitles.show();
  } catch (err) {
    toast(`Cannot open the subtitles: ${err.message}`);
  }
});

function handleMessage(msg) {
  const s = state.session;
  if (!s) return;
  switch (msg.type) {
    case 'status':
      onStatus(msg);
      break;
    case 'translation-live':
      state.liveTranslation = msg.translation;
      renderInterim();
      break;
    case 'translation': {
      const block = s.blocks.find((b) => b.id === msg.blockId);
      if (!block) break;
      block.translation = msg.translation;
      block.translationError = msg.error || null;
      renderTranslation(block);
      break;
    }
    case 'block': {
      const i = s.blocks.findIndex((b) => b.id === msg.block.id);
      // A new block takes over the translation of the phrase it came from, until its own arrives.
      const provisional = i >= 0 ? s.blocks[i].provisionalTranslation : state.liveTranslation?.text;
      if (provisional && !msg.block.translation) msg.block.provisionalTranslation = provisional;
      if (i >= 0) s.blocks[i] = msg.block;
      else s.blocks.push(msg.block);
      upsertBlock(msg.block);
      renderEmpty();
      updateSpeakerCounts();
      scrollToBottom();
      break;
    }
    case 'interim':
      state.interim = msg.segments || [];
      renderInterim();
      renderEmpty();
      scrollToBottom();
      break;
    case 'voice':
      speech.voice = msg.state;
      speech.voiceMessage = msg.message || '';
      if (msg.state === 'off' && msg.message) toast(`Voice recognition not available: ${msg.message}`);
      if (msg.speakerId && s.speakers.some((sp) => sp.id === msg.speakerId) && Date.now() > speech.chosenHereUntil) {
        // The voice heard: it becomes «who is speaking» for the next words.
        s.currentSpeakerId = msg.speakerId;
        state.speechSpeakerId = msg.speakerId;
        if (speech.utter && Date.now() - speech.utter.startedAt < SWITCH_GRACE_MS) speech.utter.speakerId = msg.speakerId;
        renderLiveControls();
      }
      renderVoiceChip();
      break;
    case 'speakers':
      s.speakers = msg.speakers;
      renderLiveControls();
      refreshAllBlocks();
      renderSpeakersPanel();
      break;
    case 'reassign':
      for (const block of s.blocks) if (block.speakerId === msg.from) block.speakerId = msg.to;
      if (speech.utter?.speakerId === msg.from) speech.utter.speakerId = msg.to;
      if (state.speechSpeakerId === msg.from) state.speechSpeakerId = msg.to;
      if (s.currentSpeakerId === msg.from) s.currentSpeakerId = msg.to;
      refreshAllBlocks();
      renderSpeakersPanel();
      break;
    case 'chat':
      // From another window, or the saved version once an answer is done.
      if (!assistant.streaming) {
        s.chat = msg.chat;
        renderAssistant();
      }
      break;
    case 'answer':
      if (state.streams.has(msg.blockId)) break; // this window is streaming it
      if (msg.answer) s.answers[msg.blockId] = msg.answer;
      else delete s.answers[msg.blockId];
      renderAnswer(msg.blockId);
      break;
    case 'context':
      s.context = msg.context;
      renderContext();
      break;
    case 'documents':
      s.documents = msg.documents;
      renderDocuments();
      break;
    case 'session': {
      const modeChanged = msg.mode !== undefined && msg.mode !== s.mode;
      const translateBefore = s.settings.translateTo || null;
      s.title = msg.title;
      s.languages = msg.languages;
      s.settings = msg.settings;
      if (msg.mode !== undefined) s.mode = msg.mode;
      if (msg.folderId !== undefined) s.folderId = msg.folderId;
      if (msg.currentSpeakerId !== undefined) {
        s.currentSpeakerId = msg.currentSpeakerId;
        // Chosen in another window: follow it, unless this window chose a moment ago.
        const valid = s.speakers.some((sp) => sp.id === msg.currentSpeakerId);
        if (valid && Date.now() > speech.chosenHereUntil) state.speechSpeakerId = msg.currentSpeakerId;
      }
      if (document.activeElement !== dom.title) dom.title.value = s.title;
      updateListEntry(s);
      const translationChanged = (msg.settings?.translateTo || null) !== translateBefore;
      if (modeChanged) applyMode();
      if (translationChanged) {
        renderTranslationLayout();
        for (const block of s.blocks) renderTranslation(block);
        renderBanners();
      }
      if (!modeChanged) {
        renderSessionHeader();
        renderLiveControls();
        renderOptions();
      }
      break;
    }
    case 'recap': {
      const wasWriting = s.recapWriting;
      s.recap = msg.recap;
      if (msg.notes !== undefined && !notes.pending) s.recapNotes = msg.notes;
      s.recapWriting = Boolean(msg.writing);
      s.recapError = msg.error || null;
      renderView();
      if (wasWriting && !s.recapWriting && !msg.error && s.recap?.source === 'auto' && state.view !== 'recap') {
        toast('Summary ready: you will find it under «Summary»');
      }
      break;
    }
    case 'error':
      showError(msg.message);
      if (msg.fatal) {
        stopCapture();
        if (state.rec.state === 'connecting') {
          state.rec = { state: 'idle', owner: false, startedAt: 0 };
          renderRecControls();
        }
      }
      break;
    default:
  }
}

function onStatus(msg) {
  const wasIdle = state.rec.state === 'idle';
  state.rec.state = msg.state;
  state.rec.owner = Boolean(msg.owner);
  if (msg.state === 'idle') {
    stopCapture();
    state.rec.startedAt = 0;
    state.interim = [];
    renderInterim();
    loadSessions().catch(() => {});
  } else if (wasIdle && !state.rec.startedAt) {
    state.rec.startedAt = Date.now();
  }
  renderRecControls();
  renderBanners();
  renderOptions();
}

// ---------------------------------------------------------------------------
// Transcript rendering
// ---------------------------------------------------------------------------
function createBlockEl(block) {
  const refs = {};
  refs.pill = el('button', {
    class: 'speaker-pill',
    type: 'button',
    title: 'Rename or change speaker',
    onclick: (e) => openSpeakerMenu(block.id, e.currentTarget),
  });
  refs.time = el('time', { class: 'block-time' });
  refs.lang = el('span', { class: 'block-lang' });
  refs.textNode = document.createTextNode('');
  refs.pending = el('span', { class: 'pending' });
  refs.text = el('p', { class: 'block-text' }, refs.textNode, refs.pending);
  refs.btn = el('button', { class: 'find-btn', type: 'button', onclick: () => onFindClick(block.id) }, 'Find the answer');
  refs.article = el('article', { class: 'block' },
    el('div', { class: 'block-main' }, el('header', { class: 'block-head' }, refs.pill, refs.time, refs.lang), refs.text),
    refs.btn,
  );
  refs.trText = el('p', { class: 'translation-text' });
  refs.trState = el('span', { class: 'translation-state' });
  refs.translation = el('div', { class: 'translation', 'aria-label': 'Translation' }, refs.trState, refs.trText);
  refs.li = el('li', { class: 'turn', dataset: { id: block.id } }, refs.article, refs.translation);
  dom.turns.append(refs.li);
  blockEls.set(block.id, refs);
  return refs;
}

function upsertBlock(block) {
  const refs = blockEls.get(block.id) || createBlockEl(block);
  const speaker = speakerById(block.speakerId);
  refs.article.style.setProperty('--spk', speaker?.color || '#64748b');
  refs.article.classList.toggle('is-me', Boolean(speaker?.isMe));
  refs.pill.textContent = speaker?.name || 'Unknown';
  refs.time.textContent = fmtTime(block.t0);
  refs.time.dateTime = new Date(block.t0 || Date.now()).toISOString();
  refs.lang.textContent = state.session.languages.length > 1 && block.lang ? block.lang : '';
  refs.textNode.textContent = block.text;
  refs.btn.classList.toggle('is-question', /\?\s*$/.test(block.text) && !speaker?.isMe);
  renderTranslation(block, refs);
  renderAnswer(block.id);
  renderDraft(block.id);
}

/** The translation box next to a block (simultaneous translation). */
function renderTranslation(block, refs = blockEls.get(block.id)) {
  if (!refs) return;
  const target = state.session?.settings.translateTo;
  refs.translation.style.setProperty('--spk', speakerById(block.speakerId)?.color || '#64748b');
  if (!target) {
    refs.trText.textContent = '';
    refs.trState.textContent = '';
    return;
  }
  const t = block.translation?.lang === target ? block.translation : null;
  // Until its own arrives, a new block shows the translation of the phrase it came from.
  refs.trText.textContent = t?.text || block.provisionalTranslation || '';
  // Still translating the latest words (final or still being recognized)?
  const shown = `${block.text}${refs.pending.textContent || ''}`.trim();
  const behind = !t || t.source !== shown;
  refs.translation.classList.toggle('behind', behind);
  refs.trState.textContent = block.translationError
    ? `Translation failed: ${block.translationError}`
    : behind ? (t || block.provisionalTranslation ? '…' : 'Translating…') : '';
}

/** Two columns (original | translation) when simultaneous translation is on. */
function renderTranslationLayout() {
  const target = state.session?.settings.translateTo || null;
  dom.turns.classList.toggle('bilingual', Boolean(target));
  $('#bilingualHead').hidden = !target;
  $('#bilingualTarget').textContent = target ? `Translation · ${LANG_LABELS[target] || target}` : 'Translation';
  const select = $('#translateSelect');
  if (!select.options.length) {
    select.append(
      el('option', { value: '' }, 'Off'),
      ...Object.entries(LANG_LABELS).map(([code, label]) => el('option', { value: code }, `in ${label}`)),
    );
  }
  select.value = target || '';
}

function refreshAllBlocks() {
  for (const block of state.session.blocks) upsertBlock(block);
  renderInterim();
}

function renderInterim() {
  const touched = new Set();
  for (const [id, refs] of blockEls) {
    if (refs.pending.textContent) {
      refs.pending.textContent = '';
      touched.add(id);
    }
  }
  const loose = [];
  for (const seg of state.interim) {
    const refs = seg.attachTo && blockEls.get(seg.attachTo);
    if (refs) {
      refs.pending.textContent += seg.text;
      touched.add(seg.attachTo);
    } else loose.push(seg);
  }
  const words = loose.map((seg) => {
    const speaker = speakerById(seg.speakerId);
    return el('div', {},
      el('span', { class: 'live-speaker', style: `color:${speaker?.color || 'inherit'}` }, speaker ? speaker.name : '…'),
      seg.text,
    );
  });
  // With simultaneous translation, the phrase being spoken has its translation beside it.
  const target = state.session?.settings.translateTo;
  if (!loose.length) state.liveTranslation = null;
  dom.liveRow.classList.toggle('bilingual', Boolean(target));
  if (target && loose.length) {
    const t = state.liveTranslation?.lang === target ? state.liveTranslation : null;
    dom.liveRow.replaceChildren(
      el('div', { class: 'live-original' }, ...words),
      el('div', { class: 'live-translation' }, t?.text || el('span', { class: 'translation-state' }, 'Translating…')),
    );
  } else {
    dom.liveRow.replaceChildren(...words);
  }
  dom.liveRow.hidden = !loose.length;
  for (const id of touched) {
    const block = state.session?.blocks.find((b) => b.id === id);
    if (block) renderTranslation(block);
  }
}

function renderEmpty() {
  const s = state.session;
  const hasContent = s && (s.blocks.length || state.interim.length);
  dom.empty.hidden = Boolean(hasContent);
  if (hasContent) return;
  if (!s) {
    dom.empty.replaceChildren(
      el('h2', {}, 'Welcome to Transcriptor'),
      el('p', {}, 'Create a session for each meeting or call: choose the languages, upload the useful documents and start transcribing.'),
      el('button', { class: 'btn btn-primary', type: 'button', onclick: openNewSession }, '+ New session'),
    );
    return;
  }
  const languages = s.languages.map((l) => LANG_LABELS[l] || l).join(', ');
  if (isFree()) {
    dom.empty.replaceChildren(
      el('h2', {}, 'Transcription only · free'),
      el('p', {}, `Press «Start» and speak: the browser’s speech recognition transcribes, with no API keys and no cost. Languages: ${languages}.`),
      el('ul', {},
        el('li', {}, 'In person: choose «In person (microphone)»; the computer’s microphone hears everyone in the room.'),
        el('li', {}, 'Call on speakers: the microphone also hears the voices from the call. Keep the volume audible.'),
        el('li', {}, 'Call with headphones: when starting, share the call’s tab (or screen) with audio; your voice and the call audio are mixed.'),
        el('li', {}, 'Show who is speaking with the buttons above the transcript or the keys 1–9. Fix a wrong turn by clicking the name.'),
        state.session.settings.voiceId !== false
          ? el('li', {}, 'Voices are recognised automatically: each new voice becomes a new speaker. The first time you speak, press the key with your name («Me») so it learns your voice.')
          : null,
        s.languages.length > 1 ? el('li', {}, 'The browser recognises one language at a time: switch it with the «Language» buttons, even while recording.') : null,
      ),
    );
    return;
  }
  dom.empty.replaceChildren(
    el('h2', {}, 'Ready to transcribe'),
    el('p', {}, `Press «Start» and speak. Languages: ${languages}.`),
    el('ul', {},
      el('li', {}, 'Choose where the conversation takes place: in person, call on speakers or call with headphones (with headphones, share the call’s tab or screen with audio).'),
      el('li', {}, 'Click «Find the answer» next to a question: the answer appears below while the transcript continues.'),
      el('li', {}, 'Shortcut: Ctrl/⌘ + Enter finds the answer to the last question you were asked.'),
      el('li', {}, 'Upload agendas, slides and notes in the «Documents» panel.'),
    ),
  );
}

function nearBottom() {
  const t = dom.transcript;
  return t.scrollHeight - t.scrollTop - t.clientHeight < 120;
}

function scrollToBottom(force = false) {
  if (!force && !state.autoScroll) {
    if (state.view === 'transcript') dom.jumpBtn.hidden = false;
    return;
  }
  requestAnimationFrame(() => {
    dom.transcript.scrollTop = dom.transcript.scrollHeight;
  });
}

dom.transcript.addEventListener('scroll', () => {
  state.autoScroll = nearBottom();
  if (state.autoScroll) dom.jumpBtn.hidden = true;
});
dom.jumpBtn.addEventListener('click', () => {
  state.autoScroll = true;
  dom.jumpBtn.hidden = true;
  scrollToBottom(true);
});

// ---------------------------------------------------------------------------
// Find the answer
// ---------------------------------------------------------------------------
function onFindClick(blockId) {
  if (state.streams.has(blockId)) return;
  void startQuestion(blockId);
}

// First step: the last question addressed to the user, found in the recent
// conversation up to the clicked passage, shown in a box to confirm or correct.
const drafts = new Map(); // blockId -> {status: 'finding'|'ready', text, found, error}

async function startQuestion(blockId) {
  const session = state.session;
  if (!session || drafts.get(blockId)?.status === 'finding') return;
  if (!state.config?.ai.configured) {
    openSettings();
    toast('Add the Anthropic API key to use «Find the answer».');
    return;
  }
  drafts.set(blockId, { status: 'finding' });
  renderDraft(blockId);
  revealAnswer(blockId);
  let draft;
  try {
    const res = await api('POST', `/api/sessions/${session.id}/blocks/${blockId}/question`);
    draft = { status: 'ready', text: res.question, found: res.found, error: res.error || null };
  } catch (err) {
    const block = session.blocks.find((b) => b.id === blockId);
    draft = { status: 'ready', text: block?.text || '', found: false, error: err.message };
  }
  if (!drafts.has(blockId)) return; // cancelled meanwhile
  drafts.set(blockId, draft);
  if (state.session !== session) return;
  renderDraft(blockId);
  const input = blockEls.get(blockId)?.draftInput;
  if (input) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

function sendDraft(blockId) {
  const refs = blockEls.get(blockId);
  const question = refs?.draftInput?.value.trim();
  if (!question) return toast('Write the question to answer.');
  drafts.delete(blockId);
  renderDraft(blockId);
  void findAnswer(blockId, question);
}

function cancelDraft(blockId) {
  drafts.delete(blockId);
  renderDraft(blockId);
}

function renderDraft(blockId) {
  const refs = blockEls.get(blockId);
  if (!refs) return;
  const draft = drafts.get(blockId);
  if (!draft) {
    refs.draftEl?.remove();
    refs.draftEl = null;
    refs.draftStatus = null;
    return;
  }
  if (refs.draftEl && refs.draftStatus === draft.status) return; // keep what is being typed
  refs.draftEl?.remove();
  refs.draftStatus = draft.status;
  if (draft.status === 'finding') {
    refs.draftEl = el('section', { class: 'question-draft', 'aria-live': 'polite' },
      el('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Looking for the last question in the conversation…',
      el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => cancelDraft(blockId) }, 'Cancel'));
  } else {
    refs.draftInput = el('textarea', { class: 'input question-input', rows: 2, 'aria-label': 'Question to answer' });
    refs.draftInput.value = draft.text;
    refs.draftInput.addEventListener('input', () => (draft.text = refs.draftInput.value)); // kept if the block is redrawn
    refs.draftInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey) && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        sendDraft(blockId);
      } else if (e.key === 'Escape') cancelDraft(blockId);
    });
    const note = draft.error
      ? 'Could not find the question: fix the text below.'
      : draft.found
        ? 'Question found in the conversation: edit it if needed, then get the answer.'
        : 'No recent question: here is what to reply to. Edit it if needed.';
    refs.draftEl = el('section', { class: 'question-draft ready' },
      el('div', { class: 'question-note' }, note),
      refs.draftInput,
      el('div', { class: 'question-actions' },
        el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => cancelDraft(blockId) }, 'Cancel'),
        el('button', { type: 'button', class: 'btn btn-small btn-primary', onclick: () => sendDraft(blockId) }, 'Get the answer'),
      ),
    );
  }
  if (refs.answerEl) refs.li.insertBefore(refs.draftEl, refs.answerEl);
  else refs.li.append(refs.draftEl);
}

/** The words being said right now that belong to no block yet (sent with a follow-up). */
function looseLiveText() {
  return state.interim.filter((seg) => !seg.attachTo).map((seg) => seg.text).join(' ').trim();
}

/** «Continue»: the other person replied in the conversation; the next step of the same answer. */
function nextStep(blockId) {
  const prev = state.session?.answers[blockId];
  if (!prev?.text) return;
  void findAnswer(blockId, prev.question || '', { followUp: true });
}

async function findAnswer(blockId, question = '', { followUp = false } = {}) {
  const session = state.session;
  if (!session) return;
  if (!state.config?.ai.configured) {
    openSettings();
    toast('Add the Anthropic API key to use «Find the answer».');
    return;
  }
  const controller = new AbortController();
  const stream = { controller, phase: 'thinking', query: null, notice: null };
  state.streams.set(blockId, stream);
  const prev = session.answers[blockId];
  session.answers[blockId] = {
    status: 'streaming',
    text: '',
    sources: [],
    queries: [],
    question,
    ...(followUp && prev?.text ? { steps: [...(prev.steps || []), { text: prev.text }] } : {}),
  };
  renderAnswer(blockId);
  revealAnswer(blockId);

  try {
    const res = await fetch(`/api/sessions/${session.id}/blocks/${blockId}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, followUp, liveText: followUp ? looseLiveText() : '' }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Error ${res.status}`);
    }
    await readEvents(res.body, (event, data) => {
      const answer = session.answers[blockId];
      if (!answer) return;
      if (event === 'status') {
        stream.phase = data.phase;
        if (data.query) stream.query = data.query;
      } else if (event === 'delta') {
        answer.text += data.text;
      } else if (event === 'notice') {
        stream.notice = data.message;
      } else if (event === 'error') {
        answer.status = 'error';
        answer.error = data.message;
        if (data.discard) answer.text = '';
      } else if (event === 'done') {
        session.answers[blockId] = data.answer;
      }
      scheduleAnswerRender(blockId);
    });
  } catch (err) {
    const answer = session.answers[blockId];
    if (answer) {
      if (controller.signal.aborted) answer.status = 'stopped';
      else {
        answer.status = 'error';
        // The connection failed (TypeError): the server is not running.
        answer.error = err instanceof TypeError ? SERVER_DOWN : err.message;
      }
    }
  } finally {
    if (state.streams.get(blockId) === stream) state.streams.delete(blockId);
    if (state.session === session) renderAnswer(blockId);
  }
}

async function readEvents(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      let event = 'message';
      const data = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length) onEvent(event, JSON.parse(data.join('\n')));
    }
  }
}

const pendingRenders = new Set();
function scheduleAnswerRender(blockId) {
  if (pendingRenders.has(blockId)) return;
  pendingRenders.add(blockId);
  requestAnimationFrame(() => {
    pendingRenders.delete(blockId);
    renderAnswer(blockId);
    if (state.autoScroll) scrollToBottom();
  });
}

function revealAnswer(blockId) {
  const refs = blockEls.get(blockId);
  if (!refs?.answerEl) return;
  requestAnimationFrame(() => {
    const box = refs.answerEl.getBoundingClientRect();
    const view = dom.transcript.getBoundingClientRect();
    if (box.top > view.bottom - 80 || box.top < view.top) refs.answerEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

const PHASES = {
  thinking: 'Thinking…',
  searching: 'Searching the web…',
  reading: 'Reading the results…',
  writing: 'Writing the answer…',
};

function renderAnswer(blockId) {
  const refs = blockEls.get(blockId);
  const answer = state.session?.answers[blockId];
  if (!refs) return;
  if (!answer) {
    refs.answerEl?.remove();
    refs.answerEl = null;
    refs.btn.disabled = false;
    return;
  }
  if (!refs.answerEl) {
    refs.answerStatus = el('span', { class: 'answer-status' });
    refs.answerActions = el('div', { class: 'answer-actions' });
    refs.answerSay = el('div', { class: 'answer-body answer-say' });
    refs.answerMoreBody = el('div', { class: 'answer-body' });
    refs.answerMore = el('details', { class: 'answer-more', open: storageGet('moreOpen') !== '0' },
      el('summary', {}, 'More context'), refs.answerMoreBody);
    refs.answerMore.addEventListener('toggle', () => storageSet('moreOpen', refs.answerMore.open ? '1' : '0'));
    refs.answerError = el('p', { class: 'answer-error', hidden: true });
    refs.answerSources = el('div', { class: 'answer-sources' });
    refs.answerNotice = el('div', { class: 'answer-notice' });
    refs.answerStepsBody = el('div', { class: 'answer-steps-body' });
    refs.answerSteps = el('details', { class: 'answer-steps' }, el('summary', {}, 'Previous steps'), refs.answerStepsBody);
    refs.answerTitle = el('span', { class: 'answer-title' }, 'Answer');
    refs.answerEl = el('section', { class: 'answer', 'aria-live': 'polite' },
      el('header', { class: 'answer-head' }, refs.answerTitle, refs.answerStatus, refs.answerActions),
      refs.answerSteps,
      refs.answerSay,
      refs.answerMore,
      refs.answerError,
      refs.answerNotice,
      refs.answerSources,
    );
    refs.li.append(refs.answerEl);
  }

  const stream = state.streams.get(blockId);
  const streaming = answer.status === 'streaming';
  const { say, more } = splitAnswer(answer.text || '');
  refs.btn.disabled = Boolean(stream);

  // status line
  refs.answerStatus.replaceChildren();
  if (streaming) {
    const label =
      stream?.phase === 'searching' && stream.query ? `Searching the web: «${stream.query}»` : PHASES[stream?.phase] || PHASES.thinking;
    refs.answerStatus.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }), label);
  } else if (answer.status === 'stopped') {
    refs.answerStatus.textContent = 'Stopped';
  } else if (answer.status === 'done') {
    const searches = answer.queries?.length ? ` · ${answer.queries.length} web search${answer.queries.length === 1 ? '' : 'es'}` : '';
    refs.answerStatus.textContent = `${fmtTime(answer.finishedAt || answer.createdAt)}${searches}`;
  }

  // actions
  refs.answerActions.replaceChildren();
  if (streaming && stream) {
    refs.answerActions.append(el('button', { type: 'button', onclick: () => stream.controller.abort() }, 'Stop'));
  } else if (!streaming) {
    if (say) {
      refs.answerActions.append(el('button', {
        type: 'button',
        title: 'Copy the answer',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(say);
            toast('Answer copied');
          } catch {
            toast('Copy failed');
          }
        },
      }, 'Copy'));
    }
    if (answer.status === 'done' && answer.text) {
      refs.answerActions.append(el('button', {
        type: 'button',
        class: 'next-step',
        title: 'You asked the suggested question and got a reply: continue with the next step, using the new part of the transcript',
        onclick: () => nextStep(blockId),
      }, 'Continue →'));
    }
    refs.answerActions.append(
      el('button', { type: 'button', onclick: () => findAnswer(blockId, state.session?.answers[blockId]?.question || '') }, 'Regenerate'),
      el('button', { type: 'button', title: 'Close and delete the answer', onclick: () => deleteAnswer(blockId) }, '✕'),
    );
  }

  // earlier steps of the same exchange («Continue»), collapsed
  const steps = answer.steps || [];
  refs.answerSteps.hidden = !steps.length;
  refs.answerTitle.textContent = steps.length ? `Answer · step ${steps.length + 1}` : 'Answer';
  if (steps.length) {
    refs.answerSteps.querySelector('summary').textContent = `Previous steps (${steps.length})`;
    refs.answerStepsBody.replaceChildren(
      ...steps.map((st, i) => {
        const node = el('div', { class: 'answer-step' }, el('div', { class: 'answer-step-title' }, `Step ${i + 1}`));
        const body = el('div', { class: 'answer-body' });
        body.innerHTML = renderMarkdown(splitAnswer(st.text).say || st.text);
        enhanceDiagrams(body);
        node.append(body);
        return node;
      }),
    );
  }

  // body: the suggested reply, then the extra context
  refs.answerSay.innerHTML = renderMarkdown(say);
  refs.answerSay.hidden = !say;
  refs.answerMoreBody.innerHTML = renderMarkdown(more);
  refs.answerMore.hidden = !more;
  enhanceDiagrams(refs.answerSay);
  enhanceDiagrams(refs.answerMoreBody);
  if (streaming && answer.text) {
    const target = more ? refs.answerMoreBody : refs.answerSay;
    const last = target.lastElementChild || target;
    (last.tagName === 'UL' || last.tagName === 'OL' ? last.lastElementChild || last : last).append(el('span', { class: 'cursor' }));
  }
  refs.answerError.hidden = answer.status !== 'error';
  refs.answerError.textContent = answer.error || 'Error.';
  refs.answerNotice.textContent = stream?.notice || '';
  refs.answerNotice.hidden = !stream?.notice;

  // sources
  const sources = answer.sources || [];
  refs.answerSources.replaceChildren();
  refs.answerSources.hidden = !sources.length;
  if (sources.length) {
    refs.answerSources.append(el('span', { class: 'src-label' }, 'Sources'));
    for (const src of sources) {
      if (src.type === 'web') {
        let host = src.url;
        try {
          host = new URL(src.url).hostname.replace(/^www\./, '');
        } catch {
          // keep url
        }
        refs.answerSources.append(
          el('a', { class: 'src', href: src.url, target: '_blank', rel: 'noopener noreferrer', title: src.title }, '🌐', el('span', {}, src.title ? `${src.title} — ${host}` : host)),
        );
      } else {
        const label = src.page ? `${src.title} · p. ${src.page}` : src.title;
        refs.answerSources.append(el('span', { class: 'src', title: src.quote ? `«${src.quote}»` : label }, '📄', el('span', {}, label)));
      }
    }
  }
}

async function deleteAnswer(blockId) {
  const session = state.session;
  delete session.answers[blockId];
  renderAnswer(blockId);
  try {
    await api('DELETE', `/api/sessions/${session.id}/blocks/${blockId}/answer`);
  } catch (err) {
    toast(err.message);
  }
}

const isTypingTarget = (node) =>
  Boolean(node?.closest?.('textarea, select, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]):not([type="color"])'));

// Keys 1–9 («Transcription only»): who is speaking.
// Ctrl/Cmd + Enter: answer the latest block said by someone else.
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeSpeakerMenu();
    closeListMenu();
  }
  if (!state.session || document.querySelector('dialog[open]')) return;
  if (isFree()) {
    if (!/^[1-9]$/.test(event.key) || event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return;
    const speaker = state.session.speakers[Number(event.key) - 1];
    if (speaker) {
      event.preventDefault();
      selectSpeechSpeaker(speaker.id);
    }
    return;
  }
  if (!(event.key === 'Enter' && (event.ctrlKey || event.metaKey))) return;
  if (event.target.closest?.('textarea, input')) return;
  event.preventDefault();
  const blocks = [...state.session.blocks].reverse();
  const target = blocks.find((b) => b.text.trim() && !speakerById(b.speakerId)?.isMe);
  // Cmd/Ctrl+Enter: finds the last question (and Cmd/Ctrl+Enter in its box sends it).
  if (target && !state.streams.has(target.id)) void startQuestion(target.id);
});

// ---------------------------------------------------------------------------
// Speakers
// ---------------------------------------------------------------------------
function openSpeakerMenu(blockId, anchor) {
  const s = state.session;
  const block = s.blocks.find((b) => b.id === blockId);
  if (!block) return;
  const current = speakerById(block.speakerId);
  const menu = dom.speakerMenu;
  const nameInput = el('input', { class: 'input', type: 'text', value: current?.name || '', maxlength: '60', 'aria-label': 'Speaker name' });
  const rename = async () => {
    const name = nameInput.value.trim();
    if (current && name && name !== current.name) await updateSpeaker(current.id, { name });
    closeSpeakerMenu();
  };
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') rename();
  });

  menu.replaceChildren(
    current ? el('div', { class: 'pop-label' }, 'Rename') : null,
    current ? el('div', { class: 'pop-rename' }, nameInput, el('button', { class: 'btn btn-small btn-primary', type: 'button', onclick: rename }, 'OK')) : null,
    el('div', { class: 'pop-label' }, 'This turn belongs to'),
    ...s.speakers.map((sp) =>
      el('button', {
        class: `pop-item${sp.id === block.speakerId ? ' current' : ''}`,
        type: 'button',
        role: 'menuitem',
        onclick: () => reassignBlock(blockId, sp.id),
      }, el('span', { class: 'dot', style: `background:${sp.color}` }), sp.name, sp.isMe ? ' (me)' : ''),
    ),
    el('button', {
      class: 'pop-item',
      type: 'button',
      role: 'menuitem',
      onclick: async () => {
        const data = await api('POST', `/api/sessions/${s.id}/speakers`, {});
        s.speakers = data.speakers;
        await reassignBlock(blockId, data.speaker.id);
      },
    }, '+ New speaker'),
  );
  menu.hidden = false;
  placePopover(menu, anchor);
  setTimeout(() => nameInput.select(), 0);
}

function closeSpeakerMenu() {
  dom.speakerMenu.hidden = true;
}

document.addEventListener('mousedown', (event) => {
  if (!dom.speakerMenu.hidden && !dom.speakerMenu.contains(event.target) && !event.target.closest('.speaker-pill')) closeSpeakerMenu();
  if (!dom.listMenu.hidden && !dom.listMenu.contains(event.target) && !event.target.closest('.more-btn')) closeListMenu();
});

async function reassignBlock(blockId, speakerId) {
  closeSpeakerMenu();
  const s = state.session;
  try {
    const { block } = await api('PATCH', `/api/sessions/${s.id}/blocks/${blockId}`, { speakerId });
    const i = s.blocks.findIndex((b) => b.id === blockId);
    if (i >= 0) s.blocks[i] = block;
    upsertBlock(block);
    updateSpeakerCounts();
  } catch (err) {
    toast(err.message);
  }
}

async function updateSpeaker(speakerId, patch) {
  const s = state.session;
  try {
    const data = await api('PATCH', `/api/sessions/${s.id}/speakers/${speakerId}`, patch);
    s.speakers = data.speakers;
    refreshAllBlocks();
    renderSpeakersPanel();
  } catch (err) {
    toast(err.message);
  }
}

function renderSpeakersPanel() {
  const s = state.session;
  const list = $('#speakerList');
  renderLiveControls();
  if (!s) {
    list.replaceChildren();
    return;
  }
  const counts = new Map();
  for (const b of s.blocks) counts.set(b.speakerId, (counts.get(b.speakerId) || 0) + 1);
  if (!s.speakers.length) {
    list.replaceChildren(el('li', { class: 'hint' }, 'Speakers appear here as soon as they start talking.'));
    return;
  }
  list.replaceChildren(
    ...s.speakers.map((sp) => {
      const name = el('input', { class: 'input', type: 'text', value: sp.name, maxlength: '60', 'aria-label': 'Name' });
      name.addEventListener('change', () => name.value.trim() && updateSpeaker(sp.id, { name: name.value.trim() }));
      const color = el('input', { type: 'color', value: sp.color, 'aria-label': 'Colour' });
      color.addEventListener('change', () => updateSpeaker(sp.id, { color: color.value }));
      const me = el('input', { type: 'checkbox', checked: sp.isMe });
      me.addEventListener('change', () => updateSpeaker(sp.id, { isMe: me.checked }));
      const others = s.speakers.filter((o) => o.id !== sp.id);
      const merge = el('select', { class: 'select', 'aria-label': 'Merge with' },
        el('option', { value: '' }, 'Merge with…'),
        ...others.map((o) => el('option', { value: o.id }, o.name)),
      );
      merge.addEventListener('change', async () => {
        if (!merge.value) return;
        const into = others.find((o) => o.id === merge.value);
        if (!confirm(`Merge «${sp.name}» into «${into.name}»? All turns will move to ${into.name}.`)) {
          merge.value = '';
          return;
        }
        try {
          const data = await api('POST', `/api/sessions/${s.id}/speakers/${sp.id}/merge`, { into: into.id });
          for (const b of s.blocks) if (b.speakerId === sp.id) b.speakerId = into.id;
          s.speakers = data.speakers;
          refreshAllBlocks();
          renderSpeakersPanel();
        } catch (err) {
          toast(err.message);
        }
      });
      return el('li', { class: 'speaker-row' },
        color,
        name,
        el('div', { class: 'speaker-sub' },
          el('label', {}, me, 'This is me'),
          el('span', { dataset: { countFor: sp.id } }, interventions(counts.get(sp.id) || 0)),
          others.length ? merge : null,
        ),
      );
    }),
  );
}

const interventions = (n) => `${n} turn${n === 1 ? '' : 's'}`;

/** Updates the counts in the speakers panel without rebuilding it (it may be in use). */
function updateSpeakerCounts() {
  const counts = new Map();
  for (const b of state.session?.blocks || []) counts.set(b.speakerId, (counts.get(b.speakerId) || 0) + 1);
  for (const node of document.querySelectorAll('#speakerList [data-count-for]')) {
    node.textContent = interventions(counts.get(node.dataset.countFor) || 0);
  }
}

$('#addSpeakerBtn').addEventListener('click', async () => {
  const s = state.session;
  if (!s) return;
  try {
    const data = await api('POST', `/api/sessions/${s.id}/speakers`, {});
    s.speakers = data.speakers;
    renderSpeakersPanel();
  } catch (err) {
    toast(err.message);
  }
});

// ---------------------------------------------------------------------------
// Context panel
// ---------------------------------------------------------------------------
function renderContext() {
  const c = state.session?.context;
  $('#ctxTopic').textContent = c?.topic || '—';
  $('#ctxMeta').textContent = c?.updatedAt ? `Updated at ${fmtTime(c.updatedAt)}` : '';
  const body = $('#ctxBody');
  body.replaceChildren();
  if (c?.error) body.append(el('p', { class: 'ctx-error' }, `Last update failed: ${c.error}`));
  if (!c?.summary) {
    body.append(el('p', { class: 'hint' }, 'During the conversation you will find the topic, a summary, the key points and the open questions here.'));
    return;
  }
  const section = (title, content) => el('section', { class: 'ctx-section' }, el('h3', {}, title), content);
  const list = (items) => el('ul', {}, ...items.map((i) => el('li', {}, i)));
  body.append(section('Summary', el('p', {}, c.summary)));
  if (c.key_points?.length) body.append(section('Key points', list(c.key_points)));
  if (c.open_questions?.length) body.append(section('Open questions', list(c.open_questions)));
  if (c.participants?.length) body.append(section('Participants', list(c.participants.map((p) => `${p.name}: ${p.role}`))));
}

$('#ctxRefresh').addEventListener('click', async (event) => {
  const s = state.session;
  if (!s) return;
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = 'Refreshing…';
  try {
    const { context } = await api('POST', `/api/sessions/${s.id}/context/refresh`);
    if (state.session === s) {
      s.context = context;
      renderContext();
    }
  } catch (err) {
    toast(err.message);
  } finally {
    button.disabled = false;
    button.textContent = 'Refresh';
  }
});

$('#autoContext').addEventListener('change', (event) => saveSettings({ autoContext: event.target.checked }));

// ---------------------------------------------------------------------------
// Documents panel
// ---------------------------------------------------------------------------
function renderDocuments(uploading = []) {
  const s = state.session;
  const list = $('#docList');
  const docs = s?.documents || [];
  list.replaceChildren(
    ...docs.map((d) => {
      const ext = d.kind === 'note' ? 'NOTE' : (d.name.split('.').pop() || 'DOC').slice(0, 4).toUpperCase();
      let what = `${d.chars.toLocaleString('en-GB')} characters`;
      if (d.kind === 'pdf-scan') what = `Scanned PDF · ${d.pages || '?'} p.`;
      else if (d.kind === 'image') what = `Image · ${d.width}×${d.height}`;
      else if (/\.pptx$/i.test(d.name) && d.pages) what = `${d.pages} slide · ${what}`;
      else if (/\.xlsx$/i.test(d.name) && d.sheets) what = `${d.sheets} sheet${d.sheets === 1 ? '' : 's'} · ${what}`;
      const meta = [what, d.kind === 'note' ? null : fmtSize(d.size)].filter(Boolean).join(' · ');
      return el('li', { class: 'doc-item' },
        el('span', { class: 'doc-icon' }, ext),
        el('div', { class: 'doc-main' },
          el('div', { class: 'doc-name', title: d.kind === 'image' ? 'Show the image' : 'Show the text read from the file', onclick: () => previewDocument(d) }, d.name),
          el('div', { class: 'doc-meta' }, meta),
        ),
        el('button', { class: 'icon-btn', type: 'button', title: 'Delete', 'aria-label': `Delete ${d.name}`, onclick: () => deleteDocument(d) }, '✕'),
      );
    }),
    ...uploading.map((name) =>
      el('li', { class: 'doc-item uploading' }, el('span', { class: 'doc-icon' }, '…'), el('div', { class: 'doc-main' }, el('div', { class: 'doc-name' }, name), el('div', { class: 'doc-meta' }, 'Uploading…'))),
    ),
  );
  const total = docs.reduce((n, d) => n + (d.chars || 0), 0);
  const limit = state.config?.docs?.fullCharLimit || 600_000;
  $('#docInfo').textContent = !docs.length
    ? ''
    : total > limit
      ? `Total ${total.toLocaleString('en-GB')} characters: for each question the AI receives the most relevant excerpts.`
      : `Total ${total.toLocaleString('en-GB')} characters: the AI reads them in full for every question.`;
}

// Claude reads images up to this size without scaling them down: larger photos
// and screenshots are reduced in the browser, so they upload fast and fit its limits.
const MAX_IMAGE_SIDE = 1568;
const MAX_IMAGE_UPLOAD = 3.5 * 1024 * 1024;

async function prepareUpload(file) {
  const isImage = /^image\/(png|jpeg|webp|gif|heic|heif)$/.test(file.type) || /\.(png|jpe?g|webp|gif|heic|heif)$/i.test(file.name);
  if (!isImage) return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file; // the browser cannot open it: the server explains what to do
  }
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  const convert = /heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(file.name);
  if (scale === 1 && file.size <= MAX_IMAGE_UPLOAD && !convert) {
    bitmap.close?.();
    return file;
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff'; // transparent areas become white, as on paper
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const toBlob = (type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  // Screenshots stay PNG (sharper text); photos and very large images become JPEG.
  let blob = file.type === 'image/png' ? await toBlob('image/png') : null;
  let name = file.name;
  if (!blob || blob.size > MAX_IMAGE_UPLOAD) {
    blob = await toBlob('image/jpeg', 0.88);
    name = `${name.replace(/\.[^.]+$/, '')}.jpg`;
  }
  return blob ? new File([blob], name, { type: blob.type }) : file;
}

async function uploadFiles(files) {
  const s = state.session;
  if (!s || !files.length) return;
  renderDocuments([...files].map((f) => f.name));
  const form = new FormData();
  for (const file of files) form.append('files', await prepareUpload(file));
  try {
    const data = await api('POST', `/api/sessions/${s.id}/documents`, form);
    s.documents = data.documents;
    for (const e of data.errors || []) showError(`${e.name}: ${e.error}`);
    if (data.added?.length) toast(data.added.length === 1 ? 'Document added' : `${data.added.length} documents added`);
  } catch (err) {
    showError(err.message);
  }
  if (state.session === s) renderDocuments();
}

async function deleteDocument(doc) {
  const s = state.session;
  if (!confirm(`Delete «${doc.name}»?`)) return;
  try {
    const data = await api('DELETE', `/api/sessions/${s.id}/documents/${doc.id}`);
    s.documents = data.documents;
    renderDocuments();
  } catch (err) {
    toast(err.message);
  }
}

async function previewDocument(doc) {
  const image = $('#docDialogImage');
  const text = $('#docDialogText');
  $('#docDialogTitle').textContent = doc.name;
  try {
    if (doc.kind === 'image') {
      // Claude sees the image itself, as shown here.
      image.src = `/api/sessions/${state.session.id}/documents/${doc.id}/file`;
      image.alt = doc.name;
    } else {
      const data = await api('GET', `/api/sessions/${state.session.id}/documents/${doc.id}`);
      text.textContent =
        doc.kind === 'pdf-scan'
          ? 'PDF without selectable text (scan): it is sent to the AI as page images.'
          : `${data.text}${data.truncated ? '\n\n[…]' : ''}`;
    }
    image.hidden = doc.kind !== 'image';
    text.hidden = doc.kind === 'image';
    $('#docDialog').showModal();
  } catch (err) {
    toast(err.message);
  }
}

const dropzone = $('#dropzone');
$('#fileInput').addEventListener('change', (event) => {
  uploadFiles([...event.target.files]);
  event.target.value = '';
});
dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropzone.classList.add('drag');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropzone.classList.remove('drag');
  uploadFiles([...event.dataTransfer.files]);
});

$('#addNoteBtn').addEventListener('click', async () => {
  const s = state.session;
  const text = $('#noteText').value.trim();
  if (!s || !text) {
    toast('Write or paste some text.');
    return;
  }
  try {
    const data = await api('POST', `/api/sessions/${s.id}/documents`, { title: $('#noteTitle').value, text });
    s.documents = data.documents;
    $('#noteText').value = '';
    $('#noteTitle').value = '';
    $('#pasteBox').open = false;
    renderDocuments();
    toast('Text added');
  } catch (err) {
    toast(err.message);
  }
});

// ---------------------------------------------------------------------------
// Options panel
// ---------------------------------------------------------------------------
async function saveSettings(patch) {
  const s = state.session;
  if (!s) return;
  Object.assign(s.settings, patch);
  try {
    await api('PATCH', `/api/sessions/${s.id}`, { settings: patch });
  } catch (err) {
    toast(err.message);
  }
}

function renderOptions() {
  const s = state.session;
  if (!s) return;
  const locked = isRecordingAnywhere();
  for (const button of document.querySelectorAll('#optSessionMode button')) {
    const active = button.dataset.sessionMode === s.mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.disabled = locked && !active;
  }
  $('#optSessionModeHint').textContent = locked
    ? 'Stop recording to change the mode.'
    : isFree()
      ? 'Free: the browser’s speech recognition transcribes (Chrome or Edge), no API keys. You mark who is speaking; «Find the answer», context and documents are turned off.'
      : 'Speakers recognised by voice, «Find the answer», live context and web search, with your API keys (pay as you go).';
  languageChips($('#optLanguages'), 'optLang', s.languages, locked);
  $('#optLanguagesHint').textContent = locked
    ? 'Stop recording to change the languages.'
    : isFree()
      ? 'The browser recognises one language at a time: pick the active one with the «Language» buttons above the transcript, even while recording.'
      : 'Transcription recognises only these languages. They apply from the next recording.';
  renderFolderSelects();
  const select = $('#optAnswerLanguage');
  select.replaceChildren(
    el('option', { value: 'auto' }, 'Same as the conversation'),
    ...Object.entries(LANG_LABELS).map(([code, label]) => el('option', { value: code }, label)),
  );
  select.value = s.settings.answerLanguage || 'auto';
  for (const button of document.querySelectorAll('#optMode button')) {
    button.classList.toggle('active', button.dataset.mode === s.settings.answerMode);
  }
  $('#optWebSearch').checked = s.settings.webSearch !== false;
  $('#optAutoRecap').checked = s.settings.autoRecap !== false;
  $('#optVoiceId').checked = s.settings.voiceId !== false;
  $('#exportTxtBtn').href = `/api/sessions/${s.id}/export.txt`;
  $('#autoContext').checked = s.settings.autoContext !== false;
  if (document.activeElement !== $('#optInstructions')) $('#optInstructions').value = s.settings.instructions || '';
  if (document.activeElement !== $('#optKeyterms')) $('#optKeyterms').value = (s.settings.keyterms || []).join(', ');
  $('#exportBtn').href = `/api/sessions/${s.id}/export.md`;
}

$('#optLanguages').addEventListener('change', async () => {
  const s = state.session;
  const languages = [...document.querySelectorAll('#optLanguages input:checked')].map((i) => i.value);
  if (!languages.length) {
    toast('At least one language is needed.');
    renderOptions();
    return;
  }
  try {
    const updated = await api('PATCH', `/api/sessions/${s.id}`, { languages });
    s.languages = updated.languages;
    renderSessionHeader();
    renderLiveControls();
    updateListEntry(s);
  } catch (err) {
    toast(err.message);
    renderOptions();
  }
});
$('#optAnswerLanguage').addEventListener('change', (e) => saveSettings({ answerLanguage: e.target.value }));
for (const button of document.querySelectorAll('#optMode button')) {
  button.addEventListener('click', () => {
    saveSettings({ answerMode: button.dataset.mode });
    renderOptions();
  });
}
$('#optWebSearch').addEventListener('change', (e) => saveSettings({ webSearch: e.target.checked }));
$('#translateSelect').addEventListener('change', async (e) => {
  const s = state.session;
  if (!s) return;
  const translateTo = e.target.value || null;
  await saveSettings({ translateTo });
  subtitles.refresh();
  renderSessionHeader();
  renderTranslationLayout();
  for (const block of s.blocks) renderTranslation(block);
  renderBanners();
  if (translateTo && !state.config?.ai.configured) openSettings();
  else if (translateTo) toast(`Live translation into ${LANG_LABELS[translateTo]}: it applies to new turns and to the last ones already transcribed`);
});
$('#optVoiceId').addEventListener('change', (e) => {
  saveSettings({ voiceId: e.target.checked });
  if (state.rec.state !== 'idle') toast('Applies from the next recording.');
});
$('#optAutoRecap').addEventListener('change', (e) => {
  saveSettings({ autoRecap: e.target.checked });
  if (state.view === 'recap') renderRecap();
});
const saveInstructions = debounce((value) => saveSettings({ instructions: value }), 700);
$('#optInstructions').addEventListener('input', (e) => saveInstructions(e.target.value));
$('#optKeyterms').addEventListener('change', (e) =>
  saveSettings({ keyterms: e.target.value.split(/[,;\n]/).map((t) => t.trim()).filter(Boolean) }),
);
$('#deleteSessionBtn').addEventListener('click', () => {
  if (state.session) void deleteSession(state.session.id);
});

$('#optFolder').addEventListener('change', (event) => {
  if (state.session) void moveSession(state.session.id, event.target.value || null);
});

for (const button of document.querySelectorAll('#optSessionMode button')) {
  button.addEventListener('click', () => setSessionMode(button.dataset.sessionMode));
}

async function setSessionMode(mode) {
  const s = state.session;
  if (!s || s.mode === mode) return;
  if (isRecordingAnywhere()) {
    toast('Stop recording before changing the mode.');
    return;
  }
  try {
    const updated = await api('PATCH', `/api/sessions/${s.id}`, { mode });
    if (state.session !== s) return;
    s.mode = updated.mode;
    s.speakers = updated.speakers;
    s.currentSpeakerId = updated.currentSpeakerId;
    updateListEntry(s);
    refreshAllBlocks();
    applyMode();
    toast(isFree() ? 'Transcription only: free, no AI' : 'Full mode on');
  } catch (err) {
    toast(err.message);
  }
}

function updateListEntry(session) {
  const entry = state.sessions.find((x) => x.id === session.id);
  const shown = { title: session.title, languages: session.languages, mode: session.mode, folderId: session.folderId ?? null };
  if (entry && Object.entries(shown).every(([key, value]) => JSON.stringify(entry[key]) === JSON.stringify(value))) return;
  if (entry) Object.assign(entry, shown);
  renderSessionList();
}

dom.title.addEventListener('change', async () => {
  const s = state.session;
  const title = dom.title.value.trim();
  if (!s || !title) {
    dom.title.value = s?.title || '';
    return;
  }
  try {
    await api('PATCH', `/api/sessions/${s.id}`, { title });
    s.title = title;
    updateListEntry(s);
  } catch (err) {
    toast(err.message);
  }
});
dom.title.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') dom.title.blur();
});

// ---------------------------------------------------------------------------
// Transcript and summary views
// ---------------------------------------------------------------------------
function setView(view) {
  if (state.view === view) return;
  if (state.view === 'transcript') state.transcriptScroll = dom.transcript.scrollTop;
  state.view = view;
  renderView();
  if (view === 'transcript') {
    if (state.autoScroll) scrollToBottom(true);
    else dom.transcript.scrollTop = state.transcriptScroll;
  }
}

function renderView() {
  const s = state.session;
  const view = s ? state.view : 'transcript';
  dom.viewBar.hidden = !s;
  for (const tab of document.querySelectorAll('.view-tab')) {
    const active = tab.dataset.view === view;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  dom.transcript.hidden = view !== 'transcript';
  dom.recapView.hidden = view !== 'recap';
  if (view !== 'transcript') dom.jumpBtn.hidden = true;
  $('#recapDot').hidden = !(s?.recap || s?.recapNotes);
  if (s) $('#downloadTxtBtn').href = `/api/sessions/${s.id}/export.txt`;
  renderLiveControls();
  if (view === 'recap') renderRecap();
  renderAssistant();
}

for (const tab of document.querySelectorAll('.view-tab')) {
  tab.addEventListener('click', () => setView(tab.dataset.view));
}

/** Can Claude Haiku 5.5 write the summary of this session? */
const canWriteRecap = (s = state.session) => Boolean(s) && !isFree(s) && Boolean(state.config?.ai.configured);

function recapDraftDirty() {
  const draft = state.recapDraft.trim();
  return Boolean(draft) && draft !== (state.session?.recap?.text || '').trim();
}

/** Before leaving the session: notes are saved, an unsaved summary needs a confirmation. */
async function leaveSessionEdits() {
  if (notes.pending) await saveNotes();
  if (recapDraftDirty() && !confirm('The summary you are writing is not saved. Leave without saving it?')) return false;
  state.recapEditing = false;
  state.recapDraft = '';
  return true;
}

function renderRecap() {
  const s = state.session;
  if (!s) return;
  const recap = s.recap;
  const canWrite = canWriteRecap(s);
  const hasTranscript = s.blocks.some((b) => b.text?.trim());
  // Without the AI the box to paste the summary is open from the start.
  const editing = state.recapEditing || (!recap && !s.recapWriting && !canWrite);
  const active = document.activeElement;
  const typing = editing && active?.id === 'recapText';
  const caret = typing ? [active.selectionStart, active.selectionEnd] : null;

  const button = (label, onclick, cls = 'btn btn-small') => el('button', { class: cls, type: 'button', onclick }, label);
  const actions = [];
  if (recap && !editing) {
    actions.push(button('Copy', () => copyText(recap.text, 'Summary copied')), button('Edit', editRecap));
    if (canWrite && hasTranscript && !s.recapWriting) actions.push(button('Rewrite with Haiku', generateRecap));
    actions.push(button('Delete', deleteRecap, 'btn btn-small btn-danger'));
  }
  let meta = '';
  if (recap) {
    meta = recap.source === 'auto'
      ? `Written by Claude Haiku 5.5 · ${fmtDateLong(recap.updatedAt)}`
      : `Written or edited by you · ${fmtDateLong(recap.updatedAt)}`;
  }
  const nodes = [
    el('div', { class: 'recap-head' },
      el('h2', {}, 'Summary'),
      meta ? el('span', { class: 'recap-meta' }, meta) : null,
      actions.length ? el('div', { class: 'recap-actions' }, ...actions) : null,
    ),
  ];
  if (s.recapWriting) {
    nodes.push(el('p', { class: 'recap-status' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Claude Haiku 5.5 is writing the summary…'));
  } else if (s.recapError) {
    nodes.push(el('div', { class: 'banner error' },
      el('span', { class: 'grow' }, `The summary was not written: ${s.recapError.message}`),
      canWrite && hasTranscript ? button('Retry', generateRecap) : null,
    ));
  }

  if (editing) {
    const area = el('textarea', { class: 'input recap-input', id: 'recapText', rows: '14', placeholder: 'Paste or write the summary of the conversation here…' });
    area.value = state.recapDraft;
    area.addEventListener('input', () => {
      state.recapDraft = area.value;
    });
    let hint = null;
    if (!recap) {
      hint = canWrite
        ? 'Write or paste your summary: Claude Haiku 5.5 will not replace it.'
        : 'Paste here a summary you prepared elsewhere, for example from the plain-text transcript («Download text»). It stays saved in this session.';
    } else if (recap.source === 'auto') {
      hint = 'Once you have edited it, Claude Haiku 5.5 no longer rewrites it when recording stops.';
    }
    nodes.push(
      hint ? el('p', { class: 'hint' }, hint) : null,
      area,
      el('div', { class: 'recap-actions start' },
        button('Save summary', saveRecap, 'btn btn-small btn-primary'),
        state.recapEditing ? button('Cancel', cancelRecapEdit, 'btn btn-small btn-ghost') : null,
      ),
    );
  } else if (recap) {
    const body = el('div', { class: 'answer-body recap-body' });
    body.innerHTML = renderMarkdown(recap.text, { placeholders: false });
    enhanceDiagrams(body);
    nodes.push(body);
  } else if (!s.recapWriting) {
    nodes.push(
      el('p', { class: 'hint' },
        s.settings.autoRecap === false
          ? 'The automatic summary is off (turn it back on in Options). You can have Claude Haiku 5.5 write one now or paste your own.'
          : 'When you stop recording, Claude Haiku 5.5 writes the meeting summary here: it costs less than a cent per hour of conversation. You can also paste your own.',
      ),
      el('div', { class: 'recap-actions start' },
        hasTranscript ? button('Write the summary now', generateRecap, 'btn btn-small btn-primary') : null,
        button('Paste a summary', editRecap),
      ),
    );
  }
  dom.recapSummary.replaceChildren(...nodes.filter(Boolean));
  if (typing) {
    const area = $('#recapText');
    area.focus();
    area.setSelectionRange(...caret);
  }
  // Notes: refreshed only when nobody is typing in them.
  if (active !== dom.notesText && !notes.pending) dom.notesText.value = s.recapNotes?.text || '';
}

function editRecap() {
  state.recapEditing = true;
  state.recapDraft = state.session?.recap?.text || '';
  renderRecap();
  $('#recapText')?.focus();
}

function cancelRecapEdit() {
  state.recapEditing = false;
  state.recapDraft = '';
  renderRecap();
}

async function saveRecap() {
  const s = state.session;
  const text = state.recapDraft.trim();
  if (!s) return;
  if (!text) {
    toast('The summary is empty: to remove it use «Delete».');
    return;
  }
  try {
    const data = await api('PUT', `/api/sessions/${s.id}/recap`, { text });
    s.recap = data.recap;
    s.recapError = null;
    state.recapEditing = false;
    state.recapDraft = '';
    renderView();
    toast('Summary saved');
  } catch (err) {
    toast(err.message);
  }
}

async function deleteRecap() {
  const s = state.session;
  if (!s || !confirm('Delete the summary? Personal notes are kept.')) return;
  try {
    const data = await api('PUT', `/api/sessions/${s.id}/recap`, { text: '' });
    s.recap = data.recap;
    renderView();
  } catch (err) {
    toast(err.message);
  }
}

async function generateRecap() {
  const s = state.session;
  if (!s) return;
  if (s.recap?.source === 'manual' && !confirm('Replace the summary you wrote with a new one by Claude Haiku 5.5?')) return;
  state.recapEditing = false;
  state.recapDraft = '';
  s.recapWriting = true;
  s.recapError = null;
  renderRecap();
  try {
    const data = await api('POST', `/api/sessions/${s.id}/recap/generate`);
    s.recap = data.recap;
  } catch (err) {
    s.recapError = { message: err.message };
  } finally {
    s.recapWriting = false;
    if (state.session === s) renderView();
  }
}

// Personal notes save themselves while you type.
const notes = { pending: false, timer: null, sessionId: null };

async function saveNotes() {
  clearTimeout(notes.timer);
  const sessionId = notes.sessionId;
  if (!notes.pending || !sessionId) return;
  notes.pending = false;
  const text = dom.notesText.value;
  dom.notesStatus.textContent = 'Saving…';
  try {
    const data = await api('PUT', `/api/sessions/${sessionId}/recap`, { notes: text });
    if (state.session?.id === sessionId) state.session.recapNotes = data.notes;
    if (!notes.pending) dom.notesStatus.textContent = 'Saved';
    $('#recapDot').hidden = !(state.session?.recap || state.session?.recapNotes);
  } catch (err) {
    dom.notesStatus.textContent = 'Not saved';
    toast(`Notes not saved: ${err.message}`);
  }
}

dom.notesText.addEventListener('input', () => {
  notes.pending = true;
  notes.sessionId = state.session?.id || null;
  dom.notesStatus.textContent = 'Editing…';
  clearTimeout(notes.timer);
  notes.timer = setTimeout(() => void saveNotes(), 800);
});
dom.notesText.addEventListener('blur', () => {
  if (notes.pending) void saveNotes();
});

// ---------------------------------------------------------------------------
// Side panel tabs and drawers
// ---------------------------------------------------------------------------
/** The open tab; «Transcription only» has no context or documents. */
function activeTab() {
  return isFree() && (state.tab === 'context' || state.tab === 'documents') ? 'speakers' : state.tab;
}

function renderPanel() {
  const current = activeTab();
  for (const tab of document.querySelectorAll('.tab')) {
    const active = tab.dataset.tab === current;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  for (const body of document.querySelectorAll('.tab-body')) body.hidden = body.dataset.body !== current;
  const hasSession = Boolean(state.session);
  dom.panel.style.visibility = hasSession ? '' : 'hidden';
  if (!hasSession) return;
  renderContext();
  renderSpeakersPanel();
  renderDocuments();
  renderOptions();
}

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    state.tab = tab.dataset.tab;
    storageSet('tab', state.tab);
    renderPanel();
  });
}

function closeDrawers() {
  dom.sidebar.classList.remove('open');
  dom.panel.classList.remove('open');
  dom.scrim.hidden = true;
}
// Side menus: on wide screens they can be closed, reopened and resized (the
// choice is remembered); on narrow ones they are drawers over the transcript.
const SIDES = {
  sidebar: { min: 200, max: 480, normal: 260, wideFrom: 821, cssVar: '--sidebar-w', closed: 'sidebar-closed' },
  panel: { min: 280, max: 680, normal: 360, wideFrom: 1181, cssVar: '--panel-w', closed: 'panel-closed' },
};
const MIN_MAIN = 420; // the transcript keeps at least this much room
const layout = readJson(storageGet('layout'), {});
const appEl = $('#app');
const isWide = (side) => window.innerWidth >= SIDES[side].wideFrom;

function applyLayout() {
  for (const [side, cfg] of Object.entries(SIDES)) {
    appEl.classList.toggle(cfg.closed, Boolean(layout[`${side}Closed`]));
    if (layout[`${side}W`]) appEl.style.setProperty(cfg.cssVar, `${layout[`${side}W`]}px`);
    else appEl.style.removeProperty(cfg.cssVar);
  }
}

function saveLayout() {
  storageSet('layout', JSON.stringify(layout));
  applyLayout();
}

function setSideOpen(side, open) {
  layout[`${side}Closed`] = !open;
  saveLayout();
}

/** Width of a side menu, kept between its limits and leaving room for the transcript. */
function setSideWidth(side, width) {
  const cfg = SIDES[side];
  const other = side === 'sidebar' ? 'panel' : 'sidebar';
  const otherEl = other === 'sidebar' ? dom.sidebar : dom.panel;
  const otherWidth = isWide(other) && !layout[`${other}Closed`] ? otherEl.getBoundingClientRect().width : 0;
  const room = window.innerWidth - otherWidth - MIN_MAIN;
  layout[`${side}W`] = Math.round(Math.max(cfg.min, Math.min(cfg.max, room, width)));
  saveLayout();
}

$('#sidebarToggle').addEventListener('click', () => {
  if (isWide('sidebar')) {
    setSideOpen('sidebar', true);
    return;
  }
  dom.sidebar.classList.add('open');
  dom.scrim.hidden = false;
});
$('#panelToggle').addEventListener('click', () => {
  if (isWide('panel')) {
    setSideOpen('panel', true);
    return;
  }
  dom.panel.classList.add('open');
  dom.scrim.hidden = false;
});
$('#sidebarCollapse').addEventListener('click', () => setSideOpen('sidebar', false));
$('#panelCollapse').addEventListener('click', () => setSideOpen('panel', false));
dom.scrim.addEventListener('click', closeDrawers);

for (const [side, handle] of [['sidebar', $('#sidebarResizer')], ['panel', $('#panelResizer')]]) {
  const widthAt = (x) => (side === 'sidebar' ? x - appEl.getBoundingClientRect().left : window.innerWidth - x);
  handle.addEventListener('pointerdown', (event) => {
    if (!isWide(side)) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('resizing');
    const move = (e) => setSideWidth(side, widthAt(e.clientX));
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      document.body.classList.remove('resizing');
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('dblclick', () => {
    delete layout[`${side}W`];
    saveLayout();
  });
  handle.addEventListener('keydown', (event) => {
    const grow = side === 'sidebar' ? 'ArrowRight' : 'ArrowLeft';
    const shrink = side === 'sidebar' ? 'ArrowLeft' : 'ArrowRight';
    if (event.key !== grow && event.key !== shrink) return;
    event.preventDefault();
    const current = (side === 'sidebar' ? dom.sidebar : dom.panel).getBoundingClientRect().width;
    setSideWidth(side, current + (event.key === grow ? 24 : -24));
  });
}
applyLayout();

// ---------------------------------------------------------------------------
// «Transcription only»: language and speaker chosen by hand
// ---------------------------------------------------------------------------
// The phrase being recognized: switching speaker just after it started gives it
// to the new speaker (the switch was a reaction to their voice).
// utter: {id, startedAt, speakerId, text}; chosenAt: when a speaker was picked by hand;
// voice: state of the voice recognition ('', loading, downloading, ready, off) and its message
const speech = { utter: null, chosenHereUntil: 0, chosenAt: 0, voice: '', voiceMessage: '' };

const VOICE_LABELS = {
  loading: 'Voices: starting…',
  downloading: 'Voices: downloading the model (40 MB, first time only)…',
  ready: 'Voices recognised automatically',
};

function renderVoiceChip() {
  const chip = $('#voiceChip');
  const on = Boolean(speech.voice) && state.rec.state !== 'idle';
  chip.hidden = !on;
  if (!on) return;
  chip.classList.toggle('off', speech.voice === 'off');
  chip.textContent = speech.voice === 'off' ? 'Voices: recognition not available' : VOICE_LABELS[speech.voice];
  chip.title =
    speech.voice === 'off'
      ? speech.voiceMessage
      : 'Each phrase goes to the most similar voice; a new voice creates a new speaker. If it gets it wrong, pick who is speaking with keys 1-9 or move the phrase: it learns from corrections.';
}
const SWITCH_GRACE_MS = 2500;

function renderLiveControls() {
  const s = state.session;
  const bar = $('#liveControls');
  bar.hidden = !s || !isFree() || state.view !== 'transcript';
  if (bar.hidden) return;
  if (!s.languages.includes(state.speechLang)) state.speechLang = s.languages[0];
  const langGroup = $('#langGroup');
  langGroup.hidden = s.languages.length < 2;
  langGroup.replaceChildren(
    el('span', { class: 'group-label' }, 'Language'),
    ...s.languages.map((code) =>
      el('button', {
        class: `lang-chip${code === state.speechLang ? ' active' : ''}`,
        type: 'button',
        'aria-pressed': String(code === state.speechLang),
        onclick: () => setSpeechLang(code),
      }, LANG_LABELS[code] || code),
    ),
  );
  const speakers = s.speakers;
  if (!speakers.some((sp) => sp.id === state.speechSpeakerId)) {
    const saved = speakers.find((sp) => sp.id === s.currentSpeakerId);
    state.speechSpeakerId = (saved || speakers.find((sp) => !sp.isMe) || speakers[0])?.id || null;
  }
  $('#speakerGroup').replaceChildren(
    el('span', { class: 'group-label' }, 'Speaking'),
    ...speakers.map((sp, i) =>
      el('button', {
        class: `spk-chip${sp.id === state.speechSpeakerId ? ' active' : ''}`,
        type: 'button',
        style: `--spk:${sp.color}`,
        'aria-pressed': String(sp.id === state.speechSpeakerId),
        title: i < 9 ? `Key ${i + 1}` : null,
        onclick: () => selectSpeechSpeaker(sp.id),
      },
        el('span', { class: 'dot', 'aria-hidden': 'true' }),
        sp.name,
        i < 9 ? el('kbd', { 'aria-hidden': 'true' }, String(i + 1)) : null,
      ),
    ),
    el('button', { class: 'spk-chip add', type: 'button', title: 'Add speaker', 'aria-label': 'Add speaker', onclick: addSpeechSpeaker }, '+'),
  );
}

function setSpeechLang(code) {
  const s = state.session;
  if (!s || state.speechLang === code) return;
  state.speechLang = code;
  storageSet(`speechLang:${s.id}`, code);
  if (state.capture instanceof BrowserTranscriber) state.capture.setLang(code);
  renderLiveControls();
}

const saveCurrentSpeaker = debounce((sessionId, speakerId) => {
  api('PATCH', `/api/sessions/${sessionId}`, { currentSpeakerId: speakerId }).catch(() => {});
}, 600);

function selectSpeechSpeaker(id) {
  const s = state.session;
  if (!s || state.speechSpeakerId === id) return;
  state.speechSpeakerId = id;
  speech.chosenHereUntil = Date.now() + 3000; // until the change has reached the server
  speech.chosenAt = Date.now(); // the next phrase is this speaker's: the voice recognition learns it
  const u = speech.utter;
  if (u && Date.now() - u.startedAt < SWITCH_GRACE_MS) {
    u.speakerId = id;
    if (u.text) sendWs({ type: 'speech', final: false, text: u.text, speakerId: id, startedAt: u.startedAt });
  }
  renderLiveControls();
  saveCurrentSpeaker(s.id, id);
}

async function addSpeechSpeaker() {
  const s = state.session;
  if (!s) return;
  try {
    const data = await api('POST', `/api/sessions/${s.id}/speakers`, {});
    s.speakers = data.speakers;
    renderSpeakersPanel();
    selectSpeechSpeaker(data.speaker.id);
  } catch (err) {
    toast(err.message);
  }
}

function sendWs(msg) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

/** Text from the browser's speech recognition, sent with who is speaking. */
function onBrowserSpeech({ id, final, text, startedAt }) {
  if (!speech.utter || speech.utter.id !== id) speech.utter = { id, startedAt, speakerId: state.speechSpeakerId, text: '' };
  const u = speech.utter;
  u.text = text;
  const chosenAt = speech.chosenAt && u.speakerId === state.speechSpeakerId ? speech.chosenAt : undefined;
  sendWs({ type: 'speech', final, text, speakerId: u.speakerId, startedAt, chosenAt });
  if (final) {
    speech.utter = null;
    speech.chosenAt = 0;
  }
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------
let timerInterval = null;

const SOURCE_HINTS = {
  room: 'In-person conversation: the computer’s microphone hears everyone in the room.',
  speakers: 'Call on speakers: the microphone also hears the voices from the call (no echo cancellation).',
  headphones: 'Call with headphones: when starting, share the call’s tab or screen with audio; your voice and the call are mixed.',
};

function renderRecControls() {
  renderVoiceChip();
  const r = state.rec;
  const s = state.session;
  const active = r.state !== 'idle';
  const mine = r.owner;
  const btn = dom.recordBtn;
  btn.classList.toggle('recording', active && mine);
  btn.classList.toggle('busy', r.state === 'connecting' || r.state === 'stopping');
  btn.disabled = !s || (active && !mine) || r.state === 'stopping';
  const labels = {
    idle: 'Start',
    connecting: 'Connecting…',
    live: 'Stop',
    paused: 'Stop',
    reconnecting: 'Stop',
    stopping: 'Stopping…',
  };
  dom.recordLabel.textContent = mine || !active ? labels[r.state] || 'Start' : 'Recording';
  if (!s?.id) btn.title = '';
  else if (isFree()) btn.title = speechSupported() ? 'Free transcription with the browser’s speech recognition' : 'Requires Chrome or Edge';
  else if (!state.config?.stt.configured) btn.title = 'Configure a transcription API key in Settings';
  else btn.title = '';
  dom.pauseBtn.hidden = !(mine && ['live', 'paused', 'reconnecting'].includes(r.state));
  dom.pauseBtn.textContent = r.state === 'paused' ? 'Resume' : 'Pause';
  dom.audioSource.disabled = active;
  dom.audioSource.title = SOURCE_HINTS[dom.audioSource.value] || '';

  clearInterval(timerInterval);
  if (active && mine) {
    const tick = () => {
      const label = r.state === 'paused' ? 'Paused' : r.state === 'reconnecting' ? 'Reconnecting…' : fmtDuration(Date.now() - r.startedAt);
      dom.recTime.textContent = label;
    };
    tick();
    timerInterval = setInterval(tick, 500);
  } else {
    dom.recTime.textContent = '';
  }
}

/** Waits (briefly) for the session's socket when Start is pressed while it is still connecting. */
function socketReady(ws, timeoutMs = 5000) {
  if (!ws || ws.readyState !== WebSocket.CONNECTING) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.addEventListener('open', done, { once: true });
    ws.addEventListener('close', done, { once: true });
  });
}

async function startRecording() {
  const s = state.session;
  await socketReady(state.ws);
  if (!s || state.session !== s || !state.ws || state.ws.readyState !== WebSocket.OPEN) {
    toast('Connecting to the server, try again in a moment.');
    return;
  }
  setView('transcript');
  if (isFree(s)) {
    await startBrowserRecording();
    return;
  }
  if (!state.config?.stt.configured) {
    openSettings();
    toast('Add a Soniox or Deepgram API key to transcribe, or use «Transcription only».');
    return;
  }
  const withTabAudio = dom.audioSource.value === 'headphones';
  state.rec = { state: 'connecting', owner: true, startedAt: Date.now(), sentStart: false };
  renderRecControls();
  const capture = new AudioCapture({
    onData: (pcm) => {
      if (state.ws?.readyState === WebSocket.OPEN && state.rec.state !== 'paused') state.ws.send(pcm);
    },
    onLevel: (level) => {
      dom.meterFill.style.width = `${Math.round(level * 100)}%`;
    },
    onTabAudioEnded: () => showError('Sharing of the call audio has ended: only the microphone is heard now.'),
  });
  try {
    await capture.start({ withTabAudio, generated: Boolean(state.config?.demo) });
  } catch (err) {
    if (state.rec.state === 'connecting') state.rec = { state: 'idle', owner: false, startedAt: 0 };
    renderRecControls();
    showError(err.message);
    return;
  }
  if (!startStillWanted(s)) {
    capture.stop();
    return;
  }
  state.capture = capture;
  state.rec.sentStart = true;
  state.ws.send(JSON.stringify({ type: 'start', sampleRate: TARGET_RATE, mode: s.mode }));
}

/** After the browser's permission prompts: is this start still wanted (not stopped, same session)? */
function startStillWanted(session) {
  if (state.session === session && state.rec.state === 'connecting' && state.rec.owner && state.ws?.readyState === WebSocket.OPEN) {
    return true;
  }
  if (state.rec.state === 'connecting' && state.rec.owner) {
    state.rec = { state: 'idle', owner: false, startedAt: 0 };
    renderRecControls();
  }
  return false;
}

/** «Transcription only»: the browser recognizes the speech, the server only assembles the transcript. */
async function startBrowserRecording() {
  const s = state.session;
  state.rec = { state: 'connecting', owner: true, startedAt: Date.now(), sentStart: false };
  renderRecControls();
  speech.utter = null;
  speech.chosenAt = 0;
  const voices = s.settings.voiceId !== false;
  speech.voice = '';
  const transcriber = new BrowserTranscriber({
    onText: onBrowserSpeech,
    // The audio goes to this computer's server only, to recognize who speaks.
    onPcm: voices
      ? (pcm) => {
          if (state.ws?.readyState === WebSocket.OPEN && state.rec.sentStart) state.ws.send(pcm);
        }
      : undefined,
    onLevel: (level) => {
      dom.meterFill.style.width = `${Math.round(level * 100)}%`;
    },
    onError: (message, fatal) => {
      showError(message);
      if (fatal && state.capture === transcriber) void stopRecording();
    },
    onCallAudioEnded: () => showError('Sharing of the call audio has ended: only the microphone is heard now.'),
  });
  let started;
  try {
    // Checked again right before listening: the user may have stopped during the permission prompt.
    started = await transcriber.start({ lang: state.speechLang, source: dom.audioSource.value, stillWanted: () => startStillWanted(s) });
  } catch (err) {
    transcriber.stop();
    if (state.rec.state === 'connecting') state.rec = { state: 'idle', owner: false, startedAt: 0 };
    renderRecControls();
    showError(err.message);
    return;
  }
  if (!started) return;
  transcriber.setLang(state.speechLang); // in case it was changed during the permission prompt
  state.capture = transcriber;
  state.rec.sentStart = true;
  state.ws.send(JSON.stringify({ type: 'start', mode: s.mode, sampleRate: PCM_RATE, voices }));
}

async function stopRecording() {
  // Stop capturing first: the browser recognizer hands over the words still pending.
  stopCapture();
  if (state.rec.state === 'connecting' && state.rec.sentStart === false) {
    // Stopped while the browser was still asking for permissions: nothing started on the server.
    state.rec = { state: 'idle', owner: false, startedAt: 0 };
    renderRecControls();
    return;
  }
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify({ type: 'stop' }));
  state.rec.state = 'stopping';
  renderRecControls();
}

function stopCapture() {
  state.capture?.stop();
  state.capture = null;
  dom.meterFill.style.width = '0';
}

dom.recordBtn.addEventListener('click', () => {
  if (state.rec.state === 'idle') void startRecording();
  else if (state.rec.owner) void stopRecording();
});

dom.pauseBtn.addEventListener('click', () => {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const paused = state.rec.state === 'paused';
  if (state.capture instanceof BrowserTranscriber) {
    if (paused) state.capture.resume();
    else state.capture.pause(); // hands over the pending words before the server pauses
  }
  state.ws.send(JSON.stringify({ type: paused ? 'resume' : 'pause' }));
});

dom.audioSource.addEventListener('change', () => {
  storageSet('audioSource', dom.audioSource.value);
  renderRecControls();
});

window.addEventListener('beforeunload', (event) => {
  if (notes.pending && notes.sessionId) {
    // The page is closing: send the last notes without waiting for an answer.
    fetch(`/api/sessions/${notes.sessionId}/recap`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: dom.notesText.value }),
      keepalive: true,
    }).catch(() => {});
    notes.pending = false;
  }
  if (isRecordingHere() || recapDraftDirty()) {
    event.preventDefault();
    event.returnValue = '';
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function init() {
  dom.sort.value = SORTS[state.sort] ? state.sort : 'updated';
  state.sort = dom.sort.value;
  const source = storageGet('audioSource');
  if ([...dom.audioSource.options].some((o) => o.value === source)) dom.audioSource.value = source;
  try {
    await loadConfig();
    await loadSessions();
  } catch (err) {
    showError(err.message);
    return;
  }
  const fromHash = location.hash.slice(1);
  const initial = state.sessions.find((s) => s.id === fromHash) || sortSessions(state.sessions)[0];
  if (initial) await openSession(initial.id);
  else {
    renderSession();
    openNewSession();
  }
}

init();

// ---------------------------------------------------------------------------
// Assistant chat under the transcript (Claude Opus 5.5): questions about the
// conversation and the session's documents. Kept with the session.
// ---------------------------------------------------------------------------
const assistant = { streaming: false, phase: '', controller: null, maximized: false };

function markdownNode(text) {
  const node = el('div', { class: 'chat-text' });
  node.innerHTML = renderMarkdown(text, { placeholders: false });
  enhanceDiagrams(node);
  return node;
}
const CHAT_PHASES = { thinking: 'Thinking…', searching: 'Searching the web…', reading: 'Reading the results…', writing: '' };

function renderAssistant() {
  const s = state.session;
  const box = $('#assistant');
  box.hidden = !s || state.view !== 'transcript';
  if (box.hidden) return;
  const collapsed = storageGet('assistantCollapsed') === '1' && !assistant.maximized;
  box.classList.toggle('collapsed', collapsed);
  box.classList.toggle('maximized', assistant.maximized);
  $('#assistantMax').textContent = assistant.maximized ? '⤡ Shrink' : '⤢ Enlarge';
  const height = Number(storageGet('assistantHeight')) || 0;
  box.classList.toggle('sized', height > 0);
  $('#assistantLog').style.height = height > 0 ? `${height}px` : '';
  $('#assistantToggle').setAttribute('aria-expanded', String(!collapsed));
  const chat = s.chat || [];
  const lastReply = chat.findLast((m) => m.role === 'assistant');
  $('#assistantClear').hidden = !chat.length || assistant.streaming;
  $('#assistantSend').disabled = assistant.streaming;
  const log = $('#assistantLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.replaceChildren(
    ...chat.map((m) => {
      if (m.role === 'user') return el('div', { class: 'chat-msg user' }, m.text);
      const waiting = m.status === 'streaming' && !m.text;
      return el('div', { class: 'chat-msg assistant' },
        waiting ? el('div', { class: 'chat-state' }, CHAT_PHASES[assistant.phase] || 'Thinking…') : null,
        m.text ? markdownNode(m.text) : null,
        m.status === 'streaming' && m.text && assistant.phase === 'searching' ? el('div', { class: 'chat-state' }, CHAT_PHASES.searching) : null,
        m.error ? el('div', { class: 'chat-error' }, m.error) : null,
        m.status === 'stopped' ? el('div', { class: 'chat-state' }, 'Stopped.') : null,
        m.sources?.length ? el('div', { class: 'chat-sources' }, `Sources: ${m.sources.map((x) => x.title).join(' · ')}`) : null,
        // Under the last reply: the other person answered in the conversation, go on to the next step.
        m === lastReply && m.status === 'done' && !assistant.streaming
          ? el('button', {
              type: 'button',
              class: 'btn btn-small next-step',
              title: 'They replied in the conversation: the assistant reads the new part of the transcript and continues',
              onclick: () => askAssistant('', { followUp: true }),
            }, 'Continue: the reply is in the transcript →')
          : null,
      );
    }),
  );
  if (atBottom || assistant.streaming) log.scrollTop = log.scrollHeight;
}

async function askAssistant(question, { followUp = false } = {}) {
  const session = state.session;
  if (!session || assistant.streaming) return;
  if (!state.config?.ai.configured) {
    openSettings();
    toast('Add the Anthropic API key to use the assistant.');
    return;
  }
  session.chat ||= [];
  const reply = { role: 'assistant', text: '', status: 'streaming', sources: [] };
  session.chat.push({ role: 'user', text: followUp ? 'Continue: the reply is in the transcript.' : question, followUp }, reply);
  assistant.streaming = true;
  assistant.phase = 'thinking';
  assistant.controller = new AbortController();
  renderAssistant();
  // The words being said right now (not final yet) are part of the question's context.
  const liveText = looseLiveText();
  try {
    const res = await fetch(`/api/sessions/${session.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, followUp, liveText }),
      signal: assistant.controller.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Error ${res.status}`);
    }
    let pending = false;
    await readEvents(res.body, (event, data) => {
      if (event === 'status') assistant.phase = data.phase;
      else if (event === 'delta') reply.text += data.text;
      else if (event === 'notice') toast(data.message);
      else if (event === 'done') {
        const i = session.chat.indexOf(reply);
        if (i >= 0) session.chat[i] = data.message;
      }
      if (!pending) {
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          if (state.session === session) renderAssistant();
        });
      }
    });
  } catch (err) {
    reply.status = 'error';
    reply.error = err instanceof TypeError ? SERVER_DOWN : err.message;
  } finally {
    assistant.streaming = false;
    assistant.controller = null;
    if (state.session === session) renderAssistant();
  }
}

$('#assistantForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#assistantInput');
  const question = input.value.trim();
  if (!question || assistant.streaming) return;
  input.value = '';
  input.style.height = '';
  void askAssistant(question);
});
$('#assistantInput').addEventListener('keydown', (e) => {
  // Enter sends, Shift+Enter starts a new line.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('#assistantForm').requestSubmit();
  }
});
$('#assistantInput').addEventListener('input', (e) => {
  e.target.style.height = '';
  e.target.style.height = `${Math.min(140, e.target.scrollHeight)}px`;
});
// The assistant's size: drag its top edge (the height is remembered), or
// enlarge it to the window and back (Esc).
function setAssistantHeight(px) {
  const log = $('#assistantLog');
  const room = log.clientHeight + $('#transcript').clientHeight - 60; // keep a strip of transcript
  const height = Math.round(Math.max(80, Math.min(room, px)));
  storageSet('assistantHeight', String(height));
  renderAssistant();
}
{
  const handle = $('#assistantResize');
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const box = $('#assistant');
    const startY = e.clientY;
    const startHeight = $('#assistantLog').clientHeight;
    handle.setPointerCapture(e.pointerId);
    box.classList.add('resizing');
    const move = (ev) => setAssistantHeight(startHeight + (startY - ev.clientY));
    const stop = () => {
      box.classList.remove('resizing');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', stop);
      handle.removeEventListener('pointercancel', stop);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  });
  handle.addEventListener('dblclick', () => {
    storageSet('assistantHeight', '');
    renderAssistant();
  });
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    setAssistantHeight($('#assistantLog').clientHeight + (e.key === 'ArrowUp' ? 40 : -40));
  });
}
$('#assistantMax').addEventListener('click', () => {
  assistant.maximized = !assistant.maximized;
  renderAssistant();
  if (assistant.maximized) $('#assistantInput').focus();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && assistant.maximized && !document.querySelector('.diagram-overlay')) {
    assistant.maximized = false;
    renderAssistant();
  }
});
$('#assistantToggle').addEventListener('click', () => {
  storageSet('assistantCollapsed', storageGet('assistantCollapsed') === '1' ? '0' : '1');
  renderAssistant();
});
$('#assistantClear').addEventListener('click', async () => {
  const s = state.session;
  if (!s || assistant.streaming || !confirm('Clear the chat with the assistant for this session?')) return;
  try {
    await api('DELETE', `/api/sessions/${s.id}/chat`);
    s.chat = [];
    renderAssistant();
  } catch (err) {
    toast(err.message);
  }
});
