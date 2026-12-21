// Audio capture: microphone, optionally mixed with the audio of a browser tab
// or window (to transcribe the other people in a video call).
/**
 * Every voice at a similar loudness: quiet, distant and low voices are lifted,
 * loud and near ones held back, so speech recognition hears them all. A gentle
 * high-pass removes rumble first; a final limiter keeps peaks from clipping.
 * Returns the node to take the boosted audio from.
 * @param {BaseAudioContext} ctx
 * @param {AudioNode} input
 */
export function boostVoices(ctx, input) {
  const highpass = ctx.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = 70;
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -50;
  compressor.knee.value = 20;
  compressor.ratio.value = 8;
  compressor.attack.value = 0.005;
  compressor.release.value = 0.3;
  const makeup = ctx.createGain();
  makeup.gain.value = 4; // about +12 dB, after the compressor has evened things out
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.1;
  input.connect(highpass).connect(compressor).connect(makeup).connect(limiter);
  return limiter;
}

/** Microphone settings that keep every voice: no noise suppression, which removes quiet and distant voices. */
export function micConstraints({ echoCancellation }) {
  return { channelCount: 1, echoCancellation, noiseSuppression: false, autoGainControl: true };
}

export const TARGET_RATE = 16000;

/**
 * Asks the user to share the call's tab, window or screen with its audio.
 * Returns the stream (video disabled), or throws an Error with a message for the user.
 */
export async function captureCallAudio() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('This browser cannot capture the call audio: use Chrome or Edge on a computer.');
  }
  const display = await navigator.mediaDevices
    .getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
    })
    .catch((err) => {
      throw new Error(err.name === 'NotAllowedError' ? 'Sharing cancelled.' : `Sharing failed: ${err.message}`);
    });
  if (!display.getAudioTracks().length) {
    display.getTracks().forEach((t) => t.stop());
    throw new Error('No audio shared: pick the call tab and turn on «Also share tab audio».');
  }
  // Video is not needed: keep the track (stopping it can end the capture) but disable it.
  display.getVideoTracks().forEach((t) => {
    t.enabled = false;
  });
  return display;
}

/** A message for the user when the microphone cannot be opened. */
export function microphoneError(err) {
  if (err.name === 'NotAllowedError') return new Error('Microphone permission denied: allow it in the browser settings.');
  if (err.name === 'NotFoundError') return new Error('No microphone found.');
  return new Error(`Microphone not available: ${err.message}`);
}

export class AudioCapture {
  /**
   * @param {{onData:(pcm:ArrayBuffer)=>void, onLevel:(level:number)=>void, onTabAudioEnded?:()=>void}} handlers
   */
  constructor(handlers) {
    this.handlers = handlers;
    this.streams = [];
    this.ctx = null;
    this.node = null;
  }

  /**
   * @param {{withTabAudio:boolean, generated?:boolean}} opts  generated: the offline
   *   demo, which sends audio made in the browser instead of opening the microphone
   */
  async start({ withTabAudio, generated = false }) {
    if (generated) {
      await this.startGenerated();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('The microphone is not available: open the app from http://localhost (or https) in Chrome, Edge or Firefox.');
    }

    let display = null;
    if (withTabAudio) {
      // Ask for the tab first: the browser shows its picker, then the microphone prompt.
      display = await captureCallAudio();
      display.getAudioTracks()[0].addEventListener('ended', () => this.handlers.onTabAudioEnded?.());
      this.streams.push(display);
    }

    let mic;
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        // With tab audio the other voices arrive from the tab, so cancel their
        // echo in the microphone. Without it, the microphone must hear the room.
        audio: micConstraints({ echoCancellation: withTabAudio }),
      });
    } catch (err) {
      this.stop();
      throw microphoneError(err);
    }
    this.streams.push(mic);

    await this.buildGraph(mic, display);
  }

  /**
   * The offline demo: a quiet tone whose loudness rises and falls like speech,
   * generated in the browser and never played. It goes through the same
   * worklet as the microphone, so the server receives real-time audio and the
   * level meter moves; the demo's speech-to-text stand-in replays its script.
   */
  async startGenerated() {
    const ctx = new AudioContext({ sampleRate: TARGET_RATE, latencyHint: 'interactive' });
    this.ctx = ctx;
    const voice = ctx.createOscillator();
    voice.frequency.value = 170;
    const loudness = ctx.createGain();
    loudness.gain.value = 0.12;
    const syllables = ctx.createOscillator(); // about four syllables a second
    syllables.frequency.value = 4;
    const depth = ctx.createGain();
    depth.gain.value = 0.1;
    syllables.connect(depth).connect(loudness.gain);
    voice.connect(loudness);
    voice.start();
    syllables.start();
    await this.attachWorklet(ctx, loudness);
  }

  async buildGraph(mic, display) {
    // Prefer a 16 kHz context: the browser resamples with proper filtering.
    let ctx;
    let sources;
    try {
      ctx = new AudioContext({ sampleRate: TARGET_RATE, latencyHint: 'interactive' });
      sources = [ctx.createMediaStreamSource(mic), display && ctx.createMediaStreamSource(display)].filter(Boolean);
    } catch {
      // Some browsers cannot connect a media stream to a context at another rate.
      await ctx?.close().catch(() => {});
      ctx = new AudioContext({ latencyHint: 'interactive' });
      sources = [ctx.createMediaStreamSource(mic), display && ctx.createMediaStreamSource(display)].filter(Boolean);
    }
    this.ctx = ctx;
    const mix = ctx.createGain();
    for (const source of sources) source.connect(mix);
    await this.attachWorklet(ctx, mix);
  }

  /** Converts the audio of `input` to 16 kHz PCM chunks, handed to onData. */
  async attachWorklet(ctx, input) {
    await ctx.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url));
    let tail = boostVoices(ctx, input);
    if (ctx.sampleRate > TARGET_RATE) {
      // Anti-aliasing before the worklet's downsampling.
      for (let i = 0; i < 2; i += 1) {
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = TARGET_RATE * 0.45;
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
      channelInterpretation: 'speakers',
      processorOptions: { targetRate: TARGET_RATE },
    });
    node.port.onmessage = (event) => {
      const { pcm, rms } = event.data;
      this.handlers.onData(pcm);
      this.handlers.onLevel(Math.min(1, Math.max(0, (20 * Math.log10(rms + 1e-8) + 60) / 50)));
    };
    tail.connect(node);
    // Keep the graph running without playing anything back.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);
    this.node = node;
    if (ctx.state === 'suspended') await ctx.resume();
  }

  stop() {
    try {
      this.node?.port.close();
      this.node?.disconnect();
    } catch {
      // ignore
    }
    this.node = null;
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    for (const stream of this.streams) stream.getTracks().forEach((t) => t.stop());
    this.streams = [];
    this.handlers.onLevel(0);
  }
}
