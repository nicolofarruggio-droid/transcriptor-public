// Real-time channel between the browser and the server, one WebSocket per open
// session (/ws/sessions/:id). It carries:
//   browser -> server: {type:'start', sampleRate} | binary PCM s16le mono | pause | resume | stop
//                      | {type:'speech', final, text, speakerId, startedAt} (transcription-only sessions)
//   server -> browser: status | block | interim | speakers | blocks | context | answer | error
// While recording, audio is forwarded to the speech-to-text provider and the
// returned tokens are assembled into transcript blocks.
import { getSttProvider } from './config.js';
import { createSpeaker } from './speakers.js';
import { VoiceTracker, loadVoiceEngine } from './voices.js';

// «Transcription only»: a phrase still being recognized with this many words has
// its first words written as final, except the last few, which may still change.
const COMMIT_WORDS = 16;
const KEEP_PROVISIONAL_WORDS = 4;

const foldWord = (w) => w.toLowerCase().normalize('NFD').replace(/[\p{M}\p{P}]/gu, '');

/**
 * The words of a phrase not written yet, when its first `done` words were.
 * The browser may still rewrite the phrase (merge, split or change words), so
 * the end of what was written is looked for near where it should be, by its
 * last words, instead of trusting the count.
 */
export function wordsAfter(words, done) {
  if (!done.length) return words;
  const anchor = done.slice(-3).map(foldWord);
  const folded = words.map(foldWord);
  const matchesAt = (end) => end >= anchor.length && anchor.every((w, i) => folded[end - anchor.length + i] === w);
  for (let delta = 0; delta <= 6; delta += 1) {
    for (const end of [done.length - delta, done.length + delta]) {
      if (end > 0 && end <= words.length && matchesAt(end)) return words.slice(end);
    }
  }
  return words.slice(Math.min(done.length, words.length));
}
import { createSttClient, PROVIDER_LABELS } from './stt/index.js';
import { TranscriptAssembler } from './transcript.js';

const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000];
const KEEPALIVE_CHECK_MS = 2000;
const KEEPALIVE_IDLE_MS = 4000; // Deepgram closes after 10 s without data, Soniox after 20 s
const MAX_BUFFER_SECONDS = 30;
// Providers bill open streams even while paused: after a long pause the stream
// is closed and reopened on resume (speaker numbering may restart).
const PAUSE_DISCONNECT_MS = 2 * 60 * 1000;

export class SessionHub {
  /**
   * @param {object} deps
   * @param {import('./store.js').SessionStore} deps.store
   * @param {{pauseSplitMs:number}} deps.options
   * @param {(session:object)=>void} [deps.onTranscriptChange]  e.g. context tracking
   */
  constructor({ store, options, onTranscriptChange = () => {}, onBlockChange = () => {}, onInterimChange = () => {}, voiceEngine = loadVoiceEngine }) {
    this.store = store;
    this.options = options;
    this.onTranscriptChange = onTranscriptChange;
    this.onBlockChange = onBlockChange; // e.g. simultaneous translation
    this.onInterimChange = onInterimChange;
    this.voiceEngine = voiceEngine; // speaker voice recognition («Transcription only»)
    this.viewers = new Map(); // sessionId -> Set<WebSocket>
    this.recorders = new Map(); // sessionId -> Recorder
  }

