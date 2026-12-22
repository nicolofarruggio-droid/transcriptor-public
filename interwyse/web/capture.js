// Audio for the live transcription, as 16 kHz PCM frames tagged with their stream:
//   0  the microphone (in person / call on speakers: everyone in the room;
//      call in headphones: only the user)
//   1  the call's audio (call in headphones: the tab or window of the call)
import { TARGET_RATE, boostVoices, captureCallAudio, micConstraints, microphoneError } from './audio-helpers.js';

export class Capture {
  /**
   * @param {object} handlers
   * @param {(frame:Uint8Array)=>void} handlers.onFrame  1 byte stream + PCM s16le
   * @param {(level:number)=>void} handlers.onLevel      0..1, the microphone
   * @param {()=>void} [handlers.onCallEnded]            the call sharing stopped
   */
  constructor(handlers) {
    this.h = handlers;
    this.streams = [];
    this.ctx = null;
    this.paused = false;
  }

  /** @param {'room'|'speakers'|'headphones'} mode */
  async start(mode) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('The microphone is not available: open Interwyse from http://localhost (or https) in Chrome or Edge.');
    let call = null;
    if (mode === 'headphones') {
      // The browser shows its sharing picker first, then the microphone prompt.
      call = await captureCallAudio();
      call.getAudioTracks()[0].addEventListener('ended', () => this.h.onCallEnded?.());
      this.streams.push(call);
    }
    let mic;
    try {
      // In headphones the microphone hears only the user: echo cancellation on.
      mic = await navigator.mediaDevices.getUserMedia({ audio: micConstraints({ echoCancellation: mode === 'headphones' }) });
    } catch (err) {
      this.stop();
      throw microphoneError(err);
    }
    this.streams.push(mic);

    let ctx;
    try {
      ctx = new AudioContext({ sampleRate: TARGET_RATE, latencyHint: 'interactive' });
      ctx.createMediaStreamSource(mic).disconnect();
    } catch {
      await ctx?.close().catch(() => {});
      ctx = new AudioContext({ latencyHint: 'interactive' });
    }
    this.ctx = ctx;
    await ctx.audioWorklet.addModule('/pcm-worklet.js');
    this.connect(mic, 0, true);
    if (call) this.connect(call, 1, false);
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  }

  connect(stream, index, measure) {
    const ctx = this.ctx;
    let tail = boostVoices(ctx, ctx.createMediaStreamSource(stream));
    if (ctx.sampleRate > TARGET_RATE) {
      for (let i = 0; i < 2; i += 1) {
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = TARGET_RATE * 0.45;
        tail.connect(lp);
        tail = lp;
      }
    }
    const node = new AudioWorkletNode(ctx, 'pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { targetRate: TARGET_RATE },
    });
    node.port.onmessage = (event) => {
      const { pcm, rms } = event.data;
      if (measure) this.h.onLevel(this.paused ? 0 : Math.min(1, Math.max(0, (20 * Math.log10(rms + 1e-8) + 60) / 50)));
      if (this.paused) return;
      const frame = new Uint8Array(1 + pcm.byteLength);
      frame[0] = index;
      frame.set(new Uint8Array(pcm), 1);
      this.h.onFrame(frame);
    };
    const mute = ctx.createGain();
    mute.gain.value = 0;
    tail.connect(node).connect(mute).connect(ctx.destination);
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  stop() {
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    for (const s of this.streams) s.getTracks().forEach((t) => t.stop());
    this.streams = [];
    this.h.onLevel(0);
  }
}
