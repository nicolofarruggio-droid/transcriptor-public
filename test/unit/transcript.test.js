import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptAssembler } from '../../server/transcript.js';

const T = (text, startMs, endMs, speaker = '1', lang = null) => ({ text, startMs, endMs, speaker, lang });

/** Soniox style: words and spaces are separate tokens. */
function words(sentence, start, speaker = '1') {
  const out = [];
  let t = start;
  sentence.split(' ').forEach((word, i) => {
    if (i) out.push(T(' ', t, t, speaker));
    out.push(T(word, t, t + 150, speaker));
    t += 200;
  });
  return out;
}

function setup(opts = {}) {
  const session = { speakers: [], speakerMap: {}, blocks: [] };
  const events = { blocks: [], interim: [], speakers: 0 };
  const asm = new TranscriptAssembler(session, {
    toWallClock: (ms) => 1_000_000 + ms,
    onBlock: (b) => events.blocks.push(b.id),
    onInterim: (s) => events.interim.push(s),
    onSpeakers: () => {
      events.speakers += 1;
    },
    ...opts,
  });
  return { session, asm, events };
}

test('groups consecutive words of one speaker into a block', () => {
  const { session, asm } = setup();
  asm.addFinal(words('Good morning everyone', 0));
  asm.addFinal([T(' ', 600, 600), ...words('how are you?', 600)]);
  assert.equal(session.blocks.length, 1);
  assert.equal(session.blocks[0].text, 'Good morning everyone how are you?');
  assert.equal(session.blocks[0].t0, 1_000_000);
  assert.equal(session.speakers[0].name, 'Speaker 1');
});

test('a new speaker starts a new block and gets the next name', () => {
  const { session, asm, events } = setup();
  asm.addFinal(words('What is your name?', 0, '1'));
  asm.addFinal([T(' ', 700, 700, '2'), ...words('Dana Reyes.', 700, '2')]);
  assert.deepEqual(session.blocks.map((b) => b.text), ['What is your name?', 'Dana Reyes.']);
  assert.deepEqual(session.speakers.map((s) => s.name), ['Speaker 1', 'Speaker 2']);
  assert.notEqual(session.blocks[0].speakerId, session.blocks[1].speakerId);
  assert.equal(events.speakers, 2);
});

test('sub-word pieces and punctuation stay attached even if labeled with another speaker', () => {
  const { session, asm } = setup();
  asm.addFinal([T('Proj', 0, 100, '1'), T('ect', 100, 180, '2'), T('?', 180, 190, '2')]);
  assert.equal(session.blocks.length, 1);
  assert.equal(session.blocks[0].text, 'Project?');
});

test('a long pause splits the same speaker into two blocks', () => {
  const { session, asm } = setup({ pauseSplitMs: 2000 });
  asm.addFinal(words('First question.', 0));
  asm.addFinal([T(' ', 5000, 5000), ...words('Second question?', 5000)]);
  assert.deepEqual(session.blocks.map((b) => b.text), ['First question.', 'Second question?']);
  assert.equal(session.blocks[0].speakerId, session.blocks[1].speakerId);
});

test('very long monologues are split at a sentence end', () => {
  const { session, asm } = setup({ maxBlockMs: 1000, pauseSplitMs: 10_000 });
  asm.addFinal(words('One two three four five six.', 0));
  asm.addFinal([T(' ', 1300, 1300), ...words('Another sentence', 1300)]);
  assert.equal(session.blocks.length, 2);
  assert.equal(session.blocks[1].text, 'Another sentence');
});

test('Deepgram style tokens (leading spaces) build clean text', () => {
  const { session, asm } = setup();
  asm.addFinal([T(' Hello', 0, 200), T(' there,', 200, 400), T(' how', 400, 500), T(' are', 500, 600), T(' you?', 600, 800)]);
  asm.addFinal([T(' Fine.', 1000, 1300, '2')]);
  assert.deepEqual(session.blocks.map((b) => b.text), ['Hello there, how are you?', 'Fine.']);
});

test('interim text attaches to the open block of the same speaker, otherwise shows apart', () => {
  const { session, asm } = setup();
  asm.addFinal(words('Tell me', 0, '1'));
  let segs = asm.setInterim([T(' ', 400, 400, '1'), T('about', 420, 500, '1'), T(' ', 500, 500, '1'), T('yourself', 520, 600, '1')]);
  assert.deepEqual(segs, [{ speakerId: session.blocks[0].speakerId, text: ' about yourself', attachTo: session.blocks[0].id }]);
  assert.equal(asm.interimFor(session.blocks[0].id), ' about yourself');

  segs = asm.setInterim([T(' ', 900, 900, '2'), T('Sure', 950, 1100, '2')]);
  assert.deepEqual(segs, [{ speakerId: null, text: 'Sure', attachTo: null }]);
  asm.setInterim([]);
  assert.equal(asm.interimFor(session.blocks[0].id), '');
});

