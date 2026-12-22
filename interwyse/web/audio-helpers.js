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
    throw new Error('This browser cannot capture the call’s audio: use Chrome or Edge on a computer.');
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
    throw new Error('No audio shared: choose the call’s tab and turn on “Also share tab audio”.');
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