  attach(ws, session) {
    const id = session.id;
    if (!this.viewers.has(id)) this.viewers.set(id, new Set());
    this.viewers.get(id).add(ws);

    const recorder = this.recorders.get(id);
    send(ws, {
      type: 'status',
      state: recorder ? recorder.state : 'idle',
      owner: recorder ? recorder.owner === ws : false,
      provider: recorder?.provider || null,
    });
    if (recorder) send(ws, { type: 'interim', segments: recorder.assembler.interim });

    ws.on('message', (data, isBinary) => {
      const rec = this.recorders.get(id);
      if (isBinary) {
        if (rec && rec.owner === ws) rec.onAudio(data);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      this.handleControl(ws, id, msg).catch((err) => {
        // A refused start ends the recording attempt in the browser.
        send(ws, { type: 'error', message: err.message, fatal: msg.type === 'start' });
      });
    });

    ws.on('close', () => {
      this.viewers.get(id)?.delete(ws);
      if (!this.viewers.get(id)?.size) this.viewers.delete(id);
      const rec = this.recorders.get(id);
      if (rec && rec.owner === ws) rec.stop().catch(() => {});
    });
  }

  async handleControl(ws, sessionId, msg) {
    const rec = this.recorders.get(sessionId);
    switch (msg.type) {
      case 'start': {
        if (rec) {
          if (rec.owner !== ws) throw new Error('This session is already recording in another window.');
          return;
        }
        const session = await this.store.get(sessionId);
        if (!session) throw new Error('Session not found.');
        // The browser prepared the capture for the mode it knew (free or paid).
        if (msg.mode !== undefined && msg.mode !== session.mode) {
          throw new Error('This session’s mode was changed in another window: try again.');
        }
        // Transcription-only sessions are transcribed by the browser itself and
        // never reach a paid speech-to-text service.
        const engine = session.mode === 'transcription' ? 'browser' : 'provider';
        const recorder = new Recorder(this, session, ws, Number(msg.sampleRate) || 16000, engine);
        recorder.wantsVoices = Boolean(msg.voices); // the browser sends the audio for it
        this.recorders.set(sessionId, recorder);
        await recorder.start();
        return;
      }
      case 'pause':
        if (rec?.owner === ws) rec.pause();
        return;
      case 'resume':
        if (rec?.owner === ws) rec.resume();
        return;
      case 'stop':
        if (rec?.owner === ws) await rec.stop();
        return;
      case 'speech':
        if (rec?.owner === ws) rec.onSpeech(msg);
        return;
      default:
    }
  }

  broadcast(sessionId, msg) {
    const set = this.viewers.get(sessionId);
    if (!set) return;
    const payload = JSON.stringify(msg);
    for (const ws of set) if (ws.readyState === 1) ws.send(payload);
  }

  isRecording(sessionId) {
    return this.recorders.has(sessionId);
  }

  /** Provisional text spoken into a block that is not final yet. */
  interimFor(sessionId, blockId) {
    return this.recorders.get(sessionId)?.assembler.interimFor(blockId) || '';
  }

  /** Called after speakers are merged/reassigned so the open block is not reused wrongly. */
  /** A block was moved to another speaker by hand: the voice recognition learns from it. */
  voiceCorrection(sessionId, blockId, speakerId) {
    this.recorders.get(sessionId)?.voices?.correct(blockId, speakerId);
  }

  closeOpenBlock(sessionId) {
    this.recorders.get(sessionId)?.assembler.closeBlock();
  }

  async stopAll() {
    await Promise.all([...this.recorders.values()].map((r) => r.stop().catch(() => {})));
  }
}

class Recorder {
  constructor(hub, session, owner, sampleRate, engine = 'provider') {
    this.hub = hub;
    this.session = session;
    this.owner = owner;
    this.engine = engine;
    this.sampleRate = Math.min(48000, Math.max(8000, sampleRate));
    this.provider = engine === 'browser' ? 'browser' : getSttProvider();
    this.strict = true;
    this.state = 'connecting';
    this.client = null;
    this.paused = false;
    this.stopping = false;
    this.buffer = [];
    this.bufferBytes = 0;
    this.sentBytes = 0;
    this.lastSentAt = 0;
    this.clock = [];
    this.attempt = 0;
    this.keepAliveTimer = null;
    this.reconnectTimer = null;
    this.pauseTimer = null;
    this.idleClosed = false;
    this.draining = null;
    this.recording = null;

    this.assembler = new TranscriptAssembler(session, {
      pauseSplitMs: hub.options.pauseSplitMs,
      // The browser engine sends wall-clock times already.
      toWallClock: (ms) => (engine === 'browser' ? ms : this.toWallClock(ms)),
      onBlock: (block) => {
        this.hub.broadcast(session.id, { type: 'block', block });
        this.hub.store.touch(session);
        this.hub.onTranscriptChange(session);
        this.hub.onBlockChange(session, block);
      },
      onInterim: (segments) => {
        this.hub.broadcast(session.id, { type: 'interim', segments });
        this.hub.onInterimChange(session, segments);
      },
      onSpeakers: (speakers) => this.hub.broadcast(session.id, { type: 'speakers', speakers }),
    });
  }

