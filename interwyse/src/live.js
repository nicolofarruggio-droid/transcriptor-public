// Live transcription through the Interwyse server. The app opens a WebSocket
// on /v1/live, signs in, starts a recording and sends the audio; the server
// sends it on to the transcription service (Soniox, with the server's own
// key), builds the transcript and sends it back, and takes the recorded time
// from the balance as it goes. The server keeps nothing of the conversation:
// sessions and transcripts are saved by the app, on the user's device.
//
// From the app:
//   {type:'auth', token}                       first message
//   {type:'start', sessionId, languages, speakers?, speakerMap?, mode, translating?, sampleRate?}
//      sessionId: the app's own id for the session (one recording at a time each);
//      speakers / speakerMap: those already in the session, so a new recording
//      continues with the same names
//      mode: 'room' (in person), 'speakers' (call on speakers): one stream;
//            'headphones' (call in headphones): two streams, the microphone
//            (always the user, “Me”) and the call audio (the others)
//   binary frames: 1 byte stream (0 = microphone/room, 1 = call) + PCM s16le mono
//   {type:'pause'} | {type:'resume'} | {type:'stop'}
// To the app:
//   ready, started, block, interim, speakers, balance, paused, resumed,
//   limit (the balance ran out: the recording stops), stopped, error
import { WebSocketServer } from 'ws';
import { billedSeconds, consume, getBalance, getOptions } from './entitlements.js';
import { TranscriptAssembler } from './transcript.js';
import { createSpeaker } from './speakers.js';
import { LANGUAGES } from './languages.js';

const METER_SECONDS = 10; // time is taken from the balance every 10 s of audio
const AUTH_TIMEOUT_MS = 10_000;
const KEEPALIVE_MS = 5_000;
const MODES = { room: ['room'], speakers: ['room'], headphones: ['me', 'call'] };

/**
 * @param {import('node:http').Server} server
 * @param {object} deps
 * @param {object} deps.db
 * @param {import('./auth.js').Auth} deps.auth
 * @param {{create:(opts:{languages:string[], sampleRate:number})=>object}|null} deps.stt
 *   makes a transcription client (SttClient); null when not configured
 * @param {()=>Date} [deps.clock]
 */
