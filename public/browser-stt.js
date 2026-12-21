// Free speech recognition for «Transcription only» sessions: the browser's own
// speech service (Web Speech API), with no API key and no cost. Chrome sends
// the audio to Google, Edge to Microsoft, Safari to Apple.
//
// Where the conversation happens:
//   room        in person: the microphone hears everyone in the room
//   speakers    a call played through the speakers: the microphone, without
//               echo cancellation so the other voices are not removed
//   headphones  a call in headphones: the microphone mixed with the call's tab
//               or system audio (needs a browser that accepts an audio track)
import { boostVoices, captureCallAudio, micConstraints, microphoneError } from './audio.js';

export const SPEECH_LANGS = { it: 'it-IT', en: 'en-GB', fr: 'fr-FR', es: 'es-ES', de: 'de-DE' };

const Recognition = () => globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;

export function speechSupported() {
  return Boolean(Recognition());
}

let trackSupport;
/**
 * Whether recognition can listen to an audio track we choose instead of the
 * default microphone (Chrome and Edge 135+). Those versions reject any argument
 * that is not a track, which is how they are told apart.
 */
export function acceptsAudioTrack() {
  if (trackSupport !== undefined) return trackSupport;
  trackSupport = false;
  const SR = Recognition();
  // Only Chromium has this option; elsewhere the probe would start listening.
  if (!SR || !navigator.userAgentData) return trackSupport;
  const probe = new SR();
  try {
    probe.start({});
    probe.abort(); // older version: the argument was ignored and it started
  } catch (err) {
    trackSupport = err?.name === 'TypeError';
  }
  return trackSupport;
}

const FATAL_ERRORS = {
  'not-allowed': 'The browser does not allow speech recognition: allow the microphone for this site.',
  'service-not-allowed': 'The browser’s speech recognition is not available (in Safari, turn on Siri and Dictation in Settings).',
  'audio-capture': 'Speech recognition is receiving no audio: check the microphone.',
  'language-not-supported': 'This browser’s speech recognition does not support the chosen language.',
};
// The browser ends recognition runs on its own (silence, time limits, network
// hiccups): every moment without a run is speech lost, so a new run starts at
// once, and never more than a second later even after many failures.
const RESTART_DELAYS_MS = [0, 0, 150, 400, 1000];
const QUICK_ENDS = 5; // runs ending within a second each, in a row, before slowing down

/**
 * Timers that keep their time in a background tab: while you use other apps
 * the browser slows the page's own timers down, up to once a minute.
 */
const backgroundTimers = (() => {
  let worker = null;
  let next = 1;
  const callbacks = new Map();
  try {
    const src = 'onmessage=(e)=>{const{id,ms}=e.data;setTimeout(()=>postMessage(id),ms)}';
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    worker.onmessage = (e) => {
      const fn = callbacks.get(e.data);
      callbacks.delete(e.data);
      fn?.();
    };
  } catch {
    worker = null;
  }
  return {
    set(fn, ms) {
      if (!worker) return setTimeout(fn, ms);
      const id = next;
      next += 1;
      callbacks.set(id, fn);
      worker.postMessage({ id, ms });
      return { id };
    },
    clear(handle) {
      if (handle == null) return;
      if (typeof handle === 'object') callbacks.delete(handle.id);
      else clearTimeout(handle);
    },
  };
})();
const LEAD_MS = 600; // a phrase is reported a moment after it starts
export const PCM_RATE = 16000; // audio sent to the server to recognize voices

export class BrowserTranscriber {
  /**
   * @param {object} handlers
   * @param {(r:{id:number, final:boolean, text:string, startedAt:number})=>void} handlers.onText
   *   the phrase being spoken (final=false, repeated as it grows) and then its final text
   * @param {(level:number)=>void} handlers.onLevel  0..1
   * @param {(message:string, fatal:boolean)=>void} handlers.onError
   * @param {()=>void} [handlers.onCallAudioEnded]
   * @param {(pcm:ArrayBuffer)=>void} [handlers.onPcm] the audio heard, 16-bit mono at PCM_RATE
   *   (to recognize voices); when set, the audio is opened in every browser
   */
  constructor(handlers) {
    this.h = handlers;
    this.streams = [];
    this.ctx = null;
    this.track = null;
    this.rec = null;
    this.lang = 'it';
    this.active = false;
    this.paused = false;
    this.utterance = null; // {id, startedAt, text}
    this.nextId = 1;
    this.finals = new Set();
    this.failures = 0;
    this.warned = false;
    this.heard = false;
    this.runFailed = false;
    this.spawnedAt = 0;
    this.restartTimer = null;
    this.levelTimer = null;
    this.pulseTimer = null;
  }