  setState(state, extra = {}) {
    this.state = state;
    for (const ws of this.hub.viewers.get(this.session.id) || []) {
      send(ws, {
        type: 'status',
        state,
        owner: ws === this.owner,
        provider: this.provider,
        ...extra,
      });
    }
  }

  async start() {
    this.recording = {
      startedAt: Date.now(),
      endedAt: null,
      provider: this.provider,
      languages: [...this.session.languages],
    };
    this.session.recordings.push(this.recording);
    this.hub.store.touch(this.session);
    if (this.engine === 'browser') {
      this.setState('live', { label: 'Browser' });
      if (this.session.settings.voiceId !== false && this.wantsVoices) this.startVoices();
      return;
    }
    this.setState('connecting');
    this.keepAliveTimer = setInterval(() => {
      if (this.client?.isOpen && Date.now() - this.lastSentAt > KEEPALIVE_IDLE_MS) this.client.keepAlive();
    }, KEEPALIVE_CHECK_MS);
    try {
      await this.connect();
    } catch (err) {
      if (err.fatal) await this.fail(err);
      else this.scheduleReconnect();
    }
  }

  async connect() {
    const client = createSttClient(this.provider, {
      languages: this.session.languages,
      keyterms: this.session.settings.keyterms,
      sampleRate: this.sampleRate,
      strict: this.strict,
    });
    client.on('final', (tokens) => {
      // A stream being closed after a long pause may still deliver its last words.
      if (client === this.client || client === this.draining) this.assembler.addFinal(tokens);
    });
    client.on('interim', (tokens) => {
      if (client === this.client) this.assembler.setInterim(tokens);
    });
    client.on('error', (err) => {
      if (client === this.client) this.onProviderError(err);
    });
    client.on('close', () => {
      // Failures before the connection is ready are retried by the caller of connect().
      if (client === this.client && client.ready && !this.stopping && !this.idleClosed) this.scheduleReconnect();
    });
    this.client = client;
    this.idleClosed = false;
    await client.connect();
    if (client !== this.client || this.stopping) {
      client.abort();
      return;
    }
    client.ready = true;
    this.attempt = 0;
    this.sentBytes = 0;
    this.clock = [];
    this.lastSentAt = Date.now();
    this.assembler.resetTimeline();
    this.flushBuffer();
    this.setState(this.paused ? 'paused' : 'live', { label: PROVIDER_LABELS[this.provider] });
  }

  onProviderError(err) {
    if (this.stopping) return;
    if (err.code === 'strict_unsupported' && this.strict) {
      // This model does not accept a strict language restriction: fall back to hints.
      this.strict = false;
      this.hub.broadcast(this.session.id, {
        type: 'error',
        fatal: false,
        message: 'The transcription model does not support strict language restriction: the chosen languages are used as a preference.',
      });
      this.scheduleReconnect(0);
      return;
    }
    if (err.fatal) {
      this.fail(err);
      return;
    }
    console.warn(`[live] provider error: ${err.message}`);
    // Non-fatal errors are followed by a close, which triggers a reconnect.
  }

