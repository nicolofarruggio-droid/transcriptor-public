// Voice recognition for «Transcription only», with a stand-in model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VoiceTracker, cosine, mergeVoiceprints } from '../../server/voices.js';
import { fakeVoiceEngine, tone } from '../helpers/voices.js';

function session() {
  return {
    speakers: [
      { id: 'a', name: 'Speaker 1', isMe: false },
      { id: 'me', name: 'Me', isMe: true },
    ],
  };
}

/** Plays a tone ending now and asks who it was. */
function say(tracker, freq, seconds, at, opts) {
  tracker.addAudio(tone(freq, seconds), at);
  return tracker.assign(at - seconds * 1000, at, opts);
}

test('each new voice gets its own speaker, the same voice is recognized again', () => {
  const s = session();
  const t = new VoiceTracker(s, fakeVoiceEngine);
  let now = 1_000_000;
  // First voice: the speaker without a voice yet (never «Me» unless picked).
  const first = say(t, 200, 1.5, (now += 2000));
  assert.deepEqual([first.speakerId, first.newVoice], ['a', false]);
  t.learn(first.speakerId, first.embedding);
  // Another voice: a new speaker is needed.
  const second = say(t, 700, 1.5, (now += 2000));
  assert.equal(second.newVoice, true);
  s.speakers.push({ id: 'b', name: 'Speaker 2' });
  t.learn('b', second.embedding);
  // Back to the first, then the second.
  assert.equal(say(t, 200, 1.2, (now += 2000)).speakerId, 'a');
  assert.equal(say(t, 700, 1.2, (now += 2000)).speakerId, 'b');
  // Too short to be sure: the closest voice, never a new speaker.
  const short = say(t, 1300, 0.6, (now += 2000));
  assert.equal(short.newVoice, false);
  assert.equal(short.embedding, null);
  // Picked by hand: that wins, and it is how «Me» learns its voice.
  const mine = say(t, 1300, 1.5, (now += 2000), { chosen: 'me' });
  assert.equal(mine.speakerId, 'me');
  t.learn('me', mine.embedding);
  assert.equal(say(t, 1300, 1.5, (now += 2000)).speakerId, 'me');
  // Silence is not a voice.
  const quiet = t.assign(now + 100, now + 1500, { selected: 'a' });
  assert.deepEqual([quiet.speakerId, quiet.newVoice], ['a', false]);
});

test('corrections and merges move the voices too', () => {
  const s = session();
  s.speakers.push({ id: 'b', name: 'Speaker 2' });
  const t = new VoiceTracker(s, fakeVoiceEngine);
  const high = say(t, 900, 1.5, 5000);
  t.learn('a', high.embedding, 'blk1'); // wrongly given to «a»
  t.correct('blk1', 'b');
  assert.equal(s.voiceprints.a, undefined);
  assert.ok(cosine(s.voiceprints.b.v, high.embedding) > 0.99);
  assert.equal(say(t, 900, 1.5, 9000).speakerId, 'b');

  const low = say(t, 300, 1.5, 12000);
  t.learn('a', low.embedding);
  mergeVoiceprints(s, 'b', 'a');
  assert.deepEqual(Object.keys(s.voiceprints), ['a']);
  assert.equal(s.voiceprints.a.n, 2);
});

test('only the last 90 seconds of audio are kept', () => {
  const t = new VoiceTracker(session(), fakeVoiceEngine);
  for (let i = 0; i < 200; i += 1) t.addAudio(tone(200, 1), i * 1000);
  assert.ok(t.chunks.length <= 91);
  assert.equal(t.audioBetween(199_000 - 500, 199_000).length, 8000);
});