export function attachLive(server, deps) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  const recordings = new Map(); // sessionId -> Recording
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/v1/live') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => connection(ws, deps, recordings));
  });
  return { wss, recordings, close: () => wss.close() };
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function connection(ws, deps, recordings) {
  let user = null;
  let recording = null;
  const authTimer = setTimeout(() => {
    if (!user) ws.close(4001, 'auth');
  }, AUTH_TIMEOUT_MS);

  const fail = (code, message) => send(ws, { type: 'error', code, message });

  ws.on('message', async (data, isBinary) => {
    if (isBinary) {
      recording?.audio(data);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    try {
      if (!user) {
        if (msg.type !== 'auth') return;
        user = await deps.auth.userFor(msg.token);
        clearTimeout(authTimer);
        if (!user) {
          fail('auth', 'Please sign in again.');
          ws.close(4001, 'auth');
          return;
        }
        send(ws, { type: 'ready' });
        return;
      }
      if (msg.type === 'start') {
        if (recording && !recording.done) return fail('busy', 'A recording is already running on this connection.');
        recording = await startRecording(ws, deps, recordings, user, msg);
      } else if (msg.type === 'pause') recording?.pause();
      else if (msg.type === 'resume') recording?.resume();
      else if (msg.type === 'stop') await recording?.stop();
    } catch (err) {
      send(ws, { type: 'error', code: err.code || 'server', message: err.message || 'Server error.', ...(err.paywall ? { paywall: err.paywall } : {}) });
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    recording?.stop({ abort: true }).catch(() => {});
  });
}

class LiveError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function startRecording(ws, deps, recordings, user, msg) {
  const { db, stt } = deps;
  const clock = deps.clock || (() => new Date());
  const streams = MODES[msg.mode];
  if (!streams) throw new LiveError('mode', 'Invalid mode.');
  if (!stt) throw new LiveError('stt', 'Transcription is not available right now.');
  const session = sessionFrom(msg);
  const key = `${user.id}:${session.id}`;
  if (recordings.has(key)) throw new LiveError('busy', 'This session is already recording.');
  const translating = Boolean(msg.translating);
  if (translating && !(await getOptions(db, user.id)).translation) {
    throw new LiveError('translation', 'Simultaneous translation is not included in your plan: turn it on in the plan options.');
  }
  const balance = await getBalance(db, user.id, clock());
  if (balance.left.seconds < 1) {
    const paywall = balance.access.paywall;
    throw Object.assign(new LiveError('no_balance', paywall?.message || 'You have no recording hours left.'), { paywall });
  }

  const rec = new Recording({ ws, deps, recordings, key, user, session, streams, translating, sampleRate: Number(msg.sampleRate) || 16000, clock });
  recordings.set(key, rec);
  try {
    await rec.start();
  } catch (err) {
    recordings.delete(key);
    rec.done = true;
    throw new LiveError('stt', err.message || 'The transcription service is not responding.');
  }
  send(ws, { type: 'started', sessionId: session.id, streams, translating, left: balance.left, speakers: session.speakers, speakerMap: session.speakerMap });
  return rec;
}

/** The session as the app has it (only what the recording needs), checked. */
function sessionFrom(msg) {
  const id = String(msg.sessionId || '').slice(0, 80);
  if (!id) throw new LiveError('session', 'No session given.');
  const languages = [...new Set((Array.isArray(msg.languages) ? msg.languages : []).map(String))].filter((l) => LANGUAGES.includes(l));
  if (!languages.length) throw new LiveError('session', 'Choose at least one language.');
  const speakers = (Array.isArray(msg.speakers) ? msg.speakers : [])
    .slice(0, 50)
    .filter((s) => s && typeof s.id === 'string')
    .map((s) => ({ id: s.id.slice(0, 80), name: String(s.name || 'Speaker').slice(0, 80), color: String(s.color || '#64748b').slice(0, 20), isMe: Boolean(s.isMe) }));
  const speakerMap = {};
  if (msg.speakerMap && typeof msg.speakerMap === 'object') {
    for (const [label, id] of Object.entries(msg.speakerMap).slice(0, 100)) {
      if (speakers.some((s) => s.id === id)) speakerMap[String(label).slice(0, 40)] = id;
    }
  }
  return { id, languages, speakers, speakerMap, blocks: [] };
}

class Recording {
  constructor({ ws, deps, recordings, key, user, session, streams, translating, sampleRate, clock }) {
    Object.assign(this, { ws, deps, recordings, key, user, session, streams, translating, sampleRate, clock });
    this.clients = new Map(); // stream -> transcription client
    this.interim = new Map(); // stream -> interim tokens
    this.bytes = 0; // audio of the main stream (the recording time)
    this.billed = 0; // seconds of recording already taken from the balance
    this.metering = Promise.resolve();
    this.paused = false;
    this.done = false;
    this.startedAt = clock().getTime();

    if (streams.includes('me') && !session.speakers.some((s) => s.isMe)) createSpeaker(session, 'Me', { isMe: true });
    this.me = session.speakers.find((s) => s.isMe) || null;
    this.assembler = new TranscriptAssembler(session, {
      toWallClock: (ms) => this.startedAt + ms,
      // Sent to the app, which saves them on the device.
      onBlock: (block) => send(ws, { type: 'block', block }),
      onInterim: (segments) => send(ws, { type: 'interim', segments }),
      onSpeakers: (speakers) => send(ws, { type: 'speakers', speakers, speakerMap: session.speakerMap }),
    });
  }

  async start() {
    for (const stream of this.streams) {
      const client = this.deps.stt.create({ languages: this.session.languages, sampleRate: this.sampleRate });
      client.on('final', (tokens) => this.onTokens(stream, tokens, true));
      client.on('interim', (tokens) => this.onTokens(stream, tokens, false));
      client.on('error', (err) => {
        if (this.done) return;
        send(this.ws, { type: 'error', code: 'stt', message: err.message });
        this.stop({ abort: true }).catch(() => {});
      });
      this.clients.set(stream, client);
    }
    await Promise.all([...this.clients.values()].map((c) => c.connect()));
    this.keepAlive = setInterval(() => {
      if (this.paused) for (const c of this.clients.values()) c.keepAlive?.();
    }, KEEPALIVE_MS);
  }

  /** Tokens of a stream, with who said them: the microphone in headphones is always “Me”. */
  label(stream, tokens) {
    return tokens.map((t) => {
      if (stream === 'me') return { ...t, speakerId: this.me.id };
      if (stream === 'call') return { ...t, speaker: `call-${t.speaker ?? 1}` };
      return t;
    });
  }

  onTokens(stream, tokens, final) {
    if (this.done && !this.finishing) return;
    const labeled = this.label(stream, tokens);
    if (final) this.assembler.addFinal(labeled);
    else {
      this.interim.set(stream, labeled);
      const all = [...this.interim.values()].flat().sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
      this.assembler.setInterim(all);
    }
  }

  audio(frame) {
    if (this.done || this.paused || frame.length < 2) return;
    const index = frame[0];
    const stream = this.streams[index];
    if (!stream) return;
    const pcm = frame.subarray(1);
    this.clients.get(stream)?.sendAudio(pcm);
    if (index !== 0) return; // the time recorded is the main stream's
    this.bytes += pcm.length;
    const seconds = this.bytes / 2 / this.sampleRate;
    if (seconds - this.billed >= METER_SECONDS) this.meter(METER_SECONDS);
  }

  /** Takes recorded time from the balance; stops when it runs out. */
  meter(seconds) {
    this.billed += seconds;
    this.metering = this.metering.then(async () => {
      try {
        const asked = billedSeconds(seconds, { translating: this.translating });
        const { granted, left } = await consume(this.deps.db, this.user.id, 'seconds', asked, this.clock());
        send(this.ws, { type: 'balance', left: { seconds: left } });
        if (granted < asked && !this.done) {
          // Why it stopped, and what to offer: the subscription (trial over) or a pack.
          const { access } = await getBalance(this.deps.db, this.user.id, this.clock());
          const paywall = access.paywall;
          send(this.ws, { type: 'limit', message: `The recording has stopped. ${paywall?.message || ''}`.trim(), paywall });
          this.stop().catch(() => {});
        }
      } catch (err) {
        console.error('[live] usage', err.message);
      }
    });
    return this.metering;
  }

  pause() {
    if (this.done || this.paused) return;
    this.paused = true;
    for (const c of this.clients.values()) c.finalize?.();
    send(this.ws, { type: 'paused' });
  }

  resume() {
    if (this.done || !this.paused) return;
    this.paused = false;
    send(this.ws, { type: 'resumed' });
  }

  /** Ends the recording: the last words are written, the rest of the time is counted. */
  async stop({ abort = false } = {}) {
    if (this.done) return;
    this.done = true;
    this.finishing = !abort;
    clearInterval(this.keepAlive);
    await Promise.all(
      [...this.clients.values()].map((c) => (abort ? c.abort() : c.finish?.().catch(() => c.abort()))),
    );
    this.finishing = false;
    this.assembler.setInterim([]);
    // The seconds not counted yet (rounded up).
    const rest = Math.ceil(this.bytes / 2 / this.sampleRate - this.billed);
    if (rest > 0) await this.meter(rest);
    await this.metering.catch(() => {});
    this.recordings.delete(this.key);
    const balance = await getBalance(this.deps.db, this.user.id, this.clock()).catch(() => null);
    send(this.ws, { type: 'stopped', recordedSeconds: Math.round(this.bytes / 2 / this.sampleRate), left: balance?.left });
  }
}
