// The offline demo: the scripted meeting, the `npm run demo` server (run as a
// child process, the way a visitor starts it) and the static GitHub Pages build.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { MEETING, bestMatch, briefingAt, questionIn, replayTimeline } from '../../demo/meeting.js';
import { buildPages } from '../../scripts/build-pages.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('the scripted meeting: speakers, lines, answers and briefings fit together', () => {
  const labels = new Set(MEETING.speakers.map((s) => s.label));
  assert.equal(MEETING.speakers.filter((s) => s.isMe).length, 1, 'one speaker is the user');
  assert.ok(MEETING.lines.every((line) => labels.has(line.speaker)), 'every line has a known speaker');

  // The replay: every line arrives once as final, in order, after its interim words.
  const timeline = replayTimeline();
  const finals = timeline.filter((e) => e.final);
  assert.deepEqual(finals.map((e) => e.line), MEETING.lines.map((_, i) => i));
  assert.ok(timeline.every((e, i) => i === 0 || e.atMs >= timeline[i - 1].atMs), 'events in time order');

  // Every question of the meeting has its scripted answer, citing the documents.
  const asked = MEETING.lines.filter((line) => line.text.trim().endsWith('?'));
  assert.ok(asked.length >= 3);
  for (const line of asked) {
    const { question, found } = questionIn(`Speaker: ${line.text}`);
    assert.equal(found, true);
    const answer = bestMatch(MEETING.answers, question);
    assert.ok(answer, `no scripted answer for: ${line.text}`);
    assert.ok(answer.text.length > 80);
  }
  assert.equal(questionIn('Thanks, that is clear.').found, false);

  // The live briefing grows with the meeting.
  assert.equal(briefingAt(-1), null);
  const last = briefingAt(MEETING.lines.length - 1);
  assert.ok(last.topic && last.summary && last.participants.length === MEETING.speakers.length);
});

// ---- `npm run demo`, end to end ------------------------------------------------

let child;
let base;
let dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-demo-'));
  fs.rmSync(dataDir, { recursive: true }); // the demo creates it
  child = spawn(process.execPath, ['demo/server.js', '--port', '0', '--speed', '10', '--data', dataDir], {
    cwd: ROOT,
    env: { ...process.env, ANTHROPIC_API_KEY: '', SONIOX_API_KEY: '', DEEPGRAM_API_KEY: '', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the demo did not start:\n${output}`)), 15_000);
    const read = (chunk) => {
      output += chunk;
      const url = /offline demo: (http:\/\/\S+)/.exec(output)?.[1];
      if (url) {
        clearTimeout(timer);
        resolve(url);
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => reject(new Error(`the demo exited (${code}):\n${output}`)));
  });
});

after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const getJson = async (url) => (await fetch(base + url)).json();

test('npm run demo: one seeded session, no keys, the demo flag on', async () => {
  const config = await getJson('/api/config');
  assert.equal(config.demo, true);
  const [session] = await getJson('/api/sessions');
  assert.equal(session.title, MEETING.title);
  const full = await getJson(`/api/sessions/${session.id}`);
  assert.deepEqual(full.speakers.map((s) => s.name), MEETING.speakers.map((s) => s.name));
  assert.deepEqual(full.documents.map((d) => d.name), MEETING.documents.map((d) => d.name));
  assert.ok(fs.existsSync(path.join(dataDir, '.transcriptor-demo')), 'the data folder is marked as a demo folder');
});

test('npm run demo: the meeting is transcribed, a question answered with sources, the summary written', async () => {
  const [{ id }] = await getJson('/api/sessions');
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/sessions/${id}`);
  const messages = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const waitFor = async (match, timeoutMs = 20_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const found = messages.find(match);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timeout waiting for a message');
  };

  ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }));
  await waitFor((m) => m.type === 'status' && m.state === 'live');
  // Silence is enough: the stand-in replays the meeting as audio arrives (10× here).
  const second = Buffer.alloc(32_000);
  const lastLine = MEETING.lines.at(-1).text;
  for (let i = 0; i < 40 && !messages.some((m) => m.type === 'block' && m.block.text.endsWith(lastLine)); i += 1) {
    ws.send(second);
    await new Promise((r) => setTimeout(r, 120));
  }
  await waitFor((m) => m.type === 'block' && m.block.text.endsWith(lastLine));

  let session = await getJson(`/api/sessions/${id}`);
  const names = Object.fromEntries(session.speakers.map((s) => [s.id, s.name]));
  assert.ok(session.blocks.length >= MEETING.lines.length - 2, `${session.blocks.length} blocks`);
  assert.deepEqual([...new Set(session.blocks.map((b) => names[b.speakerId]))].sort(), MEETING.speakers.map((s) => s.name).sort());

  // «Find the answer» on the first question: found, then answered from the documents.
  const block = session.blocks.find((b) => b.text.includes('?'));
  const found = await (await fetch(`${base}/api/sessions/${id}/blocks/${block.id}/question`, { method: 'POST' })).json();
  assert.ok(found.question.endsWith('?'));
  const res = await fetch(`${base}/api/sessions/${id}/blocks/${block.id}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: found.question }),
  });
  const events = (await res.text()).split('\n\n').filter((c) => c.includes('data:')).map((c) => ({
    event: /^event: (.*)$/m.exec(c)?.[1],
    data: JSON.parse(/^data: (.*)$/m.exec(c)[1]),
  }));
  const answer = events.find((e) => e.event === 'done')?.data.answer;
  assert.equal(answer?.status, 'done');
  assert.ok(answer.text.startsWith(bestMatch(MEETING.answers, found.question).text.slice(0, 60)), answer.text);
  assert.ok(answer.sources.some((s) => s.type === 'doc'), 'cites the documents');

  // Stop: the summary is written by the stand-in.
  ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor((m) => m.type === 'status' && m.state === 'idle' && messages.some((x) => x.state === 'stopping'));
  ws.close();
  for (let i = 0; i < 100 && !session.recap?.text; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    session = await getJson(`/api/sessions/${id}`);
  }
  assert.match(session.recap.text, /Next steps/i);
});

// ---- The static demo for GitHub Pages ----------------------------------------------

test('build:pages: relative paths only, and every module it imports is in the build', () => {
  const out = buildPages(fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-pages-')));
  try {
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.ok(html.indexOf('demo/browser-backend.js') < html.indexOf('src="app.js"'), 'the backend loads before the app');
    assert.doesNotMatch(html, /(?:src|href)="\//, 'no absolute paths');
    assert.ok(fs.existsSync(path.join(out, '.nojekyll')));

    const files = fs.readdirSync(out, { recursive: true }).filter((f) => f.endsWith('.js') && !f.startsWith('vendor'));
    for (const file of files) {
      const code = fs.readFileSync(path.join(out, file), 'utf8');
      const specs = [
        ...code.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+'(\.{1,2}\/[^']+)'/g),
        ...code.matchAll(/import\('(\.{1,2}\/[^']+)'\)/g),
        ...code.matchAll(/new URL\('(\.{1,2}\/[^']+)', import\.meta\.url\)/g),
      ].map((m) => m[1]);
      for (const spec of specs) {
        assert.ok(fs.existsSync(path.resolve(path.dirname(path.join(out, file)), spec)), `${file} imports ${spec}, missing from the build`);
      }
      assert.doesNotMatch(code, /from 'node:|from '(ws|express|@anthropic-ai)/, `${file} imports a server-only module`);
    }
    for (const lib of ['vendor/mermaid.min.js', 'vendor/purify.min.js']) assert.ok(fs.existsSync(path.join(out, lib)), lib);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
