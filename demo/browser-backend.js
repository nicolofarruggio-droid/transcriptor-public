// The static demo's backend: runs in the browser, so the unchanged UI
// (public/) works on GitHub Pages without the Node server.
//
// It answers the UI's REST calls (fetch to /api/...), its real-time channel
// (WebSocket to /ws/sessions/:id) and its downloads, with the same message
// shapes as server/. The transcript is built by the server's own assembler
// (server/transcript.js), fed with the scripted meeting of demo/meeting.js as
// the browser streams audio; the AI features reply from the same script.
// Sessions are kept in this browser's localStorage.
//
// Loaded by the page before app.js (see scripts/build-pages.js).
import { MEETING, bestMatch, briefingAt, lineWords, questionIn, replayTimeline } from './meeting.js';
import { TranscriptAssembler } from '../server/transcript.js';
import { createSpeaker, newId } from '../server/speakers.js';
import { exportMarkdown, exportText } from '../server/format.js';

const STORAGE_KEY = 'transcriptor-demo-v1';
const SAMPLE_RATE = 16000;
const SPEED = Math.min(4, Math.max(0.5, Number(new URLSearchParams(location.search).get('speed')) || 1));
const MODELS = { answerModel: 'claude-opus-5-5', chatModel: 'claude-opus-5-5', contextModel: 'claude-haiku-5-5' };
// Same defaults as server/store.js.
const DEFAULT_SETTINGS = {
  webSearch: true,
  answerLanguage: 'auto',
  answerMode: 'fast',
  autoContext: true,
  autoRecap: true,
  translateTo: null,
  voiceId: true,
  instructions: '',
  keyterms: [],
};
const LANGUAGES = [
  { code: 'it', label: 'Italian' },
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'French' },
  { code: 'es', label: 'Spanish' },
  { code: 'de', label: 'German' },
];
const ONLY_LOCALLY = 'Not available in the browser demo: run `npm run demo` (offline) or `npm start` (with API keys) to try it.';

const nativeFetch = window.fetch.bind(window);
const NativeWebSocket = window.WebSocket;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- storage ------------------------------------------------------------------
// Start over: ?reset in the address clears the demo's saved sessions.
if (new URLSearchParams(location.search).has('reset')) {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // nothing saved
  }
  history.replaceState(null, '', location.pathname);
}
const db = load();

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved?.sessions) return saved;
  } catch {
    // no storage (private window): start fresh
  }
  return seed();
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
    } catch {
      // storage full or unavailable: the demo still works until the page is closed
    }
  }, 300);
}

function newSession({ title, languages = ['en'], settings = {}, mode = 'full', folderId = null }) {
  const now = Date.now();
  return {
    v: 1,
    id: newId('s'),
    title: title || `Session of ${new Date(now).toLocaleDateString('en-GB')}`,
    createdAt: now,
    updatedAt: now,
    languages,
    mode,
    folderId,
    settings: { ...DEFAULT_SETTINGS, ...settings },
    speakers: [],
    speakerMap: {},
    currentSpeakerId: null,
    blocks: [],
    answers: {},
    documents: [],
    context: null,
    recap: null,
    recapNotes: null,
    recapError: null,
    chat: [],
    recordings: [],
  };
}

/** Same content as demo/seed.js: one session ready to record, with its documents. */
function seed() {
  const folder = { id: newId('f'), name: 'Demo meetings', parentId: null, createdAt: Date.now() };
  const session = newSession({
    title: MEETING.title,
    languages: MEETING.languages,
    settings: { instructions: MEETING.instructions, keyterms: MEETING.keyterms },
    folderId: folder.id,
  });
  for (const { label, name, isMe } of MEETING.speakers) {
    const speaker = createSpeaker(session, name);
    speaker.isMe = Boolean(isMe);
    session.speakerMap[label] = speaker.id;
  }
  const docTexts = {};
  for (const doc of MEETING.documents) {
    const id = newId('d');
    docTexts[id] = doc.text;
    session.documents.push({ id, name: doc.name, kind: 'text', size: doc.text.length, chars: doc.text.length, pages: null, createdAt: Date.now() });
  }
  return { sessions: { [session.id]: session }, folders: [folder], docTexts };
}