  /**
   * Opens the audio (the browser may ask for permissions) and starts listening.
   * Resolves to false, with nothing left open, when `stillWanted()` says the
   * start was cancelled meanwhile.
   * @param {{lang:string, source:'room'|'speakers'|'headphones', stillWanted?:()=>boolean}} opts
   */
  async start({ lang, source, stillWanted = () => true }) {
    if (!Recognition()) {
      throw new Error('This browser has no free speech recognition: open Transcriptor in Chrome or Edge.');
    }
    this.lang = lang;
    const ownTrack = acceptsAudioTrack();
    if (!ownTrack && source === 'headphones') {
      throw new Error('Transcribing a call on headphones needs an up-to-date Chrome or Edge. With this browser choose «Call on speakers» or «In person».');
    }
    if (ownTrack || this.h.onPcm) await this.openAudio(source);
    // Without track support the recognition listens to the default microphone on its own.
    if (!ownTrack) this.track = null;
    if (!stillWanted()) {
      this.stop();
      return false;
    }
    this.active = true;
    this.spawn();
    return true;
  }

  async openAudio(source) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('The microphone is not available: open the app from http://localhost (or https) in Chrome or Edge.');
    }
    let display = null;
    if (source === 'headphones') {
      // The browser shows its sharing picker first, then the microphone prompt.
      display = await captureCallAudio();
      display.getAudioTracks()[0].addEventListener('ended', () => this.h.onCallAudioEnded?.());
      this.streams.push(display);
    }
    let mic;
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        // In headphones the microphone hears only you. On speakers or in a room
        // it must keep every voice, so no echo cancellation (and no noise suppression).
        audio: micConstraints({ echoCancellation: source === 'headphones' }),
      });
    } catch (err) {
      this.release();
      throw microphoneError(err);
    }
    this.streams.push(mic);

    const ctx = new AudioContext();
    this.ctx = ctx;
    const mix = ctx.createGain();
    ctx.createMediaStreamSource(mic).connect(mix);
    if (display) ctx.createMediaStreamSource(display).connect(mix);
    // The recognizer hears every voice at a similar loudness (you and the call in one track).
    const out = ctx.createMediaStreamDestination();
    boostVoices(ctx, mix).connect(out);
    this.track = out.stream.getAudioTracks()[0];
    // Level meter (nothing is played back).
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const mute = ctx.createGain();
    mute.gain.value = 0;
    mix.connect(analyser).connect(mute).connect(ctx.destination);
    if (this.h.onPcm) await this.openPcm(ctx, mix);
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const samples = new Float32Array(analyser.fftSize);
    this.levelTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      const rms = Math.sqrt(sum / samples.length);
      this.h.onLevel(this.paused ? 0 : Math.min(1, Math.max(0, (20 * Math.log10(rms + 1e-8) + 60) / 50)));
    }, 100);
  }

  /** The audio as 16 kHz PCM, for the voice recognition (it never stops the transcription). */
  async openPcm(ctx, mix) {
    try {
      await ctx.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url));
      let tail = mix;
      if (ctx.sampleRate > PCM_RATE) {
        // Anti-aliasing before the worklet's downsampling.
        for (let i = 0; i < 2; i += 1) {
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = PCM_RATE * 0.45;
          lp.Q.value = 0.707;
          tail.connect(lp);
          tail = lp;
        }
      }
      const node = new AudioWorkletNode(ctx, 'pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: { targetRate: PCM_RATE },
      });
      node.port.onmessage = (event) => {
        if (!this.paused && this.active) this.h.onPcm(event.data.pcm);
      };
      const mute = ctx.createGain();
      mute.gain.value = 0;
      tail.connect(node).connect(mute).connect(ctx.destination);
    } catch (err) {
      console.warn('Audio for voice recognition not available', err);
    }
  }

  /** Starts a recognition run; the browser ends runs on its own, so they are chained. */
  spawn() {
    backgroundTimers.clear(this.restartTimer);
    this.restartTimer = null;
    if (!this.active || this.paused || this.rec) return;
    const SR = Recognition();
    const rec = new SR();
    rec.lang = SPEECH_LANGS[this.lang] || this.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (event) => rec === this.rec && this.onResult(event);
    rec.onerror = (event) => rec === this.rec && this.onRunError(event.error);
    rec.onend = () => rec === this.rec && this.onRunEnd();
    this.rec = rec;
    this.finals = new Set();
    this.heard = false;
    this.runFailed = false;
    this.spawnedAt = Date.now();
    try {
      if (this.track) rec.start(this.track);
      else rec.start();
    } catch {
      this.rec = null;
      this.failures += 1;
      this.scheduleRestart();
    }
  }

  onResult(event) {
    this.heard = true;
    this.failures = 0;
    this.pulse();
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      const text = (result[0]?.transcript || '').trim();
      if (result.isFinal) {
        if (this.finals.has(i)) continue;
        this.finals.add(i);
        this.emit(true, text);
      } else if (text) {
        interim += `${interim ? ' ' : ''}${text}`;
      }
    }
    if (interim || this.utterance) this.emit(false, interim);
  }

  emit(final, text) {
    if (!this.utterance) {
      if (!text) return;
      this.utterance = { id: this.nextId, startedAt: Date.now() - LEAD_MS, text: '' };
      this.nextId += 1;
    }
    const u = this.utterance;
    if (!final && text === u.text) return;
    u.text = text;
    this.h.onText({ id: u.id, final, text, startedAt: u.startedAt });
    if (final) this.utterance = null;
  }

  /** The words heard but not finalized yet become final (before a pause, a stop or a language change). */
  flush() {
    if (this.utterance) this.emit(true, this.utterance.text);
  }

  onRunError(code) {
    if (code === 'no-speech' || code === 'aborted') return; // the run ends and restarts
    if (FATAL_ERRORS[code]) {
      this.active = false;
      this.h.onError(FATAL_ERRORS[code], true);
      return;
    }
    // network and other temporary problems: the run ends and restarts after a delay
    this.runFailed = true;
    this.failures += 1;
    if (this.failures >= 3 && !this.warned) {
      this.warned = true;
      this.h.onError('The browser’s speech recognition is not responding (it needs an Internet connection): retrying…', false);
    }
  }

  onRunEnd() {
    this.rec = null;
    this.flush();
    // A run that ends at once without hearing anything counts as a failure, to avoid a tight loop.
    if (!this.heard && !this.runFailed && Date.now() - this.spawnedAt < 1000) this.failures += 1;
    this.scheduleRestart();
  }

  scheduleRestart() {
    if (this.restartTimer || !this.active || this.paused) return;
    // Quick ends are only slowed down when they keep happening (no tight loop).
    const failures = this.failures < QUICK_ENDS ? Math.min(this.failures, 1) : this.failures - QUICK_ENDS + 2;
    const delay = RESTART_DELAYS_MS[Math.min(failures, RESTART_DELAYS_MS.length - 1)];
    if (delay === 0) {
      this.spawn(); // right away: no timer, which a background tab could hold back
      return;
    }
    this.restartTimer = backgroundTimers.set(() => {
      this.restartTimer = null;
      this.spawn();
    }, delay);
  }

  /** Ends the current run now, keeping what was heard. */
  endRun() {
    backgroundTimers.clear(this.restartTimer);
    this.restartTimer = null;
    const rec = this.rec;
    this.rec = null;
    this.flush();
    if (!rec) return;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      rec.abort();
    } catch {
      // already ended
    }
  }

  /** The browser recognizes one language at a time. */
  setLang(lang) {
    if (lang === this.lang) return;
    this.lang = lang;
    if (!this.active) return;
    this.endRun();
    this.failures = 0;
    // Give the browser a moment to close the previous run.
    this.restartTimer = backgroundTimers.set(() => {
      this.restartTimer = null;
      this.spawn();
    }, 150);
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.endRun();
    this.h.onLevel(0);
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.failures = 0;
    this.scheduleRestart();
  }

  stop() {
    this.active = false;
    this.endRun();
    clearInterval(this.levelTimer);
    clearTimeout(this.pulseTimer);
    this.release();
    this.h.onLevel(0);
  }

  release() {
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    for (const stream of this.streams) stream.getTracks().forEach((t) => t.stop());
    this.streams = [];
    this.track = null;
  }

  /** Without our own audio track there is no level to measure: show activity instead. */
  pulse() {
    if (this.ctx) return;
    this.h.onLevel(0.6);
    clearTimeout(this.pulseTimer);
    this.pulseTimer = setTimeout(() => this.h.onLevel(0.05), 300);
  }
}
