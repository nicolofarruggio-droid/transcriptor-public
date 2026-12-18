// A stand-in for the voice model: each "voice" is a tone, and its voiceprint
// says which pitch it is (so different pitches are different speakers).
export function tone(freq, seconds, rate = 16000, amp = 0.3) {
  const buf = Buffer.alloc(Math.round(seconds * rate) * 2);
  for (let i = 0; i < buf.length / 2; i += 1) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * amp * 32767), i * 2);
  return buf;
}

export const fakeVoiceEngine = {
  embed(samples, rate) {
    let crossings = 0;
    for (let i = 1; i < samples.length; i += 1) if ((samples[i - 1] < 0) !== (samples[i] < 0)) crossings += 1;
    const freq = (crossings / 2) * (rate / samples.length);
    // 16 pitch bins, 100 Hz apart: same pitch -> same vector.
    return Float32Array.from({ length: 16 }, (_, k) => Math.exp(-(((freq - 100 * (k + 1)) / 60) ** 2)));
  },
};