const getSession = (id) => db.sessions[id] || null;
const recordedMs = (s) => s.recordings.reduce((ms, r) => ms + Math.max(0, (r.endedAt || Date.now()) - r.startedAt), 0);
const summaryOf = (s) => ({
  id: s.id,
  title: s.title,
  languages: s.languages,
  mode: s.mode,
  folderId: s.folderId,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
  durationMs: recordedMs(s),
  blockCount: s.blocks.length,
  documentCount: s.documents.length,
  recording: recorders.has(s.id),
});
const fold = (t) => String(t).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

function touch(session, bump = true) {
  if (bump) session.updatedAt = Date.now();
  save();
}

// ---- real-time channel --------------------------------------------------------
const viewers = new Map(); // sessionId -> Set<DemoSocket>
const recorders = new Map(); // sessionId -> Recorder

function broadcast(sessionId, msg) {
  for (const socket of viewers.get(sessionId) || []) socket.deliver(msg);
}

/** Stands in for the browser's WebSocket on /ws/sessions/:id; other URLs use the real one. */
class DemoSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url, protocols) {
    const match = /\/ws\/sessions\/([^/?#]+)/.exec(String(url));
    if (!match) return new NativeWebSocket(url, protocols);
    super();
    this.url = String(url);
    this.readyState = DemoSocket.CONNECTING;
    this.binaryType = 'blob';
    this.sessionId = decodeURIComponent(match[1]);
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    setTimeout(() => this.open(), 30);
  }

  open() {
    const session = getSession(this.sessionId);
    if (!session) {
      this.close();
      return;
    }
    this.readyState = DemoSocket.OPEN;
    this.fire('open', new Event('open'));
    if (!viewers.has(session.id)) viewers.set(session.id, new Set());
    viewers.get(session.id).add(this);
    const recorder = recorders.get(session.id);
    this.deliver({ type: 'status', state: recorder ? recorder.state : 'idle', owner: recorder?.owner === this, provider: recorder ? 'soniox' : null });
  }

  fire(type, event) {
    this[`on${type}`]?.(event);
    this.dispatchEvent(event);
  }

  deliver(msg) {
    if (this.readyState !== DemoSocket.OPEN) return;
    const data = JSON.stringify(msg);
    queueMicrotask(() => this.fire('message', new MessageEvent('message', { data })));
  }

  send(data) {
    if (this.readyState !== DemoSocket.OPEN) return;
    const recorder = recorders.get(this.sessionId);
    if (typeof data !== 'string') {
      if (recorder?.owner === this) recorder.onAudio(data.byteLength ?? data.size ?? 0);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.type === 'start') {
      if (recorder) return;
      const session = getSession(this.sessionId);
      if (session?.mode === 'transcription') {
        this.deliver({ type: 'error', fatal: true, message: `«Transcription only» uses the browser’s own speech recognition and the voice recognition of the Node server. ${ONLY_LOCALLY}` });
        return;
      }
      if (session) new Recorder(session, this).start();
    } else if (recorder?.owner === this) {
      if (msg.type === 'pause') recorder.setState('paused');
      else if (msg.type === 'resume') recorder.setState('live');
      else if (msg.type === 'stop') recorder.stop();
    }
  }

  close() {
    if (this.readyState === DemoSocket.CLOSED) return;
    this.readyState = DemoSocket.CLOSED;
    viewers.get(this.sessionId)?.delete(this);
    const recorder = recorders.get(this.sessionId);
    if (recorder?.owner === this) recorder.stop();
    this.fire('close', new CloseEvent('close', { code: 1000 }));
  }
}

/** A recording: the meeting advances with the audio the page streams, like the server's stand-in. */
class Recorder {
  constructor(session, owner) {
    this.session = session;
    this.owner = owner;
    this.state = 'connecting';
    this.timeline = replayTimeline();
    this.next = 0;
    this.audioMs = 0;
    this.startedAt = Date.now();
    this.lastContextLine = -1;
    this.assembler = new TranscriptAssembler(session, {
      pauseSplitMs: 5000,
      toWallClock: (ms) => this.startedAt + ms / SPEED,
      onBlock: (block) => {
        broadcast(session.id, { type: 'block', block });
        touch(session);
      },
      onInterim: (segments) => broadcast(session.id, { type: 'interim', segments }),
      onSpeakers: (speakers) => broadcast(session.id, { type: 'speakers', speakers }),
    });
  }

