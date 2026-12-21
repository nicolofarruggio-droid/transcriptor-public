// The free browser recognizer of «Transcription only», with a fake Web Speech
// API: phrases, restarts, pending words, language changes and errors.
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

class FakeRecognition {
  static instances = [];

  constructor() {
    this.running = false;
    this.results = [];
    FakeRecognition.instances.push(this);
  }

  start(track) {
    if (this.running) throw new Error('already started');
    this.running = true;
    this.track = track;
  }

  abort() {
    this.running = false;
  }

  stop() {
    this.running = false;
  }

  say(text, isFinal) {
    let index = this.results.length;
    if (index && !this.results[index - 1].isFinal) index -= 1;
    this.results[index] = Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal });
    this.onresult?.({ resultIndex: index, results: this.results });
  }

  end() {
    this.running = false;
    this.onend?.();
  }

  fail(code) {
    this.onerror?.({ error: code });
  }
}

globalThis.SpeechRecognition = FakeRecognition;
const { BrowserTranscriber, acceptsAudioTrack, speechSupported } = await import('../../public/browser-stt.js');

const last = () => FakeRecognition.instances.at(-1);

function transcriber() {
  const events = { texts: [], errors: [] };
  const t = new BrowserTranscriber({
    onText: (r) => events.texts.push(r),
    onLevel: () => {},
    onError: (message, fatal) => events.errors.push({ message, fatal }),
  });
  return { t, events };
}

beforeEach(() => {
  FakeRecognition.instances = [];
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
});

afterEach(() => {
  mock.timers.reset();
});

test('a phrase grows as interim text, then arrives once as final', async () => {
  assert.equal(speechSupported(), true);
  assert.equal(acceptsAudioTrack(), false, 'only Chromium takes an audio track');
  const { t, events } = transcriber();
  await t.start({ lang: 'en', source: 'room' });
  const rec = last();
  assert.equal(rec.lang, 'en-GB');
  assert.equal(rec.continuous, true);
  assert.equal(rec.interimResults, true);
  assert.equal(rec.track, undefined, 'default microphone');

  rec.say('good morning', false);
  rec.say('good morning', false); // unchanged: not repeated
  rec.say('good morning everyone', false);
  rec.say('good morning everyone', true);
  rec.say('how', false);
  assert.deepEqual(events.texts.map(({ id, final, text }) => [id, final, text]), [
    [1, false, 'good morning'],
    [1, false, 'good morning everyone'],
    [1, true, 'good morning everyone'],
    [2, false, 'how'],
  ]);
  assert.equal(new Set(events.texts.filter((e) => e.id === 1).map((e) => e.startedAt)).size, 1);
  assert.ok(events.texts[0].startedAt <= Date.now());
  t.stop();
});

test('when the browser ends a run, unfinished words are kept and listening restarts', async () => {
  const { t, events } = transcriber();
  await t.start({ lang: 'en', source: 'speakers' });
  const rec = last();
  rec.say('how are', false);
  rec.end();
  assert.deepEqual(events.texts.at(-1), { ...events.texts.at(-1), final: true, text: 'how are' });
  mock.timers.tick(1);
  assert.equal(FakeRecognition.instances.length, 2);
  assert.equal(last().running, true);
  assert.equal(last().lang, 'en-GB');
  t.stop();
});

test('language changes, pauses and stops hand over the words still pending', async () => {
  const { t, events } = transcriber();
  await t.start({ lang: 'en', source: 'room' });
  last().say('right then', false);
  t.setLang('fr');
  assert.deepEqual(events.texts.at(-1).text, 'right then');
  assert.equal(events.texts.at(-1).final, true);
  mock.timers.tick(150);
  assert.equal(last().lang, 'fr-FR');
  assert.equal(last().running, true);

  last().say('bonjour', false); // French speech once the language is French (localisation sample)
  t.pause();
  assert.equal(events.texts.at(-1).final, true);
  assert.equal(events.texts.at(-1).text, 'bonjour');
  const count = FakeRecognition.instances.length;
  mock.timers.tick(5000);
  assert.equal(FakeRecognition.instances.length, count, 'nothing listens while paused');
  t.resume();
  mock.timers.tick(1);
  assert.equal(FakeRecognition.instances.length, count + 1);

  last().say('à bientôt', false);
  t.stop();
  assert.equal(events.texts.at(-1).text, 'à bientôt');
  assert.equal(events.texts.at(-1).final, true);
  mock.timers.tick(10_000);
  assert.equal(FakeRecognition.instances.length, count + 1, 'no restart after stop');
});

test('temporary errors retry at once, never more than a second later; permission errors stop', async () => {
  const { t, events } = transcriber();
  await t.start({ lang: 'de', source: 'room' });
  // Every moment without listening loses speech: the first retries are immediate,
  // and only failures that keep coming slow down, up to one second.
  for (const delay of [0, 0, 0, 0, 150, 400, 1000, 1000]) {
    const before = FakeRecognition.instances.length;
    last().fail('network');
    last().end();
    if (delay) {
      mock.timers.tick(delay - 1);
      assert.equal(FakeRecognition.instances.length, before, `waits ${delay} ms`);
      mock.timers.tick(1);
    }
    assert.equal(FakeRecognition.instances.length, before + 1, `restarted after ${delay} ms`);
  }
  assert.equal(events.errors.length, 1, 'one warning after repeated failures');
  assert.equal(events.errors[0].fatal, false);

  // Silence is normal: the run ends and restarts at once.
  last().say('ja', true);
  last().fail('no-speech');
  last().end();
  mock.timers.tick(1);
  const count = FakeRecognition.instances.length;
  assert.equal(last().running, true);

  last().fail('not-allowed');
  last().end();
  mock.timers.tick(10_000);
  assert.equal(FakeRecognition.instances.length, count, 'no retry');
  assert.equal(events.errors.at(-1).fatal, true);
  assert.match(events.errors.at(-1).message, /allow the microphone/);
  t.stop();
});

test('a start cancelled during the permission prompt never listens', async () => {
  const { t } = transcriber();
  assert.equal(await t.start({ lang: 'it', source: 'room', stillWanted: () => false }), false);
  assert.equal(FakeRecognition.instances.length, 0);
  const { t: t2 } = transcriber();
  assert.equal(await t2.start({ lang: 'it', source: 'room' }), true);
  assert.equal(FakeRecognition.instances.length, 1);
  t2.stop();
});

test('a call in headphones needs a browser that takes an audio track', async () => {
  const { t } = transcriber();
  await assert.rejects(t.start({ lang: 'it', source: 'headphones' }), /headphones/);
  assert.equal(FakeRecognition.instances.length, 0);
});

test('without speech recognition the browser is not supported', async () => {
  delete globalThis.SpeechRecognition;
  try {
    assert.equal(speechSupported(), false);
    const { t } = transcriber();
    await assert.rejects(t.start({ lang: 'it', source: 'room' }), /Chrome or Edge/);
  } finally {
    globalThis.SpeechRecognition = FakeRecognition;
  }
});