  scheduleReconnect(delayOverride) {
    if (this.stopping || this.reconnectTimer) return;
    const old = this.client;
    this.client = null;
    old?.abort();
    if (this.attempt >= RECONNECT_DELAYS_MS.length) {
      this.fail(new Error('Connection to the transcription service lost. Try again.'));
      return;
    }
    const delay = delayOverride ?? RECONNECT_DELAYS_MS[this.attempt];
    this.attempt += 1;
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      try {
        await this.connect();
      } catch (err) {
        if (err.fatal) await this.fail(err);
        else this.scheduleReconnect();
      }
    }, delay);
  }

  /** Text recognized by the browser (transcription-only sessions). */
  onSpeech(msg) {
    if (this.engine !== 'browser' || this.paused || this.stopping) return;
    const text = String(msg.text || '').replace(/\p{Cc}+/gu, ' ').trim().slice(0, 5000);
    const now = Date.now();
    const startedAt = Number.isFinite(msg.startedAt) ? Math.min(now, Math.max(now - 120_000, msg.startedAt)) : now;
    const speakerId = this.validSpeaker(msg.speakerId);
    if (speakerId !== this.session.currentSpeakerId) {
      this.session.currentSpeakerId = speakerId;
      this.hub.store.touch(this.session);
    }
    // A long phrase spoken without pauses stays "not final" in the browser for a long
    // time: its first words are written as final meanwhile, so the blocks keep moving.
    let words = text.split(/\s+/).filter(Boolean);
    let from = startedAt;
    const u = this.utterance?.startedAt === startedAt ? this.utterance : { startedAt, done: [], at: startedAt };
    this.utterance = msg.final ? null : u;
    if (u.done.length) {
      words = wordsAfter(words, u.done);
      from = u.at;
    }
    if (!msg.final && words.length >= COMMIT_WORDS) {
      const ready = words.slice(0, words.length - KEEP_PROVISIONAL_WORDS);
      u.done.push(...ready);
      this.commitSpeech(ready, from, now, speakerId, msg, false);
      u.at = now;
      words = words.slice(ready.length);
      from = now;
    }
    if (msg.final) {
      this.assembler.setInterim([]);
      if (words.length) this.commitSpeech(words, from, now, speakerId, msg, true);
    } else {
      this.assembler.setInterim(words.length ? [{ text: ` ${words.join(' ')}`, startMs: from, speakerId }] : []);
    }
  }

  /** Words heard from `from` to `now` become final: whose voice, then into the transcript. */
  commitSpeech(words, from, now, speakerId, msg, phrase) {
    let who = speakerId;
    let embedding = null;
    if (this.voices) {
      // Picked by hand a moment ago: that wins (and teaches the voice).
      const chosen = Number.isFinite(msg.chosenAt) && now - msg.chosenAt < 4000 && speakerId === msg.speakerId ? speakerId : null;
      try {
        const found = this.voices.assign(from - 300, now, { chosen, selected: speakerId });
        if (found.newVoice) {
          found.speakerId = createSpeaker(this.session).id;
          this.hub.broadcast(this.session.id, { type: 'speakers', speakers: this.session.speakers });
        }
        if (found.speakerId) who = found.speakerId;
        embedding = found.embedding;
      } catch (err) {
        console.warn(`[voices] ${err.message}`);
      }
      if (who !== this.session.currentSpeakerId) {
        this.session.currentSpeakerId = who;
        this.hub.broadcast(this.session.id, { type: 'voice', state: 'ready', speakerId: who });
      }
    }
    // Word by word, so a block can end after any sentence or word of the phrase.
    const step = (now - from) / words.length;
    const tokens = words.map((word, i) => ({ text: ` ${word}`, startMs: Math.round(from + i * step), endMs: Math.round(from + (i + 1) * step), speakerId: who }));
    const blocks = this.assembler.addFinal(tokens, { phrase });
    if (embedding && blocks.length) this.voices.learn(who, embedding, blocks.at(-1).id);
  }

  /** The speaker chosen in the browser, or else the current one: never a new automatic one. */
  validSpeaker(id) {
    const { speakers } = this.session;
    if (speakers.some((s) => s.id === id)) return id;
    if (speakers.some((s) => s.id === this.session.currentSpeakerId)) return this.session.currentSpeakerId;
    let fallback = speakers.find((s) => !s.isMe) || speakers[0];
    if (!fallback) {
      fallback = createSpeaker(this.session, 'Speaker 1');
      this.hub.broadcast(this.session.id, { type: 'speakers', speakers });
    }
    return fallback.id;
  }

  /** Loads the voice recognition (the first time it downloads the model) and says how it went. */
  startVoices() {
    const say = (state, message = '') => this.hub.broadcast(this.session.id, { type: 'voice', state, message });
    say('loading');
    this.hub
      .voiceEngine({ onDownload: () => say('downloading') })
      .then((engine) => {
        if (this.stopping) return;
        this.voices = new VoiceTracker(this.session, engine, this.sampleRate);
        say('ready');
      })
      .catch((err) => {
        console.warn(`[voices] ${err.message}`);
        say('off', err.message);
      });
  }

  onAudio(data) {
    if (this.engine === 'browser') {
      // Only used to recognize voices.
      if (!this.paused && !this.stopping) this.voices?.addAudio(Buffer.from(data), Date.now());
      return;
    }
    if (this.paused || this.stopping) return;
    const chunk = { buf: Buffer.from(data), at: Date.now() };
    if (this.client?.isOpen && !this.buffer.length) {
      this.forward(chunk);
      return;
    }
    this.buffer.push(chunk);
    this.bufferBytes += chunk.buf.length;
    const max = MAX_BUFFER_SECONDS * this.sampleRate * 2;
    while (this.bufferBytes > max && this.buffer.length) {
      this.bufferBytes -= this.buffer.shift().buf.length;
    }
  }

  flushBuffer() {
    while (this.buffer.length && this.client?.isOpen) {
      const chunk = this.buffer.shift();
      this.bufferBytes -= chunk.buf.length;
      this.forward(chunk);
    }
  }

  forward(chunk) {
    const audioMs = (this.sentBytes / 2 / this.sampleRate) * 1000;
    // A chunk arrives when its audio has just been captured, so it started
    // `chunkMs` earlier. Remember where provider audio time and wall-clock time
    // diverge (pauses, reconnects) to show tokens at their real clock time.
    const chunkMs = (chunk.buf.length / 2 / this.sampleRate) * 1000;
    const startedAt = chunk.at - chunkMs;
    const expected = this.clock.length ? this.toWallClock(audioMs) : null;
    if (expected === null || Math.abs(startedAt - expected) > 1000) {
      this.clock.push({ audioMs, wall: startedAt });
    }
    this.client.sendAudio(chunk.buf);
    this.sentBytes += chunk.buf.length;
    this.lastSentAt = Date.now();
  }

  toWallClock(audioMs) {
    for (let i = this.clock.length - 1; i >= 0; i -= 1) {
      const point = this.clock[i];
      if (audioMs >= point.audioMs) return Math.round(point.wall + (audioMs - point.audioMs));
    }
    const first = this.clock[0];
    return first ? Math.round(first.wall + (audioMs - first.audioMs)) : Date.now();
  }

  pause() {
    if (this.paused || this.stopping) return;
    this.paused = true;
    if (this.engine === 'browser') {
      this.assembler.setInterim([]);
      this.setState('paused');
      return;
    }
    this.client?.finalize(); // flush the words spoken just before the pause
    this.setState('paused');
    this.pauseTimer = setTimeout(() => {
      // Long pause: close the provider stream so it stops being billed.
      if (!this.paused || this.stopping || !this.client) return;
      this.idleClosed = true;
      const client = this.client;
      this.client = null;
      this.draining = client;
      client
        .finish()
        .catch(() => client.abort())
        .finally(() => {
          if (this.draining === client) this.draining = null;
        });
    }, PAUSE_DISCONNECT_MS);
  }

  resume() {
    if (!this.paused || this.stopping) return;
    this.paused = false;
    clearTimeout(this.pauseTimer);
    this.assembler.closeBlock(); // speech after a pause starts a new block
    if (this.engine === 'browser') {
      this.setState('live', { label: 'Browser' });
      return;
    }
    if (this.idleClosed && !this.client && !this.reconnectTimer) {
      this.idleClosed = false;
      this.setState('connecting');
      this.connect().catch((err) => {
        if (err.fatal) this.fail(err);
        else this.scheduleReconnect();
      });
      return;
    }
    this.setState(this.client?.isOpen ? 'live' : 'reconnecting');
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.setState('stopping');
    clearInterval(this.keepAliveTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.pauseTimer);
    this.flushBuffer();
    try {
      await this.client?.finish();
    } catch {
      this.client?.abort();
    }
    this.finishRecording();
  }

  async fail(err) {
    if (this.stopping) return;
    this.stopping = true;
    clearInterval(this.keepAliveTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.pauseTimer);
    this.client?.abort();
    this.hub.broadcast(this.session.id, { type: 'error', message: err.message, fatal: true });
    this.finishRecording();
  }

  finishRecording() {
    this.assembler.setInterim([]);
    this.assembler.closeBlock();
    if (this.recording) this.recording.endedAt = Date.now();
    this.hub.recorders.delete(this.session.id);
    this.hub.store.touch(this.session, { immediate: true })?.catch?.(() => {});
    this.hub.onTranscriptChange(this.session, { final: true });
    this.setState('idle');
  }
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