  async start() {
    recorders.set(this.session.id, this);
    this.recording = { startedAt: Date.now(), endedAt: null, provider: 'soniox', languages: [...this.session.languages] };
    this.session.recordings.push(this.recording);
    this.setState('connecting');
    await pause(400);
    if (recorders.get(this.session.id) === this) this.setState('live');
  }

  setState(state) {
    this.state = state;
    for (const socket of viewers.get(this.session.id) || []) {
      socket.deliver({ type: 'status', state, owner: socket === this.owner, provider: 'soniox', label: 'Demo replay' });
    }
  }

  onAudio(bytes) {
    if (this.state !== 'live') return;
    this.audioMs += (bytes / 2 / SAMPLE_RATE) * 1000 * SPEED;
    while (this.next < this.timeline.length && this.timeline[this.next].atMs <= this.audioMs) {
      const event = this.timeline[this.next];
      this.next += 1;
      const { speaker } = MEETING.lines[event.line];
      const words = lineWords(event.line, event.words);
      const step = (event.endMs - event.startMs) / words.length;
      const tokens = [];
      words.forEach((word, i) => {
        const t = event.startMs + i * step;
        if (i > 0) tokens.push({ text: ' ', startMs: t, endMs: t, speaker, lang: 'en' });
        tokens.push({ text: word, startMs: t, endMs: t + step * 0.9, speaker, lang: 'en' });
      });
      if (event.final) {
        this.assembler.addFinal(tokens);
        this.assembler.setInterim([]);
        this.updateContext(event.line);
      } else {
        this.assembler.setInterim(tokens);
      }
    }
  }

  /** The live briefing, a moment after a line that completes one of its stages. */
  updateContext(line) {
    const { session } = this;
    if (!session.settings.autoContext) return;
    const briefing = briefingAt(line);
    if (!briefing || briefing === briefingAt(this.lastContextLine)) return;
    this.lastContextLine = line;
    setTimeout(() => {
      session.context = { ...briefing, updatedAt: Date.now(), error: null };
      broadcast(session.id, { type: 'context', context: session.context });
      touch(session, false);
    }, 1200);
  }

  stop() {
    if (recorders.get(this.session.id) !== this) return;
    recorders.delete(this.session.id);
    this.assembler.setInterim([]);
    this.assembler.closeBlock();
    this.recording.endedAt = Date.now();
    this.setState('idle');
    touch(this.session);
    if (this.session.settings.autoRecap && this.session.blocks.some((b) => b.text?.trim())) void writeRecap(this.session);
  }
}

async function writeRecap(session) {
  session.recapWriting = true;
  broadcast(session.id, { type: 'recap', recap: session.recap, notes: session.recapNotes, writing: true, error: null });
  await pause(1800);
  session.recapWriting = false;
  session.recap = { text: MEETING.recap, source: 'auto', model: MODELS.contextModel, updatedAt: Date.now() };
  session.recapError = null;
  touch(session, false);
  broadcast(session.id, { type: 'recap', recap: session.recap, notes: session.recapNotes, writing: false, error: null });
  return session.recap;
}

// ---- REST API -----------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function config() {
  return {
    languages: LANGUAGES,
    stt: { provider: 'soniox', choice: 'soniox', choiceFromEnv: true, configured: true, soniox: true, deepgram: false },
    ai: { configured: true, ...MODELS },
    docs: { fullCharLimit: 600_000 },
    demo: 'static',
    version: null,
  };
}

