// AudioWorklet: converts the microphone (and optional tab audio) into 16-bit
// mono PCM at the target sample rate, posted in ~100 ms chunks with a level.
class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const target = options.processorOptions?.targetRate || 16000;
    this.step = sampleRate / target; // input samples per output sample
    this.t = 0; // position of the next output sample, relative to the current input block
    this.last = 0; // last input sample of the previous block (for interpolation)
    this.chunk = new Int16Array(Math.round(target / 10));
    this.filled = 0;
    this.sumSquares = 0;
    this.count = 0;
    this.mono = new Float32Array(128);
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0]) return true;
    const n = input[0].length;
    if (this.mono.length < n) this.mono = new Float32Array(n);
    const mono = this.mono;
    for (let i = 0; i < n; i += 1) {
      let sum = 0;
      for (let c = 0; c < input.length; c += 1) sum += input[c][i];
      mono[i] = sum / input.length;
    }

    if (this.step === 1) {
      for (let i = 0; i < n; i += 1) this.push(mono[i]);
    } else {
      let t = this.t;
      while (t < n - 1) {
        const i = Math.floor(t);
        const frac = t - i;
        const s0 = i < 0 ? this.last : mono[i];
        const s1 = mono[i + 1];
        this.push(s0 + (s1 - s0) * frac);
        t += this.step;
      }
      this.t = t - n;
      this.last = mono[n - 1];
    }
    return true;
  }

  push(sample) {
    const s = Math.max(-1, Math.min(1, sample));
    this.chunk[this.filled] = s < 0 ? s * 0x8000 : s * 0x7fff;
    this.filled += 1;
    this.sumSquares += s * s;
    this.count += 1;
    if (this.filled === this.chunk.length) {
      const rms = Math.sqrt(this.sumSquares / Math.max(1, this.count));
      const buffer = this.chunk.buffer.slice(0);
      this.port.postMessage({ pcm: buffer, rms }, [buffer]);
      this.filled = 0;
      this.sumSquares = 0;
      this.count = 0;
    }
  }
}

registerProcessor('pcm-capture', PcmCapture);
