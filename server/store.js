// Session persistence: one folder per transcription chat under data/sessions/<id>/
//   session.json      transcript, speakers, answers, settings, context
//   docs/<docId>.txt  extracted text of uploaded documents / pasted notes
// plus data/folders.json, the folders the sessions are organized in (folders
// can contain other folders: each one has a parentId, null at the top level).
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SPEAKER_COLORS = [
  '#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed',
  '#0891b2', '#dc2626', '#65a30d', '#c026d3', '#ea580c',
];

const ID_RE = /^[a-z]+_[a-z0-9]+$/i;

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

export function isValidId(id) {
  return typeof id === 'string' && id.length < 64 && ID_RE.test(id);
}

/**
 * File name of the kept original of an image or scanned PDF in the session's
 * docs folder (older sessions: <id>.pdf), or null if the name is not a safe one.
 */
export function storedFile(doc) {
  const file = doc.file || `${doc.id}.pdf`;
  return /^[a-z]+_[a-z0-9]+\.(png|jpg|webp|gif|pdf)$/i.test(file) ? file : null;
}

export const DEFAULT_SETTINGS = {
  webSearch: true,
  answerLanguage: 'auto', // 'auto' = language of the question / conversation
  answerMode: 'fast', // fast | balanced | deep  -> effort low | medium | high
  autoContext: true, // keep the live briefing updated while recording
  autoRecap: true, // write the summary when a recording stops (complete mode)
  translateTo: null, // simultaneous translation into this language (null = off)
  voiceId: true, // «Transcription only»: recognize speakers by their voice, on this computer
  instructions: '',
  keyterms: [],
};

export const MODES = ['full', 'transcription']; // transcription = browser speech recognition only, no paid service

/** Total time spent recording, in milliseconds. */
export function recordedMs(session, now = Date.now()) {
  return session.recordings.reduce((ms, r) => ms + Math.max(0, (r.endedAt || now) - r.startedAt), 0);
}

function summaryOf(session) {
  return {
    id: session.id,
    title: session.title,
    languages: session.languages,
    mode: session.mode,
    folderId: session.folderId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    durationMs: recordedMs(session),
    blockCount: session.blocks.length,
    documentCount: session.documents.length,
  };
}

const fold = (text) =>
  String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '');