function sessionOr404(id) {
  const session = getSession(id);
  if (!session) throw new HttpError(404, 'Session not found.');
  return session;
}

function blockOr404(session, blockId) {
  const block = session.blocks.find((b) => b.id === blockId);
  if (!block) throw new HttpError(404, 'Block not found.');
  return block;
}

const interimFor = (sessionId, blockId) => recorders.get(sessionId)?.assembler.interimFor(blockId) || '';

/**
 * A response of server-sent events, written by `write(emit)`. When the page
 * aborts the request (the Stop button), the stream fails as a real one would
 * and `write` stops at its next step.
 */
function eventStream(signal, write) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        let open = true;
        signal?.addEventListener('abort', () => {
          open = false;
          controller.error(new DOMException('The request was aborted.', 'AbortError'));
        });
        const emit = (event, data) => {
          if (!open) throw new DOMException('The request was aborted.', 'AbortError');
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };
        try {
          await write(emit);
        } catch {
          // aborted
        } finally {
          if (open) controller.close();
        }
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
  );
}

/** Streams a scripted reply into `target.text`, a few words at a time, like Claude. */
async function streamText(text, target, emit) {
  emit('status', { phase: 'writing' });
  for (const piece of text.match(/\S+\s*/g) || []) {
    emit('delta', { text: piece });
    target.text += piece;
    await pause(14);
  }
}

const sourcesOf = (reply) => [
  ...(reply.cites || []).map((c) => ({ type: 'doc', title: c.doc, quote: c.quote, page: null })),
  ...(reply.search?.results || []).map((r) => ({ type: 'web', url: r.url, title: r.title })),
];

function exportResponse(session, ext) {
  const text = ext === 'md' ? exportMarkdown(session) : exportText(session);
  const name = `${session.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'transcript'}.${ext}`;
  return { text, name, type: ext === 'md' ? 'text/markdown' : 'text/plain' };
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern: new RegExp(`^${pattern}$`), handler });

route('GET', '/api/config', () => json(config()));
route('PUT', '/api/settings', () => json(config()));

route('GET', '/api/sessions', ({ query }) => {
  const q = fold(query.get('q') || '').trim();
  let list = Object.values(db.sessions).sort((a, b) => b.updatedAt - a.updatedAt);
  if (!q) return json(list.map(summaryOf));
  list = list
    .map((s) => {
      const hit = [
        ['title', s.title],
        ...s.blocks.map((b) => ['transcript', b.text]),
        ['recap', s.recap?.text || ''],
        ['notes', s.recapNotes?.text || ''],
        ...s.documents.map((d) => ['document', d.name]),
      ].find(([, text]) => fold(text).includes(q));
      return hit && { ...summaryOf(s), match: { where: hit[0], text: hit[1].slice(0, 160) } };
    })
    .filter(Boolean);
  return json(list);
});

route('POST', '/api/sessions', ({ body }) => {
  const session = newSession({ title: String(body.title || '').trim().slice(0, 120), languages: body.languages, settings: body.settings, mode: body.mode, folderId: body.folderId ?? null });
  if (session.mode === 'transcription') {
    const other = createSpeaker(session, 'Speaker 1');
    createSpeaker(session, 'Me').isMe = true;
    session.currentSpeakerId = other.id;
  }
  db.sessions[session.id] = session;
  save();
  return json(session, 201);
});

route('GET', '/api/sessions/([^/]+)', ({ params: [id] }) => {
  const session = sessionOr404(id);
  return json({ ...session, recording: recorders.has(id), recapWriting: Boolean(session.recapWriting) });
});

