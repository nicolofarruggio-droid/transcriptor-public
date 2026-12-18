// Voice recognition for «Transcription only»: tells speakers apart by their
// voice, on this computer, for free. The browser sends the audio it is
// listening to; at the end of each phrase a "voiceprint" (speaker embedding)
// of that stretch of audio is compared with the voices heard so far: the
// phrase goes to the most similar speaker, or to a new one.
//
// The model (NVIDIA TitaNet small, about 40 MB, via sherpa-onnx) is
// downloaded once into data/models the first time it is needed.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { config } from './config.js';

const require = createRequire(import.meta.url);

const MODEL_NAME = 'nemo_en_titanet_small.onnx';
const MODEL_URL = process.env.VOICE_MODEL_URL || `https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/${MODEL_NAME}`;
/** Similarity from which two stretches of speech are taken as the same voice. */
export const SAME_VOICE = Number(process.env.VOICE_MATCH) || 0.5;
/** Shorter speech is too little to recognize a new voice from. */
const MIN_VOICED_SECONDS = 1.0;
const KEEP_SECONDS = 90;
const FRAME = 320; // 20 ms at 16 kHz

let engine = null; // Promise<{embed(samples, sampleRate): Float32Array}>

/**
 * The speaker-embedding engine, loaded once (downloading the model the first
 * time). Rejects with a message for the user when it cannot run here.
 */
export function loadVoiceEngine({ onDownload = () => {} } = {}) {
  if (!engine) {
    engine = (async () => {
      let sherpa;
      try {
        sherpa = require('sherpa-onnx-node');
      } catch {
        throw new Error('the voice recognition component is not installed on this computer (run «npm install» again)');
      }
      const file = process.env.VOICE_MODEL_FILE || path.join(config.dataDir, 'models', MODEL_NAME);
      if (!fs.existsSync(file)) {
        onDownload();
        await download(MODEL_URL, file);
      }
      const extractor = new sherpa.SpeakerEmbeddingExtractor({ model: file, numThreads: 1, debug: 0 });
      return {
        embed(samples, sampleRate) {
          const stream = extractor.createStream();
          stream.acceptWaveform({ sampleRate, samples });
          stream.inputFinished();
          return extractor.compute(stream);
        },
      };
    })();
    engine.catch(() => {
      engine = null; // try again next time (e.g. no Internet for the download)
    });
  }
  return engine;
}

async function download(url, file) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new Error('cannot download the voice recognition model (an Internet connection is needed the first time)');
  }
  if (!res.ok) throw new Error(`voice model download failed (${res.status})`);
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length < 1_000_000) throw new Error('the downloaded voice model is not valid');
  const tmp = `${file}.${process.pid}.download`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const unit = (v) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};

/**
 * Voices of one session. Voiceprints are kept in session.voiceprints
 * ({speakerId: {v: number[], n: count}}) so they survive restarts.
 */
export class VoiceTracker {
  /**
   * @param {object} session
   * @param {{embed:(samples:Float32Array, sampleRate:number)=>Float32Array}} engine
   * @param {number} sampleRate of the PCM received
   */
  constructor(session, engine, sampleRate = 16000) {
    this.session = session;
    this.engine = engine;
    this.sampleRate = sampleRate;
    this.chunks = []; // {at, samples: Float32Array} (at = when the chunk ended)
    this.blockVoices = new Map(); // blockId -> embeddings of its phrases (this recording)
    session.voiceprints ||= {};
  }

  /** PCM s16le mono from the browser. */
  addAudio(buffer, at = Date.now()) {
    const samples = new Float32Array(buffer.length >> 1);
    for (let i = 0; i < samples.length; i += 1) samples[i] = buffer.readInt16LE(i * 2) / 32768;
    this.chunks.push({ at, samples });
    const oldest = at - KEEP_SECONDS * 1000;
    while (this.chunks.length && this.chunks[0].at < oldest) this.chunks.shift();
  }

  /** Audio heard between two moments (wall clock, ms). */
  audioBetween(from, to) {
    const parts = [];
    for (const chunk of this.chunks) {
      const start = chunk.at - (chunk.samples.length / this.sampleRate) * 1000;
      if (chunk.at < from || start > to) continue;
      const a = Math.max(0, Math.floor(((from - start) / 1000) * this.sampleRate));
      const b = Math.min(chunk.samples.length, Math.ceil(((to - start) / 1000) * this.sampleRate));
      if (b > a) parts.push(chunk.samples.subarray(a, b));
    }
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }

  /** Only the frames with speech in them (louder than the background). */
  voiced(samples) {
    const frames = [];
    for (let i = 0; i + FRAME <= samples.length; i += FRAME) {
      let sum = 0;
      for (let k = i; k < i + FRAME; k += 1) sum += samples[k] * samples[k];
      frames.push({ i, rms: Math.sqrt(sum / FRAME) });
    }
    if (!frames.length) return new Float32Array(0);
    const sorted = frames.map((f) => f.rms).sort((x, y) => x - y);
    const floor = sorted[Math.floor(sorted.length * 0.2)];
    const peak = sorted[Math.floor(sorted.length * 0.95)];
    // Louder than the background; if someone speaks without pauses, all of it.
    const threshold = Math.max(0.004, Math.min(floor * 3, peak * 0.25));
    const keep = frames.filter((f) => f.rms >= threshold);
    const out = new Float32Array(keep.length * FRAME);
    keep.forEach((f, n) => out.set(samples.subarray(f.i, f.i + FRAME), n * FRAME));
    return out;
  }