test('speaker map is reused across connections and language is tracked per block', () => {
  const { session, asm } = setup();
  asm.addFinal([T(' Hello', 0, 200, '1', 'en'), T(' bonjour', 200, 400, '1', 'fr'), T(' everyone', 400, 600, '1', 'en')]);
  assert.equal(session.blocks[0].lang, 'en');
  asm.resetTimeline();
  asm.addFinal([T(' Again', 0, 300, '1')]);
  assert.equal(session.blocks.length, 2);
  assert.equal(session.speakers.length, 1);
  assert.equal(session.blocks[1].speakerId, session.blocks[0].speakerId);
});

test('special tokens are ignored', () => {
  const { session, asm } = setup();
  asm.addFinal([T('Fine', 0, 100), T('<end>', 100, 100), T('<fin>', 100, 100)]);
  assert.equal(session.blocks[0].text, 'Fine');
});

test('a block keeps everything a speaker says, until another speaker talks or 5 seconds of silence', () => {
  const { session, asm } = setup();
  let t = 0;
  const say = (sentence, speaker = '1', pause = 300) => {
    asm.addFinal([T(' ', t, t, speaker), ...words(sentence, t, speaker)]);
    t += sentence.split(' ').length * 200 + pause;
  };
  // Many sentences without long pauses: one block.
  for (let i = 1; i <= 8; i += 1) say(`This is sentence number ${i} of the talk.`);
  assert.equal(session.blocks.length, 1);
  assert.equal(session.blocks[0].text.split('.').filter((x) => x.trim()).length, 8);
  // The words still being recognized belong to the same block.
  const interim = asm.setInterim([T(' ', t, t), T('More', t, t + 150)]);
  assert.equal(interim[0].attachTo, session.blocks[0].id);

  // About 4.9 seconds of silence (the last word ends 50 ms after its slot): still the same block.
  t += 4900 - 300 - 50;
  say('After a short pause I go on.', '1', 5100);
  assert.equal(session.blocks.length, 1);
  // More than 5 seconds of silence: a new block.
  say('After a long pause I start again.');
  assert.equal(session.blocks.length, 2);
  // Another speaker: a new block.
  say('Thanks, now it is my turn.', '2');
  assert.equal(session.blocks.length, 3);
  assert.deepEqual(session.blocks.map((b) => b.speakerId === session.blocks[0].speakerId), [true, true, false]);
});

test('browser speech: the phrases of a speaker go in one block until a pause of more than 5 seconds', () => {
  const { session, asm } = setup();
  const speakerId = 'spk_a';
  session.speakers.push({ id: speakerId, name: 'Speaker 1' });
  let t = 0;
  const phrase = (text, gapBefore = 800) => {
    t += gapBefore;
    asm.addFinal(text.split(' ').map((w, i) => ({ text: ` ${w}`, startMs: t + i * 100, endMs: t + (i + 1) * 100, speakerId })), { phrase: true });
    t += text.split(' ').length * 100;
  };
  for (const p of ['right let us start', 'we talk about the project', 'and then the timeline', 'how long it will take']) phrase(p);
  assert.deepEqual(session.blocks.map((b) => b.text), ['right let us start we talk about the project and then the timeline how long it will take']);
  phrase('starting again', 6000);
  assert.equal(session.blocks.length, 2);
});

test('a long phrase rewritten by the browser: the words not written yet, none lost or repeated', async () => {
  const { wordsAfter } = await import('../../server/live.js');
  const words = (t) => t.split(' ');
  const done = words('okay so today we discuss the new project which you');
  const after = (t) => wordsAfter(words(t), done).join(' ');
  assert.equal(after('okay so today we discuss the new project which you launched yesterday'), 'launched yesterday');
  // Punctuation added, words merged, split or changed before the end.
  assert.equal(after('okay so today we discuss the new project, which you launched yesterday'), 'launched yesterday');
  assert.equal(after('okay so today we discuss a project which you launched yesterday'), 'launched yesterday');
  assert.equal(after('okay so to day we discuss the new project which you launched yesterday'), 'launched yesterday');
  assert.equal(after('okay so today we discuss these new projects which you launched yesterday evening'), 'launched yesterday evening');
  // Nothing new yet.
  assert.equal(after('okay so today we discuss the new project which you'), '');
});