route('PATCH', '/api/sessions/([^/]+)', ({ params: [id], body }) => {
  const session = sessionOr404(id);
  const recording = recorders.has(id);
  const speakerCount = session.speakers.length;
  if (body.languages && recording) throw new HttpError(409, 'Stop recording before changing the languages.');
  if (body.mode && body.mode !== session.mode && recording) throw new HttpError(409, 'Stop recording before changing the mode.');
  if (body.title !== undefined) session.title = String(body.title).trim().slice(0, 120) || session.title;
  if (body.languages) session.languages = body.languages;
  if (body.settings) session.settings = { ...session.settings, ...body.settings };
  if (body.folderId !== undefined) session.folderId = body.folderId;
  if (body.currentSpeakerId !== undefined) session.currentSpeakerId = body.currentSpeakerId;
  if (body.mode) {
    session.mode = body.mode;
    if (body.mode === 'transcription' && !session.speakers.length) {
      createSpeaker(session, 'Speaker 1');
      createSpeaker(session, 'Me').isMe = true;
    }
    if (body.mode === 'transcription' && !session.speakers.some((s) => s.id === session.currentSpeakerId)) {
      session.currentSpeakerId = (session.speakers.find((s) => !s.isMe) || session.speakers[0]).id;
    }
  }
  touch(session, Object.keys(body).some((k) => !['folderId', 'currentSpeakerId'].includes(k)));
  if (session.speakers.length !== speakerCount) broadcast(id, { type: 'speakers', speakers: session.speakers });
  broadcast(id, { type: 'session', title: session.title, languages: session.languages, settings: session.settings, mode: session.mode, folderId: session.folderId, currentSpeakerId: session.currentSpeakerId || null });
  return json({ ...session, recording });
});

route('DELETE', '/api/sessions/([^/]+)', ({ params: [id] }) => {
  const session = sessionOr404(id);
  recorders.get(id)?.stop();
  for (const doc of session.documents) delete db.docTexts[doc.id];
  delete db.sessions[id];
  save();
  return json({ ok: true });
});

route('PUT', '/api/sessions/([^/]+)/recap', ({ params: [id], body }) => {
  const session = sessionOr404(id);
  if (body.text !== undefined) {
    session.recap = String(body.text).trim() ? { text: String(body.text), source: 'manual', updatedAt: Date.now() } : null;
    session.recapError = null;
  }
  if (body.notes !== undefined) session.recapNotes = String(body.notes).trim() ? { text: String(body.notes), updatedAt: Date.now() } : null;
  touch(session);
  broadcast(id, { type: 'recap', recap: session.recap, notes: session.recapNotes, writing: Boolean(session.recapWriting), error: null });
  return json({ recap: session.recap, notes: session.recapNotes });
});

route('POST', '/api/sessions/([^/]+)/recap/generate', async ({ params: [id] }) => {
  const session = sessionOr404(id);
  if (!session.blocks.some((b) => b.text?.trim())) throw new HttpError(400, 'The transcript is still empty.');
  return json({ recap: await writeRecap(session) });
});