/** A short excerpt of `text` around the first occurrence of `query` (both folded). */
function snippet(text, query) {
  const i = fold(text).indexOf(query);
  if (i < 0) return null;
  const start = Math.max(0, i - 50);
  const end = Math.min(text.length, i + query.length + 70);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

export class SessionStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'sessions');
    this.foldersFile = path.join(dataDir, 'folders.json');
    this.sessions = new Map(); // id -> full session (loaded lazily)
    this.summaries = new Map(); // id -> summary for the sidebar
    this.folders = [];
    this.saveTimers = new Map();
    this.writes = new Map(); // file -> last pending write, so writes to one file never overlap
  }

  /** Writes a file atomically, after any earlier write of the same file. */
  writeFile(file, content) {
    const run = (this.writes.get(file) || Promise.resolve()).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, content);
      await fs.rename(tmp, file);
    });
    const settled = run.catch(() => {});
    this.writes.set(file, settled);
    settled.then(() => {
      if (this.writes.get(file) === settled) this.writes.delete(file);
    });
    return run;
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    try {
      const folders = JSON.parse(await fs.readFile(this.foldersFile, 'utf8'));
      this.folders = Array.isArray(folders)
        ? folders.filter((f) => isValidId(f?.id) && typeof f.name === 'string').map((f) => ({ ...f, parentId: f.parentId ?? null }))
        : [];
    } catch {
      this.folders = [];
    }
    // A missing parent or a loop (damaged file) puts the folder back at the top level.
    for (const folder of this.folders) {
      if (folder.parentId && (!this.folderExists(folder.parentId) || this.isInside(folder.parentId, folder.id))) folder.parentId = null;
    }
    const entries = await fs.readdir(this.dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidId(entry.name)) continue;
      try {
        const raw = await fs.readFile(path.join(this.dir, entry.name, 'session.json'), 'utf8');
        const session = normalize(JSON.parse(raw));
        this.summaries.set(session.id, summaryOf(session));
      } catch (err) {
        console.warn(`[store] skipping unreadable session ${entry.name}: ${err.message}`);
      }
    }
  }

  list() {
    return [...this.summaries.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async get(id) {
    if (!isValidId(id)) return null;
    if (this.sessions.has(id)) return this.sessions.get(id);
    try {
      const raw = await fs.readFile(this.sessionFile(id), 'utf8');
      const session = normalize(JSON.parse(raw));
      this.sessions.set(id, session);
      return session;
    } catch {
      return null;
    }
  }

  async create({ title, languages, settings, mode = 'full', folderId = null }) {
    const now = Date.now();
    const session = normalize({
      v: 1,
      id: newId('s'),
      title: title || defaultTitle(now),
      createdAt: now,
      updatedAt: now,
      languages,
      mode,
      folderId,
      settings: { ...DEFAULT_SETTINGS, ...(settings || {}) },
    });
    if (mode === 'transcription') {
      // No speaker recognition in this mode: the user picks who is speaking.
      const other = createSpeaker(session, 'Speaker 1');
      createSpeaker(session, 'Me').isMe = true;
      session.currentSpeakerId = other.id;
    }
    await fs.mkdir(this.docsDir(session.id), { recursive: true });
    this.sessions.set(session.id, session);
    await this.saveNow(session);
    return session;
  }

  /**
   * Marks the session as changed and schedules a (debounced) save.
   * `bump: false` saves without changing the last-modified time (e.g. moving it to a folder).
   */
  touch(session, { immediate = false, bump = true } = {}) {
    if (bump) session.updatedAt = Date.now();
    this.summaries.set(session.id, summaryOf(session));
    if (immediate) return this.saveNow(session);
    if (this.saveTimers.has(session.id)) return undefined;
    const timer = setTimeout(() => {
      this.saveTimers.delete(session.id);
      this.saveNow(session).catch((err) => console.error(`[store] save failed: ${err.message}`));
    }, 800);
    timer.unref?.();
    this.saveTimers.set(session.id, timer);
    return undefined;
  }

  async saveNow(session) {
    const pending = this.saveTimers.get(session.id);
    if (pending) {
      clearTimeout(pending);
      this.saveTimers.delete(session.id);
    }
    if (!this.sessions.has(session.id)) return; // deleted meanwhile
    this.summaries.set(session.id, summaryOf(session));
    await this.writeFile(this.sessionFile(session.id), JSON.stringify(session));
  }

  async delete(id) {
    if (!isValidId(id)) return false;
    const timer = this.saveTimers.get(id);
    if (timer) clearTimeout(timer);
    this.saveTimers.delete(id);
    this.sessions.delete(id);
    const existed = this.summaries.delete(id);
    await fs.rm(path.join(this.dir, id), { recursive: true, force: true });
    return existed;
  }

  /** Writes all pending changes (used on shutdown). */
  flushAll() {
    for (const id of this.saveTimers.keys()) {
      const session = this.sessions.get(id);
      clearTimeout(this.saveTimers.get(id));
      if (!session) continue;
      const file = this.sessionFile(id);
      fsSync.mkdirSync(path.dirname(file), { recursive: true });
      fsSync.writeFileSync(file, JSON.stringify(session));
    }
    this.saveTimers.clear();
  }

  // ---- folders ---------------------------------------------------------------
  listFolders() {
    return [...this.folders];
  }

  folderExists(id) {
    return this.folders.some((f) => f.id === id);
  }

  /** Whether folder `id` is `ancestorId` or somewhere inside it. */
  isInside(id, ancestorId) {
    const seen = new Set();
    let folder = this.folders.find((f) => f.id === id);
    while (folder && !seen.has(folder.id)) {
      if (folder.id === ancestorId) return true;
      seen.add(folder.id);
      folder = folder.parentId ? this.folders.find((f) => f.id === folder.parentId) : null;
    }
    return false;
  }

  /** Names from the top-level folder down to `id`. */
  folderPath(id) {
    const names = [];
    const seen = new Set();
    let folder = this.folders.find((f) => f.id === id);
    while (folder && !seen.has(folder.id)) {
      names.unshift(folder.name);
      seen.add(folder.id);
      folder = folder.parentId ? this.folders.find((f) => f.id === folder.parentId) : null;
    }
    return names;
  }

  async createFolder(name, parentId = null) {
    const folder = { id: newId('f'), name, parentId, createdAt: Date.now() };
    this.folders.push(folder);
    await this.saveFolders();
    return folder;
  }

  /** Renames and/or moves a folder (the caller checks that the new parent is valid). */
  async updateFolder(id, { name, parentId }) {
    const folder = this.folders.find((f) => f.id === id);
    if (!folder) return null;
    if (name !== undefined) folder.name = name;
    if (parentId !== undefined) folder.parentId = parentId;
    await this.saveFolders();
    return folder;
  }

  /**
   * Deletes a folder: its sessions and subfolders move up one level, into the
   * folder that contained it. Returns what was moved.
   */
  async deleteFolder(id) {
    const folder = this.folders.find((f) => f.id === id);
    if (!folder) return null;
    const parentId = folder.parentId && this.folderExists(folder.parentId) ? folder.parentId : null;
    const subfolders = [];
    for (const f of this.folders) {
      if (f.parentId === id) {
        f.parentId = parentId;
        subfolders.push(f.id);
      }
    }
    this.folders = this.folders.filter((f) => f.id !== id);
    await this.saveFolders();
    const moved = [];
    for (const summary of [...this.summaries.values()]) {
      if (summary.folderId !== id) continue;
      const session = await this.get(summary.id);
      if (!session) continue;
      session.folderId = parentId;
      await this.saveNow(session);
      moved.push(session.id);
    }
    return { moved, subfolders, parentId };
  }

  saveFolders() {
    return this.writeFile(this.foldersFile, JSON.stringify(this.folders, null, 2));
  }

  // ---- search ------------------------------------------------------------------
  /**
   * Sessions whose title, folder, transcript, answers, briefing or documents
   * contain `query` (case and accent insensitive), each with a short excerpt.
   */
  async search(query, limit = 100) {
    const q = fold(query).trim();
    if (!q) return [];
    const results = [];
    for (const summary of this.list()) {
      const session = await this.get(summary.id);
      if (!session) continue;
      let match = fold(session.title).includes(q) ? { where: 'title', text: session.title } : null;
      // The name of its folder or of any folder above it.
      const path = session.folderId ? this.folderPath(session.folderId) : [];
      if (!match && path.some((name) => fold(name).includes(q))) match = { where: 'folder', text: path.join(' › ') };
      for (const block of session.blocks) {
        if (match) break;
        const text = snippet(block.text, q);
        if (text) match = { where: 'transcript', text };
      }
      for (const answer of Object.values(session.answers)) {
        if (match) break;
        const text = snippet(answer?.text || '', q);
        if (text) match = { where: 'answer', text };
      }
      if (!match && session.recap?.text) {
        const text = snippet(session.recap.text, q);
        if (text) match = { where: 'recap', text };
      }
      if (!match && session.recapNotes?.text) {
        const text = snippet(session.recapNotes.text, q);
        if (text) match = { where: 'notes', text };
      }
      if (!match && session.context?.summary) {
        const text = snippet(session.context.summary, q);
        if (text) match = { where: 'context', text };
      }
      for (const doc of session.documents) {
        if (match) break;
        if (fold(doc.name).includes(q)) match = { where: 'document', text: doc.name };
      }
      if (match) results.push({ ...summaryOf(session), match });
      if (results.length >= limit) break;
    }
    return results;
  }

  sessionFile(id) {
    return path.join(this.dir, id, 'session.json');
  }

  docsDir(id) {
    return path.join(this.dir, id, 'docs');
  }

  async writeDocText(sessionId, docId, text) {
    await fs.mkdir(this.docsDir(sessionId), { recursive: true });
    await fs.writeFile(path.join(this.docsDir(sessionId), `${docId}.txt`), text, 'utf8');
  }

  async readDocText(sessionId, docId) {
    if (!isValidId(docId)) return '';
    try {
      return await fs.readFile(path.join(this.docsDir(sessionId), `${docId}.txt`), 'utf8');
    } catch {
      return '';
    }
  }

  async deleteDocText(sessionId, docId) {
    if (!isValidId(docId)) return;
    await fs.rm(path.join(this.docsDir(sessionId), `${docId}.txt`), { force: true });
  }
}

function defaultTitle(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `Session ${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Fills in missing fields so older/partial files keep working. */
function normalize(s) {
  s.mode = MODES.includes(s.mode) ? s.mode : 'full';
  s.folderId ??= null;
  s.settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) };
  s.languages = Array.isArray(s.languages) && s.languages.length ? s.languages : ['it'];
  s.speakers ||= [];
  s.speakerMap ||= {};
  s.blocks ||= [];
  s.answers ||= {};
  s.documents ||= [];
  s.context ||= null;
  s.recap = typeof s.recap?.text === 'string' && s.recap.text ? s.recap : null; // {text, source: 'auto'|'manual', updatedAt}
  s.recapNotes = typeof s.recapNotes?.text === 'string' && s.recapNotes.text ? s.recapNotes : null; // the user's own notes
  s.recapError ??= null;
  s.chat ||= []; // the assistant chat under the transcript
  s.voiceprints ||= {}; // speakerId -> {v, n}: voices recognized in «Transcription only»
  s.recordings ||= [];
  // A recording still open in a saved file was cut short (the server stopped):
  // it ended with its last words.
  const lastWords = s.blocks.reduce((max, b) => Math.max(max, b.t1 || b.t0 || 0), 0);
  for (const r of s.recordings) {
    if (!r.endedAt) r.endedAt = Math.max(r.startedAt, lastWords);
  }
  return s;
}

/** Creates a new speaker with the next free "Speaker N" name and color. */
export function createSpeaker(session, name) {
  const used = new Set(session.speakers.map((s) => s.name));
  let n = session.speakers.filter((s) => !s.isMe).length + 1; // «Me» is not counted
  while (!name && used.has(`Speaker ${n}`)) n += 1;
  const taken = new Set(session.speakers.map((s) => s.color));
  const speaker = {
    id: newId('spk'),
    name: name || `Speaker ${n}`,
    color: SPEAKER_COLORS.find((c) => !taken.has(c)) || SPEAKER_COLORS[session.speakers.length % SPEAKER_COLORS.length],
    isMe: false,
  };
  session.speakers.push(speaker);
  return speaker;
}