  /**
   * Whose voice is the phrase spoken between `from` and `to`?
   * @returns {{speakerId:string|null, similarity:number, embedding:number[]|null, voicedSeconds:number}}
   */
  identify(from, to) {
    const speech = this.voiced(this.audioBetween(from, to));
    const voicedSeconds = speech.length / this.sampleRate;
    if (voicedSeconds < 0.5) return { speakerId: null, similarity: 0, embedding: null, voicedSeconds };
    const embedding = Array.from(this.engine.embed(speech, this.sampleRate));
    let best = null;
    let similarity = -1;
    for (const [speakerId, print] of Object.entries(this.session.voiceprints)) {
      if (!this.session.speakers.some((s) => s.id === speakerId)) continue;
      const sim = cosine(embedding, print.v);
      if (sim > similarity) {
        similarity = sim;
        best = speakerId;
      }
    }
    return { speakerId: similarity >= SAME_VOICE ? best : null, similarity, embedding, voicedSeconds, closest: best };
  }

  /**
   * Who said the phrase heard between `from` and `to`:
   * - the speaker picked by hand just now (`chosen`), whose voice it then learns;
   * - else the speaker with the most similar voice;
   * - else, for a voice heard for the first time, a speaker that has no voice
   *   yet («Me» only when picked by hand), or a new speaker (newVoice).
   * @returns {{speakerId:string|null, newVoice:boolean, embedding:number[]|null}}
   */
  assign(from, to, { chosen = null, selected = null } = {}) {
    const result = this.identify(from, to);
    const { embedding } = result;
    if (chosen) return { speakerId: chosen, newVoice: false, embedding };
    if (result.speakerId) return { speakerId: result.speakerId, newVoice: false, embedding };
    if (!embedding || !VoiceTracker.enoughForNewVoice(result)) {
      // Too little speech to be sure: the closest voice, or who is selected.
      return { speakerId: result.closest || selected, newVoice: false, embedding: null };
    }
    const free = this.session.speakers.find((s) => !s.isMe && !this.hasVoice(s.id));
    if (free) return { speakerId: free.id, newVoice: false, embedding };
    return { speakerId: null, newVoice: true, embedding };
  }

  /** Is this enough speech to tell that a voice is new? */
  static enoughForNewVoice(result) {
    return result.voicedSeconds >= MIN_VOICED_SECONDS;
  }

  hasVoice(speakerId) {
    return Boolean(this.session.voiceprints[speakerId]);
  }

  /** Adds a phrase's voice to a speaker's voiceprint (running average). */
  learn(speakerId, embedding, blockId = null) {
    if (!embedding) return;
    const v = unit(embedding);
    const print = this.session.voiceprints[speakerId];
    if (!print) this.session.voiceprints[speakerId] = { v: round(v), n: 1 };
    else {
      const n = Math.min(print.n, 30); // recent speech weighs as much as old
      print.v = round(unit(print.v.map((x, i) => (x * n + v[i]) / (n + 1))));
      print.n += 1;
    }
    if (blockId) {
      const list = this.blockVoices.get(blockId) || [];
      list.push({ speakerId, v });
      this.blockVoices.set(blockId, list);
      if (this.blockVoices.size > 300) this.blockVoices.delete(this.blockVoices.keys().next().value);
    }
  }

  /** The user moved a block to another speaker: its voice moves too. */
  correct(blockId, speakerId) {
    for (const item of this.blockVoices.get(blockId) || []) {
      this.forget(item.speakerId, item.v);
      this.learn(speakerId, item.v);
      item.speakerId = speakerId;
    }
  }

  forget(speakerId, v) {
    const print = this.session.voiceprints[speakerId];
    if (!print) return;
    if (print.n <= 1) {
      delete this.session.voiceprints[speakerId];
      return;
    }
    const n = Math.min(print.n, 30);
    print.v = round(unit(print.v.map((x, i) => (x * n - v[i]) / (n - 1))));
    print.n -= 1;
  }
}

/** Two speakers were merged: so are their voices. */
export function mergeVoiceprints(session, fromId, intoId) {
  const prints = session.voiceprints || {};
  const from = prints[fromId];
  if (!from) return;
  const into = prints[intoId];
  if (!into) prints[intoId] = from;
  else {
    const total = from.n + into.n;
    prints[intoId] = { v: round(unit(into.v.map((x, i) => (x * into.n + from.v[i] * from.n) / total))), n: total };
  }
  delete prints[fromId];
}

function round(v) {
  return v.map((x) => Math.round(x * 1e5) / 1e5);
}