route('GET', '/api/folders', () => json(db.folders));
route('POST', '/api/folders', ({ body }) => {
  const name = String(body.name || '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'Give the folder a name.');
  const folder = { id: newId('f'), name, parentId: body.parentId ?? null, createdAt: Date.now() };
  db.folders.push(folder);
  save();
  return json(folder, 201);
});
route('PATCH', '/api/folders/([^/]+)', ({ params: [id], body }) => {
  const folder = db.folders.find((f) => f.id === id);
  if (!folder) throw new HttpError(404, 'Folder not found.');
  if (body.name !== undefined) folder.name = String(body.name).trim().slice(0, 80) || folder.name;
  if (body.parentId !== undefined) {
    for (let f = db.folders.find((x) => x.id === body.parentId); f; f = db.folders.find((x) => x.id === f.parentId)) {
      if (f.id === id) throw new HttpError(400, 'A folder cannot go inside itself or one of its subfolders.');
    }
    folder.parentId = body.parentId;
  }
  save();
  return json(folder);
});
route('DELETE', '/api/folders/([^/]+)', ({ params: [id] }) => {
  const folder = db.folders.find((f) => f.id === id);
  if (!folder) throw new HttpError(404, 'Folder not found.');
  const sessions = [];
  const subfolders = [];
  for (const f of db.folders) {
    if (f.parentId === id) {
      f.parentId = folder.parentId;
      subfolders.push(f.id);
    }
  }
  for (const s of Object.values(db.sessions)) {
    if (s.folderId === id) {
      s.folderId = folder.parentId;
      sessions.push(s.id);
    }
  }
  db.folders = db.folders.filter((f) => f.id !== id);
  save();
  return json({ ok: true, sessions, subfolders });
});

route('POST', '/api/sessions/([^/]+)/speakers', ({ params: [id], body }) => {
  const session = sessionOr404(id);
  const speaker = createSpeaker(session, String(body.name || '').trim().slice(0, 60) || undefined);
  touch(session);
  broadcast(id, { type: 'speakers', speakers: session.speakers });
  return json({ speaker, speakers: session.speakers }, 201);
});
route('PATCH', '/api/sessions/([^/]+)/speakers/([^/]+)', ({ params: [id, speakerId], body }) => {
  const session = sessionOr404(id);
  const speaker = session.speakers.find((s) => s.id === speakerId);
  if (!speaker) throw new HttpError(404, 'Speaker not found.');
  if (body.name !== undefined) speaker.name = String(body.name).trim().slice(0, 60) || speaker.name;
  if (body.color !== undefined && /^#[0-9a-f]{6}$/i.test(body.color)) speaker.color = body.color;
  if (body.isMe !== undefined) {
    if (body.isMe) for (const s of session.speakers) s.isMe = false;
    speaker.isMe = Boolean(body.isMe);
  }
  touch(session);
  broadcast(id, { type: 'speakers', speakers: session.speakers });
  return json({ speakers: session.speakers });
});
route('POST', '/api/sessions/([^/]+)/speakers/([^/]+)/merge', ({ params: [id, speakerId], body }) => {
  const session = sessionOr404(id);
  const from = session.speakers.find((s) => s.id === speakerId);
  const into = session.speakers.find((s) => s.id === body.into);
  if (!from || !into || from.id === into.id) throw new HttpError(400, 'Invalid speakers.');
  for (const block of session.blocks) if (block.speakerId === from.id) block.speakerId = into.id;
  for (const [label, sid] of Object.entries(session.speakerMap)) if (sid === from.id) session.speakerMap[label] = into.id;
  if (session.currentSpeakerId === from.id) session.currentSpeakerId = into.id;
  if (from.isMe) into.isMe = true;
  session.speakers = session.speakers.filter((s) => s.id !== from.id);
  touch(session);
  broadcast(id, { type: 'speakers', speakers: session.speakers });
  broadcast(id, { type: 'reassign', from: from.id, to: into.id });
  return json({ speakers: session.speakers });
});

route('PATCH', '/api/sessions/([^/]+)/blocks/([^/]+)', ({ params: [id, blockId], body }) => {
  const session = sessionOr404(id);
  const block = blockOr404(session, blockId);
  if (body.speakerId !== undefined) {
    if (!session.speakers.some((s) => s.id === body.speakerId)) throw new HttpError(400, 'Invalid speaker.');
    block.speakerId = body.speakerId;
    recorders.get(id)?.assembler.closeBlock();
  }
  if (typeof body.text === 'string') {
    block.text = body.text.trim();
    block.edited = true;
  }
  touch(session);
  broadcast(id, { type: 'block', block });
  return json({ block });
});

route('POST', '/api/sessions/([^/]+)/blocks/([^/]+)/question', ({ params: [id, blockId] }) => {
  const session = sessionOr404(id);
  const block = blockOr404(session, blockId);
  return json(questionIn(`${block.text}${interimFor(id, blockId)}`));
});

route('POST', '/api/sessions/([^/]+)/blocks/([^/]+)/answer', ({ params: [id, blockId], body, signal }) => {
  const session = sessionOr404(id);
  const block = blockOr404(session, blockId);
  const passage = `${block.text}${interimFor(id, blockId)}`.trim();
  if (!passage) throw new HttpError(400, 'The block is empty.');
  const previous = body.followUp === true && session.answers[blockId]?.text ? session.answers[blockId] : null;
  const question = String(body.question || previous?.question || '').trim() || passage;
  const reply = previous ? { text: MEETING.followUp } : bestMatch(MEETING.answers, question) || { text: MEETING.fallbackAnswer };
  const steps = previous ? [...(previous.steps || []), { text: previous.text, at: previous.finishedAt }] : [];
  const answer = { status: 'streaming', question, text: '', sources: [], queries: [], model: MODELS.answerModel, createdAt: Date.now(), ...(steps.length ? { steps } : {}) };
  session.answers[blockId] = answer;
  broadcast(id, { type: 'answer', blockId, answer: { status: 'streaming', text: '', sources: [] } });
  return eventStream(signal, async (emit) => {
    try {
      emit('status', { phase: 'thinking' });
      await pause(700);
      if (reply.search && session.settings.webSearch) {
        emit('status', { phase: 'searching', query: reply.search.query });
        answer.queries.push(reply.search.query);
        await pause(900);
        emit('status', { phase: 'reading' });
        await pause(700);
      }
      await streamText(reply.text, answer, emit);
      answer.sources = sourcesOf({ ...reply, search: session.settings.webSearch ? reply.search : null });
      answer.status = 'done';
    } catch (err) {
      answer.status = 'stopped';
      throw err;
    } finally {
      answer.finishedAt = Date.now();
      touch(session);
      broadcast(id, { type: 'answer', blockId, answer });
    }
    emit('done', { answer });
  });
});

route('DELETE', '/api/sessions/([^/]+)/blocks/([^/]+)/answer', ({ params: [id, blockId] }) => {
  const session = sessionOr404(id);
  delete session.answers[blockId];
  touch(session);
  broadcast(id, { type: 'answer', blockId, answer: null });
  return json({ ok: true });
});

route('POST', '/api/sessions/([^/]+)/chat', ({ params: [id], body, signal }) => {
  const session = sessionOr404(id);
  const followUp = body.followUp === true;
  const question = followUp ? 'Continue: the reply is in the transcript.' : String(body.question || '').trim();
  if (!question) throw new HttpError(400, 'Write a question.');
  const scripted = followUp ? { text: MEETING.followUp.split('===CONTEXT===')[0].trim() } : bestMatch(MEETING.chat, question);
  const reply = { id: newId('msg'), role: 'assistant', text: '', status: 'streaming', sources: [], at: Date.now(), model: MODELS.chatModel };
  session.chat.push({ id: newId('msg'), role: 'user', text: question, at: Date.now(), ...(followUp ? { followUp: true } : {}) }, reply);
  return eventStream(signal, async (emit) => {
    try {
      emit('status', { phase: 'thinking' });
      await pause(600);
      await streamText(scripted?.text || MEETING.chatFallback, reply, emit);
      reply.status = 'done';
    } catch (err) {
      reply.status = 'stopped';
      throw err;
    } finally {
      touch(session);
      broadcast(id, { type: 'chat', chat: session.chat });
    }
    emit('done', { message: reply });
  });
});

route('DELETE', '/api/sessions/([^/]+)/chat', ({ params: [id] }) => {
  const session = sessionOr404(id);
  session.chat = [];
  touch(session);
  broadcast(id, { type: 'chat', chat: session.chat });
  return new Response(null, { status: 204 });
});

route('POST', '/api/sessions/([^/]+)/context/refresh', ({ params: [id] }) => {
  const session = sessionOr404(id);
  if (!session.blocks.some((b) => b.text?.trim())) throw new HttpError(400, 'The transcript is still empty.');
  const said = session.blocks.map((b) => b.text).join('\n');
  const line = MEETING.lines.reduce((last, l, i) => (said.includes(l.text.slice(0, 40)) ? i : last), 0);
  session.context = { ...(briefingAt(line) || MEETING.context[0].briefing), updatedAt: Date.now(), error: null };
  touch(session, false);
  broadcast(id, { type: 'context', context: session.context });
  return json({ context: session.context });
});

route('POST', '/api/sessions/([^/]+)/documents', async ({ params: [id], body, form }) => {
  const session = sessionOr404(id);
  const added = [];
  const errors = [];
  const addText = (name, text, kind) => {
    const doc = { id: newId('d'), name: name.slice(0, 200), kind, size: text.length, chars: text.length, pages: null, createdAt: Date.now() };
    db.docTexts[doc.id] = text;
    session.documents.push(doc);
    added.push(doc);
  };
  for (const file of form?.getAll('files') || []) {
    if (/\.(txt|md|markdown|csv|json|srt|vtt|html?|xml|ya?ml)$/i.test(file.name)) addText(file.name, await file.text(), 'text');
    else errors.push({ name: file.name, error: `PDF, Office files and images are read by the Node server. ${ONLY_LOCALLY}` });
  }
  if (typeof body?.text === 'string' && body.text.trim()) addText(String(body.title || '').trim() || `Note ${session.documents.length + 1}`, body.text, 'note');
  if (!added.length && !errors.length) throw new HttpError(400, 'No file or text received.');
  touch(session);
  broadcast(id, { type: 'documents', documents: session.documents });
  return json({ added, errors, documents: session.documents }, added.length ? 201 : 422);
});

route('GET', '/api/sessions/([^/]+)/documents/([^/]+)', ({ params: [id, docId] }) => {
  const session = sessionOr404(id);
  const doc = session.documents.find((d) => d.id === docId);
  if (!doc) throw new HttpError(404, 'Document not found.');
  return json({ ...doc, text: db.docTexts[docId] || '', truncated: false });
});

route('DELETE', '/api/sessions/([^/]+)/documents/([^/]+)', ({ params: [id, docId] }) => {
  const session = sessionOr404(id);
  session.documents = session.documents.filter((d) => d.id !== docId);
  delete db.docTexts[docId];
  touch(session);
  broadcast(id, { type: 'documents', documents: session.documents });
  return json({ documents: session.documents });
});

route('GET', '/api/sessions/([^/]+)/export\\.(md|txt)', ({ params: [id, ext] }) => {
  const { text, type } = exportResponse(sessionOr404(id), ext);
  return new Response(text, { headers: { 'Content-Type': `${type}; charset=utf-8` } });
});

async function handle(request) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  try {
    for (const r of routes) {
      if (r.method !== method) continue;
      const match = r.pattern.exec(url.pathname);
      if (!match) continue;
      const params = match.slice(1).map(decodeURIComponent);
      let body = {};
      let form = null;
      const type = request.headers.get('Content-Type') || '';
      if (type.includes('application/json')) body = await request.json().catch(() => ({}));
      else if (type.includes('multipart/form-data')) form = await request.formData();
      return await r.handler({ params, query: url.searchParams, body, form, signal: request.signal });
    }
    throw new HttpError(404, url.pathname.startsWith('/api/') ? 'Resource not found.' : ONLY_LOCALLY);
  } catch (err) {
    return json({ error: err.message || 'Internal error.' }, err.status || 500);
  }
}

// ---- installation ---------------------------------------------------------------
window.fetch = (input, init) => {
  const request = new Request(input, init);
  const { pathname, origin } = new URL(request.url);
  if (origin === location.origin && pathname.startsWith('/api/')) return handle(request);
  return nativeFetch(input, init);
};
window.WebSocket = DemoSocket;

// Downloads (<a href="/api/…/export.md" download>): made from the session in the browser.
document.addEventListener('click', (event) => {
  const link = event.target.closest?.('a[href]');
  const match = link && /\/api\/sessions\/([^/]+)\/export\.(md|txt)$/.exec(new URL(link.href, location.href).pathname);
  if (!match) return;
  event.preventDefault();
  const session = getSession(decodeURIComponent(match[1]));
  if (!session) return;
  const { text, name, type } = exportResponse(session, match[2]);
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}, true);
