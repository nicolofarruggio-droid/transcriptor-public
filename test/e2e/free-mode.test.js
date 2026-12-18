// End-to-end: «Transcription only» on a server with no API keys at all, and the
// sidebar's folders, sorting and search. The browser's speech recognition is
// replaced by a scriptable fake (window.__speech.say(text, isFinal)); the
// call audio for «Call with headphones» is a tone instead of a shared tab.
// Requires Playwright with Chromium. E2E_SCREENSHOTS=<dir> saves screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // skipped below
}

const shotsDir = process.env.E2E_SCREENSHOTS;
let app;
let baseUrl;
let browser;
let dataDir;
const voice = { on: false, current: [1, 0, 0] };

before(async () => {
  if (!playwright) return;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-free-'));
  // No keys: nothing paid can be used.
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    STT_PROVIDER: '',
    SONIOX_API_KEY: '',
    DEEPGRAM_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
  });
  const { createServer } = await import('../../server/index.js');
  // The voice model is replaced: off, unless a test turns it on and says whose voice is heard.
  app = await createServer({
    voiceEngine: async () => {
      if (!voice.on) throw new Error('spento in questo test');
      return { embed: () => Float32Array.from(voice.current) };
    },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  // The fake microphone plays a voice-like WAV: Chromium's default fake device
  // (a short beep) sometimes delivers only silence, and the level meter stays at 0.
  const micWav = path.join(dataDir, 'mic.wav');
  toneWav(micWav);
  browser = await playwright.chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${micWav}`],
  });
});

after(async () => {
  await browser?.close();
  await app?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Runs in the page before its scripts: fake speech recognition and call audio. */
function fakeBrowserSpeech() {
  const speech = { starts: [], active: null, displayRequests: 0 };
  window.__speech = speech;
  class FakeRecognition {
    constructor() {
      this.lang = '';
      this.continuous = false;
      this.interimResults = false;
      this.running = false;
      this.results = [];
    }

    start(track) {
      // Like Chrome: a browser that accepts a track rejects anything else.
      if (arguments.length && !(track instanceof MediaStreamTrack)) {
        throw new TypeError("Failed to execute 'start' on 'SpeechRecognition': parameter 1 is not of type 'MediaStreamTrack'.");
      }
      if (this.running) throw new DOMException('recognition has already started', 'InvalidStateError');
      this.running = true;
      this.results = [];
      speech.active = this;
      speech.starts.push({
        lang: this.lang,
        continuous: this.continuous,
        interimResults: this.interimResults,
        track: track ? { kind: track.kind, readyState: track.readyState } : null,
      });
    }

    stop() {
      this.finish();
    }

    abort() {
      this.finish();
    }

    finish() {
      if (!this.running) return;
      this.running = false;
      if (speech.active === this) speech.active = null;
      setTimeout(() => this.onend?.(new Event('end')), 0);
    }
  }
  speech.say = (text, isFinal) => {
    const rec = speech.active;
    if (!rec) return false;
    let index = rec.results.length;
    if (index && !rec.results[index - 1].isFinal) index -= 1;
    rec.results[index] = Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal });
    rec.onresult?.({ resultIndex: index, results: rec.results });
    return true;
  };
  window.SpeechRecognition = FakeRecognition;
  window.webkitSpeechRecognition = FakeRecognition;
  navigator.mediaDevices.getDisplayMedia = async () => {
    speech.displayRequests += 1;
    const ctx = new AudioContext();
    const tone = ctx.createOscillator();
    const out = ctx.createMediaStreamDestination();
    tone.connect(out);
    tone.start();
    const video = document.createElement('canvas').captureStream(1).getVideoTracks();
    return new MediaStream([...out.stream.getAudioTracks(), ...video]);
  };
}

async function newPage(viewport = { width: 1280, height: 860 }) {
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  await context.addInitScript(fakeBrowserSpeech);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  page.on('dialog', (d) => d.accept());
  return { context, page, errors };
}

async function shot(page, name) {
  if (!shotsDir) return;
  fs.mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, `${name}.png`) });
}

const say = (page, text, isFinal) => page.evaluate(([t, f]) => window.__speech.say(t, f), [text, isFinal]);
const pills = (page) => page.locator('.speaker-pill').allTextContents();

async function savedSession(page) {
  const id = new URL(page.url()).hash.slice(1);
  return (await fetch(`${baseUrl}/api/sessions/${id}`)).json();
}

test('free transcription in person: speakers by hand, languages, pause and stop', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage();
  await page.goto(baseUrl);

  // Without API keys the free mode is preselected and needs no AI instructions.
  const dialog = page.locator('#newSessionDialog');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await page.locator('#sessionLangs').textContent(), '', 'nothing under the title without a session');
  assert.equal(await dialog.locator('input[name="mode"][value="transcription"]').isChecked(), true);
  assert.equal(await page.locator('#newInstructionsField').isHidden(), true);
  await dialog.locator('input[name="title"]').fill('Riunione in presenza');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // add Italian to the English default
  await shot(page, '10-new-free-session');
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Riunione in presenza');

  // No key banners and no AI features in this mode.
  assert.equal(await page.locator('.banner').count(), 0);
  assert.equal(await page.getByRole('tab', { name: 'Context' }).isVisible(), false);
  assert.equal(await page.getByRole('tab', { name: 'Documents' }).isVisible(), false);
  assert.match(await page.locator('#sessionLangs .mode-badge').textContent(), /Transcription only · free/);
  await page.locator('#liveControls').waitFor();
  assert.deepEqual(await page.locator('#langGroup .lang-chip').allTextContents(), ['Italian', 'English']);
  assert.deepEqual(await page.locator('#speakerGroup .spk-chip.active').allTextContents(), ['Speaker 11']);

  // In person: the microphone, handed to the recognizer as an audio track.
  await page.locator('#audioSource').selectOption('room');
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Stop' }).waitFor();
  const start = await page.evaluate(() => window.__speech.starts.at(-1));
  assert.deepEqual(start, { lang: 'it-IT', continuous: true, interimResults: true, track: { kind: 'audio', readyState: 'live' } });
  await page.waitForFunction(() => parseFloat(document.querySelector('#meterFill').style.width) > 0, null, { timeout: 5000 });

  await say(page, 'buongiorno a', false);
  await page.locator('#liveRow', { hasText: 'buongiorno a' }).waitFor();
  await say(page, 'buongiorno a tutti', true);
  await page.locator('.block-text', { hasText: 'buongiorno a tutti' }).waitFor();
  assert.deepEqual(await pills(page), ['Speaker 1']);
  assert.equal(await page.locator('.find-btn').first().isVisible(), false);

  // Key 2: «Me» is speaking now.
  await page.keyboard.press('2');
  await page.locator('#speakerGroup .spk-chip.active', { hasText: 'Me' }).waitFor();
  await say(page, 'grazie, iniziamo', true);
  await page.locator('.block-text', { hasText: 'grazie, iniziamo' }).waitFor();
  assert.deepEqual(await pills(page), ['Speaker 1', 'Me']);

  // Switching right after someone starts talking gives them the phrase.
  await say(page, 'allora', false);
  await page.locator('#speakerGroup .spk-chip', { hasText: 'Speaker 1' }).click();
  await say(page, 'allora parliamo del budget', true);
  await page.locator('.block-text', { hasText: 'allora parliamo del budget' }).waitFor();
  assert.deepEqual(await pills(page), ['Speaker 1', 'Me', 'Speaker 1']);

  // Another language, while recording.
  await page.locator('#langGroup .lang-chip', { hasText: 'English' }).click();
  await page.waitForFunction(() => window.__speech.starts.at(-1).lang === 'en-GB' && window.__speech.active);
  await say(page, 'thank you all', true);
  await page.locator('.block-text', { hasText: 'thank you all' }).waitFor();
  await shot(page, '11-free-recording');

  // Pause and resume.
  await page.locator('#pauseBtn').click();
  await page.locator('#recTime', { hasText: 'Paused' }).waitFor();
  assert.equal(await page.evaluate(() => window.__speech.active), null);
  await page.locator('#pauseBtn').click();
  await page.waitForFunction(() => window.__speech.active && document.querySelector('#pauseBtn').textContent === 'Pause');

  // Words still pending when stopping are kept.
  await say(page, 'ci vediamo', false);
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });
  await page.locator('.block-text', { hasText: 'ci vediamo' }).waitFor();

  // The summary is pasted by hand (no AI in this mode), next to personal notes.
  await page.getByRole('tab', { name: 'Summary' }).click();
  const summary = page.locator('#recapSummary');
  assert.equal(await summary.getByRole('button', { name: 'Write the summary now' }).count(), 0);
  await summary.locator('#recapText').fill('Riunione di avvio.\n\n- Decisione: partire a dicembre\n- Prossimo incontro: venerdì');
  await summary.getByRole('button', { name: 'Save summary' }).click();
  await summary.locator('.recap-body li', { hasText: 'Decisione: partire a dicembre' }).waitFor();
  assert.match(await summary.locator('.recap-meta').textContent(), /^Written or edited by you/);
  await page.locator('#notesText').fill('Ricordarsi di inviare il verbale.');
  await page.locator('#notesStatus', { hasText: 'Saved' }).waitFor();
  await page.reload();
  await page.locator('.block-text', { hasText: 'ci vediamo' }).waitFor();
  await page.getByRole('tab', { name: 'Summary' }).click();
  await summary.locator('.recap-body', { hasText: 'Riunione di avvio.' }).waitFor();
  assert.equal(await page.locator('#notesText').inputValue(), 'Ricordarsi di inviare il verbale.');
  await shot(page, '11b-free-summary');
  // Edit, then cancel: nothing changes.
  await summary.getByRole('button', { name: 'Edit' }).click();
  await summary.locator('#recapText').fill('Bozza da buttare');
  await summary.getByRole('button', { name: 'Cancel' }).click();
  await summary.locator('.recap-body', { hasText: 'Riunione di avvio.' }).waitFor();
  await page.getByRole('tab', { name: 'Transcript' }).click();

  const saved = await savedSession(page);
  assert.equal(saved.mode, 'transcription');
  assert.equal(saved.recap.source, 'manual');
  assert.equal(saved.recapNotes.text, 'Ricordarsi di inviare il verbale.');
  assert.deepEqual(saved.blocks.map((b) => b.text), [
    'buongiorno a tutti',
    'grazie, iniziamo',
    'allora parliamo del budget thank you all',
    'ci vediamo',
  ]);
  assert.equal(saved.recordings[0].provider, 'browser');

  // Options: the complete mode brings the AI features back (and asks for keys).
  await page.getByRole('tab', { name: 'Options' }).click();
  await page.locator('#optSessionMode button', { hasText: 'Full' }).click();
  await page.getByRole('tab', { name: 'Context' }).waitFor();
  assert.equal(await page.locator('.find-btn').first().isVisible(), true);
  assert.equal(await page.locator('#liveControls').isVisible(), false);
  await page.locator('.banner', { hasText: 'Soniox or Deepgram' }).waitFor();
  await page.locator('#optSessionMode button', { hasText: 'Transcription only' }).click();
  await page.locator('#liveControls').waitFor();
  assert.equal(await page.locator('.banner').count(), 0);

  assert.deepEqual(errors, []);
  await context.close();
});

test('call in headphones: the microphone and the call are mixed into one track', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage();
  await page.goto(baseUrl);
  await page.locator('.session-item').first().waitFor();
  await page.locator('#newSessionBtn').click();
  const dialog = page.locator('#newSessionDialog');
  // Still no keys: the free mode is preselected.
  assert.equal(await dialog.locator('input[name="mode"][value="transcription"]').isChecked(), true);
  await dialog.locator('input[name="title"]').fill('Call in cuffia');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Call in cuffia');
  assert.equal(await page.locator('#langGroup').isVisible(), false, 'one language: nothing to switch');

  await page.locator('#audioSource').selectOption('headphones');
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Stop' }).waitFor();
  assert.equal(await page.evaluate(() => window.__speech.displayRequests), 1);
  assert.deepEqual((await page.evaluate(() => window.__speech.starts.at(-1))).track, { kind: 'audio', readyState: 'live' });
  await say(page, 'mi sentite bene?', true);
  await page.locator('.block-text', { hasText: 'mi sentite bene?' }).waitFor();
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });

  // The audio source is remembered.
  await page.reload();
  await page.locator('.block-text', { hasText: 'mi sentite bene?' }).waitFor();
  assert.equal(await page.locator('#audioSource').inputValue(), 'headphones');
  assert.deepEqual(errors, []);
  await context.close();
});

test('sidebar: folders, drag and drop, sorting and search', { skip: !playwright && 'playwright not installed' }, async () => {
  for (const title of ['Alfa progetto', 'Beta call', 'Gamma riunione']) {
    const res = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, languages: ['it'], mode: 'transcription' }),
    });
    assert.equal(res.status, 201);
  }
  const { context, page, errors } = await newPage();
  await page.goto(baseUrl);
  const list = page.locator('#sessionList');
  await list.locator('.session-item', { hasText: 'Gamma riunione' }).waitFor();
  const row = (title) => list.locator('.session-row', { hasText: title });

  // A new folder.
  await page.locator('#newFolderBtn').click();
  await page.locator('#folderDialog input[name="name"]').fill('Progetti');
  await page.locator('#folderDialog').getByRole('button', { name: 'Save' }).click();
  const folder = list.locator('.folder', { hasText: 'Progetti' });
  await folder.waitFor();
  assert.equal(await folder.locator('.folder-count').textContent(), '0');

  // Move with the ⋯ menu, then by dragging.
  await row('Alfa progetto').locator('.more-btn').click();
  await page.locator('#listMenu').getByRole('menuitem', { name: 'Progetti' }).click();
  await folder.locator('.session-item', { hasText: 'Alfa progetto' }).waitFor();
  await row('Beta call').dragTo(folder.locator('.folder-head'));
  await folder.locator('.session-item', { hasText: 'Beta call' }).waitFor();
  assert.equal(await folder.locator('.folder-count').textContent(), '2');
  await shot(page, '12-folders');

  // Collapse: remembered after reloading.
  await folder.locator('.twist').click();
  assert.equal(await folder.locator('.session-item').first().isVisible(), false);
  await page.reload();
  await list.locator('.folder.collapsed', { hasText: 'Progetti' }).waitFor();
  await list.locator('.folder .twist').click();
  await folder.locator('.session-item', { hasText: 'Beta call' }).waitFor();

  // Sorting by title (sessions outside folders follow the same order).
  await page.locator('#sessionSort').selectOption('title');
  assert.deepEqual(await list.locator(':scope > .session-row .s-title').allTextContents(), [
    'Call in cuffia',
    'Gamma riunione',
    'Riunione in presenza',
  ]);
  await page.locator('#sessionSort').selectOption('blocks');
  assert.equal(await list.locator(':scope > .session-row .s-title').first().textContent(), 'Riunione in presenza');
  assert.match(await list.locator(':scope > .session-row .s-meta').first().textContent(), /4 turns/);

  // Search inside transcripts, with the words highlighted.
  await page.locator('#sessionSearch').fill('BUDGET');
  const hit = list.locator('.session-row', { hasText: 'Riunione in presenza' });
  await hit.locator('.search-hit mark', { hasText: 'budget' }).waitFor();
  assert.match(await hit.locator('.search-hit').textContent(), /^Transcript: allora parliamo del budget/);
  assert.equal(await list.locator('.session-row').count(), 1);
  await page.locator('#sessionSearch').fill('progetti');
  await list.locator('.list-label', { hasText: '2 results' }).waitFor();
  await list.locator('.session-row', { hasText: 'Beta call' }).locator('.search-hit', { hasText: 'Folder: Progetti' }).waitFor();
  await shot(page, '13-search');
  await page.locator('#sessionSearch').fill('verbale');
  await list.locator('.session-row', { hasText: 'Riunione in presenza' }).locator('.search-hit', { hasText: 'Personal notes: Ricordarsi di inviare il verbale.' }).waitFor();
  await page.locator('#sessionSearch').press('Escape');
  await list.locator('.folder', { hasText: 'Progetti' }).waitFor();

  // The ⋯ menu downloads the plain text of any session.
  await row('Riunione in presenza').locator('.more-btn').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#listMenu').getByRole('menuitem', { name: 'Download text (.txt)' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'Riunione in presenza.txt');
  const plain = fs.readFileSync(await download.path(), 'utf8');
  assert.match(plain, /\n\nSpeaker 1: buongiorno a tutti\n\nMe: grazie, iniziamo\n\nSpeaker 1: allora parliamo del budget thank you all\n\nSpeaker 1: ci vediamo\n$/);
  assert.doesNotMatch(plain, /Riunione di avvio|verbale/);

  // The folder can also be chosen in the options of the open session.
  await row('Gamma riunione').locator('.session-item').click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Gamma riunione');
  await page.getByRole('tab', { name: 'Options' }).click();
  await page.locator('#optFolder').selectOption({ label: 'Progetti' });
  await folder.locator('.session-item', { hasText: 'Gamma riunione' }).waitFor();

  // Rename and delete the folder: its sessions stay.
  await folder.locator('.folder-head .more-btn').click();
  await page.locator('#listMenu').getByRole('menuitem', { name: 'Rename…' }).click();
  await page.locator('#folderDialog input[name="name"]').fill('Progetti 2026');
  await page.locator('#folderDialog').getByRole('button', { name: 'Save' }).click();
  const renamed = list.locator('.folder', { hasText: 'Progetti 2026' });
  await renamed.waitFor();
  await renamed.locator('.folder-head .more-btn').click();
  await page.locator('#listMenu').getByRole('menuitem', { name: 'Delete folder' }).click();
  await page.waitForFunction(() => !document.querySelector('#sessionList .folder'));
  const sessions = await (await fetch(`${baseUrl}/api/sessions`)).json();
  assert.equal(sessions.length, 5);
  assert.ok(sessions.every((s) => s.folderId === null));

  // Narrow screen: the sidebar drawer fits without horizontal scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#sidebarToggle').click();
  await page.waitForTimeout(400);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
  await shot(page, '14-mobile-sidebar');

  assert.deepEqual(errors, []);
  await context.close();
});

test('a start can be changed or cancelled while the browser asks for the microphone', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage();
  // The microphone prompt takes a moment to be answered.
  await context.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      await new Promise((r) => setTimeout(r, 400));
      return original(constraints);
    };
  });
  await page.goto(baseUrl);
  await page.locator('.session-item', { hasText: 'Riunione in presenza' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Riunione in presenza');

  // The language picked during the prompt is the one recognized.
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Connecting…' }).waitFor();
  await page.locator('#langGroup .lang-chip', { hasText: 'English' }).click();
  await page.locator('#recordLabel', { hasText: 'Stop' }).waitFor();
  await page.waitForFunction(() => window.__speech.active && window.__speech.starts.at(-1).lang === 'en-GB');
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });

  // A second click during the prompt cancels the start.
  const starts = await page.evaluate(() => window.__speech.starts.length);
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Connecting…' }).waitFor();
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor();
  await page.waitForTimeout(700);
  assert.equal(await page.locator('#recordLabel').textContent(), 'Start');
  assert.equal(await page.locator('#recordBtn').isDisabled(), false);
  assert.equal(await page.evaluate(() => window.__speech.active), null);
  assert.equal(await page.evaluate(() => window.__speech.starts.length), starts, 'nothing started listening');
  assert.deepEqual(errors, []);
  await context.close();
});

test('folders inside folders: subfolders, moving folders, deleting one in the middle', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage();
  await page.goto(baseUrl);
  const list = page.locator('#sessionList');
  await list.locator('.session-item', { hasText: 'Alfa progetto' }).waitFor();
  const folderOf = (name) => list.locator('.folder').filter({ has: page.locator(':scope > .folder-head .folder-name', { hasText: new RegExp(`^${name}$`) }) });
  const newFolder = async (name) => {
    await page.locator('#folderDialog input[name="name"]').fill(name);
    await page.locator('#folderDialog').getByRole('button', { name: 'Save' }).click();
  };

  // A folder with a subfolder, created from its ⋯ menu.
  await page.locator('#newFolderBtn').click();
  await newFolder('Clienti');
  await folderOf('Clienti').locator(':scope > .folder-head .more-btn').click();
  await page.locator('#listMenu').getByRole('menuitem', { name: '+ New subfolder…' }).click();
  assert.equal(await page.locator('#folderDialogTitle').textContent(), 'New folder inside «Clienti»');
  await newFolder('Rossi');
  await folderOf('Clienti').locator(':scope > .folder-body > .folder .folder-name', { hasText: 'Rossi' }).waitFor();

  // A session goes into the subfolder; the count of the folder above includes it.
  await list.locator('.session-row', { hasText: 'Alfa progetto' }).locator('.more-btn').click();
  const rossiItem = page.locator('#listMenu').getByRole('menuitem', { name: 'Rossi' });
  assert.match(await rossiItem.getAttribute('style'), /padding-left:\s*22px/, 'subfolders are indented in the menu');
  await rossiItem.click();
  await folderOf('Rossi').locator('.session-item', { hasText: 'Alfa progetto' }).waitFor();
  assert.equal(await folderOf('Clienti').locator(':scope > .folder-head .folder-count').textContent(), '1');


  // A new session can be created straight inside a subfolder.
  await folderOf('Rossi').locator(':scope > .folder-head .more-btn').click();
  await page.locator('#listMenu').getByRole('menuitem', { name: '+ New session here…' }).click();
  assert.equal(await page.locator('#newFolder option:checked').textContent(), 'Clienti › Rossi');
  await page.locator('#newSessionDialog input[name="title"]').fill('Call con Rossi');
  await page.locator('#newSessionDialog').locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await page.locator('#newSessionDialog').locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await page.locator('#newSessionDialog').getByRole('button', { name: 'Create session' }).click();
  await folderOf('Rossi').locator('.session-item.active', { hasText: 'Call con Rossi' }).waitFor();

  // A whole folder is dragged into another one.
  await page.locator('#newFolderBtn').click();
  await newFolder('Archivio');
  await folderOf('Clienti').locator(':scope > .folder-head').dragTo(folderOf('Archivio').locator(':scope > .folder-head'));
  await folderOf('Archivio').locator(':scope > .folder-body > .folder .folder-name', { hasText: 'Clienti' }).waitFor();
  assert.equal(await folderOf('Archivio').locator(':scope > .folder-head .folder-count').textContent(), '2');
  // ...but never into one of its own subfolders.
  await folderOf('Archivio').locator(':scope > .folder-head').dragTo(folderOf('Rossi').locator(':scope > .folder-head'));
  await page.waitForTimeout(300);
  const folders = await (await fetch(`${baseUrl}/api/folders`)).json();
  const byName = Object.fromEntries(folders.map((f) => [f.name, f]));
  assert.equal(byName.Archivio.parentId, null);
  assert.equal(byName.Clienti.parentId, byName.Archivio.id);
  assert.equal(byName.Rossi.parentId, byName.Clienti.id);
  await shot(page, '15-nested-folders');

  // The full path shows in the options and in search results.
  await list.locator('.session-item', { hasText: 'Alfa progetto' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Alfa progetto');
  await page.getByRole('tab', { name: 'Options' }).click();
  assert.equal(await page.locator('#optFolder option:checked').textContent(), 'Archivio › Clienti › Rossi');
  await page.locator('#sessionSearch').fill('archivio');
  await list.locator('.session-row', { hasText: 'Alfa progetto' }).locator('.search-hit', { hasText: 'Folder: Archivio › Clienti › Rossi' }).waitFor();
  await page.locator('#sessionSearch').press('Escape');

  // Deleting the folder in the middle: its subfolder moves up one level, with the session.
  await folderOf('Clienti').locator(':scope > .folder-head .more-btn').click();
  await page.locator('#listMenu').getByRole('menuitem', { name: 'Delete folder' }).click();
  await page.waitForFunction(() => ![...document.querySelectorAll('#sessionList .folder-name')].some((n) => n.textContent === 'Clienti'));
  await folderOf('Archivio').locator(':scope > .folder-body > .folder > .folder-head .folder-name', { hasText: 'Rossi' }).waitFor();
  await folderOf('Rossi').locator('.session-item', { hasText: 'Alfa progetto' }).waitFor();

  // Closing a folder hides everything inside it, and is remembered...
  await list.locator('.session-item', { hasText: 'Beta call' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Beta call');
  await folderOf('Archivio').locator(':scope > .folder-head .twist').click();
  assert.equal(await folderOf('Rossi').isVisible(), false);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Beta call');
  assert.equal(await folderOf('Archivio').getAttribute('class'), 'folder collapsed');
  // ...until a session inside it is opened: the folders above it open.
  await page.locator('#sessionSearch').fill('Alfa');
  await list.locator('.session-item', { hasText: 'Alfa progetto' }).click();
  await page.locator('#sessionSearch').fill('');
  await folderOf('Rossi').locator('.session-item.active', { hasText: 'Alfa progetto' }).waitFor();
  assert.equal(await folderOf('Archivio').getAttribute('class'), 'folder');
  assert.deepEqual(errors, []);
  await context.close();
});

test('when the server does not answer, the page says how to start it again', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage();
  await page.goto(baseUrl);
  await page.locator('.session-item').first().waitFor();
  // The local server is off: requests fail as "Failed to fetch".
  await page.route('**/api/folders', (route) => route.abort('connectionrefused'));
  await page.locator('#newFolderBtn').click();
  await page.locator('#folderDialog input[name="name"]').fill('Prova');
  await page.locator('#folderDialog').getByRole('button', { name: 'Save' }).click();
  await page.locator('#toast', { hasText: 'Transcriptor is not responding' }).waitFor();
  assert.match(await page.locator('#toast').textContent(), /npm start/);
  assert.doesNotMatch(await page.locator('#toast').textContent(), /Failed to fetch/);
  await context.close();
  assert.deepEqual(errors.filter((e) => !/Failed to load resource/.test(e)), []);
});

test('side menus: close, reopen and resize, remembered after reloading', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage({ width: 1440, height: 900 });
  await page.goto(baseUrl);
  await page.locator('.session-item').first().waitFor();
  const width = (sel) => page.locator(sel).evaluate((n) => Math.round(n.getBoundingClientRect().width));
  assert.equal(await width('#sidebar'), 260);
  assert.equal(await width('#panel'), 360);
  const main = await width('#main');

  // Drag the edges: the menus grow, the transcript shrinks.
  const drag = async (handle, dx) => {
    const box = await page.locator(handle).boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + 200;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 5 });
    await page.mouse.up();
  };
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) <= 2, `${actual} instead of ${expected}`);
  await drag('#sidebarResizer', 100);
  near(await width('#sidebar'), 360);
  await drag('#panelResizer', 60); // to the right: narrower
  near(await width('#panel'), 300);
  near(await width('#main'), main - 100 + 60);
  await drag('#panelResizer', 200); // never narrower than allowed
  assert.equal(await width('#panel'), 280);
  await drag('#sidebarResizer', 600); // never wider than allowed
  assert.equal(await width('#sidebar'), 480);

  // Close both: the transcript takes the whole width; the top bar reopens them.
  await page.locator('#sidebarCollapse').click();
  await page.locator('#panelCollapse').click();
  assert.equal(await page.locator('#sidebar').isVisible(), false);
  assert.equal(await page.locator('#panel').isVisible(), false);
  assert.equal(await width('#main'), 1440);
  await shot(page, '16-menus-closed');
  await page.reload();
  await page.locator('#sidebarToggle').waitFor();
  assert.equal(await width('#main'), 1440, 'remembered');
  await page.locator('#sidebarToggle').click();
  assert.equal(await width('#sidebar'), 480);
  await page.locator('#panelToggle').click();
  assert.equal(await width('#panel'), 280);

  // Keyboard and double click.
  await page.locator('#sidebarResizer').focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await width('#sidebar'), 456);
  await page.locator('#sidebarResizer').dblclick();
  assert.equal(await width('#sidebar'), 260);
  assert.deepEqual(errors, []);
  await context.close();
});

/** A WAV file that sounds roughly like a voice talking without pauses, for the fake microphone. */
function toneWav(file, seconds = 30, rate = 16000) {
  const n = seconds * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  // Like syllables: the pitch glides and the loudness pulses a few times a second.
  let phase = 0;
  for (let i = 0; i < n; i += 1) {
    const t = i / rate;
    phase += (2 * Math.PI * (160 + 60 * Math.sin(2 * Math.PI * 0.7 * t))) / rate;
    const syllable = 0.35 + 0.65 * Math.abs(Math.sin(2 * Math.PI * 2.5 * t));
    const v = (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase)) * syllable;
    buf.writeInt16LE(Math.round(v * 6000), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
}

test('voices: each new voice becomes a new speaker, a known voice goes back to its speaker', { skip: !playwright && 'playwright not installed' }, async () => {
  const wav = path.join(dataDir, 'voice.wav');
  toneWav(wav);
  const voiceBrowser = await playwright.chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`],
  });
  voice.on = true;
  try {
    const context = await voiceBrowser.newContext({ viewport: { width: 1280, height: 860 } });
    await context.addInitScript(fakeBrowserSpeech);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(baseUrl);
    await page.locator('#newSessionBtn').click();
    const dialog = page.locator('#newSessionDialog');
    await dialog.waitFor({ state: 'visible' });
    await dialog.locator('input[name="title"]').fill('Tre voci');
    await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
    await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
    await dialog.getByRole('button', { name: 'Create session' }).click();
    await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Tre voci');
    assert.match(await page.locator('#emptyState').textContent(), /Voices are recognised automatically/);

    await page.locator('#audioSource').selectOption('room');
    await page.locator('#recordBtn').click();
    await page.locator('#voiceChip', { hasText: 'Voices recognised automatically' }).waitFor();

    const phrase = async (who, text) => {
      voice.current = who;
      await say(page, text.split(' ')[0], false);
      await page.waitForTimeout(2500); // speaking
      await say(page, text, true);
      await page.locator('.block-text', { hasText: text }).waitFor();
    };
    await phrase([1, 0, 0], 'prima persona che parla');
    assert.deepEqual(await pills(page), ['Speaker 1']);
    await phrase([0, 1, 0], 'seconda persona diversa');
    await page.locator('#speakerGroup .spk-chip.active', { hasText: 'Speaker 2' }).waitFor();
    assert.deepEqual(await pills(page), ['Speaker 1', 'Speaker 2']);
    await phrase([1, 0, 0], 'di nuovo la prima');
    await phrase([0, 0, 1], 'una terza voce');
    assert.deepEqual(await pills(page), ['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 3']);
    await shot(page, '60-voices');

    await page.locator('#recordBtn').click();
    await page.locator('#recordLabel', { hasText: 'Start' }).waitFor();
    assert.equal(await page.locator('#voiceChip').isHidden(), true);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    voice.on = false;
    await voiceBrowser.close();
  }
});

test('subtitles: the live transcript in a window on top of everything, two lines at a time', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage();
  await page.goto(baseUrl);
  await page.waitForLoadState('networkidle');
  const dialog = page.locator('#newSessionDialog');
  if (!(await dialog.isVisible())) await page.locator('#newSessionBtn').click(); // opens by itself with no sessions
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('input[name="title"]').fill('Subtitles');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Subtitles');

  // Without the browser feature: a clear message.
  await page.evaluate(() => delete window.documentPictureInPicture);
  await page.locator('#subtitlesBtn').click();
  await page.locator('.toast', { hasText: 'Chrome or Edge' }).waitFor();

  // Headless Chromium has no Picture-in-Picture: a popup stands in for it.
  await page.evaluate(() => {
    window.documentPictureInPicture = {
      requestWindow: async ({ width, height }) => {
        const win = window.open('', '', `popup,width=${width},height=${height}`);
        window.__pip = win;
        return win;
      },
    };
  });
  const popup = context.waitForEvent('page');
  await page.locator('#subtitlesBtn').click();
  const pip = await popup;
  await page.locator('#subtitlesBtn', { hasText: 'Subtitles on' }).waitFor();
  const subs = () => page.evaluate(() => window.__pip.document.querySelector('.flow').textContent);
  assert.match(await subs(), /will appear here/);

  await page.locator('#audioSource').selectOption('room');
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Stop' }).waitFor();
  await say(page, 'buongiorno a', false);
  await page.waitForFunction(() => window.__pip.document.querySelector('.flow').textContent.includes('buongiorno a'));
  await say(page, 'buongiorno a tutti', true);
  await page.locator('.block-text', { hasText: 'buongiorno a tutti' }).waitFor();
  await page.keyboard.press('2');
  await say(page, 'grazie a voi', true);
  await page.locator('.block-text', { hasText: 'grazie a voi' }).waitFor();
  await page.waitForFunction(() => window.__pip.document.querySelector('.flow').textContent.includes('grazie a voi'));
  // Only the words: no speaker names, even when the speaker changes.
  const flowText = await subs();
  assert.match(flowText, /buongiorno a tutti grazie a voi/);
  assert.doesNotMatch(flowText, /Speaker|Me\b/);
  assert.equal(await page.evaluate(() => window.__pip.document.querySelector('.box.translation').hidden), true, 'no translation box when it is off');
  assert.deepEqual(
    await page.evaluate(() => [...window.__pip.document.querySelectorAll('#lang option')].map((o) => o.textContent)),
    ['Off', 'Italian', 'English', 'French', 'Spanish', 'German'],
  );

  // A lot of speech: only the last two lines are visible.
  for (let i = 0; i < 6; i += 1) {
    await say(page, `frase numero ${i} con parecchie parole per riempire bene le righe dei sottotitoli`, true);
  }
  await page.locator('.block-text', { hasText: 'frase numero 5' }).waitFor();
  await page.waitForFunction(() => window.__pip.document.querySelector('.flow').textContent.includes('frase numero 5'));
  const box = await page.evaluate(() => {
    const lines = window.__pip.document.querySelector('.lines');
    const lineHeight = parseFloat(window.__pip.getComputedStyle(lines).lineHeight);
    return { visible: lines.clientHeight, lineHeight, full: lines.querySelector('.flow').offsetHeight };
  });
  assert.ok(box.visible <= box.lineHeight * 2 + 1, `two lines visible (${box.visible} px, line ${box.lineHeight} px)`);
  assert.ok(box.full > box.visible, 'older lines have scrolled away');
  if (shotsDir) await pip.screenshot({ path: path.join(shotsDir, '70-subtitles.png') });

  // A translation box, in a language chosen in the window: the session's simultaneous translation.
  await page.evaluate(() => {
    const select = window.__pip.document.querySelector('#lang');
    select.value = 'en';
    select.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(() => !window.__pip.document.querySelector('.box.translation').hidden);
  assert.equal((await savedSession(page)).settings.translateTo, 'en');
  assert.equal(await page.locator('#translateSelect').inputValue(), 'en');
  // This server has no Anthropic key: the window says so.
  assert.match(await page.evaluate(() => window.__pip.document.querySelector('.note').textContent), /Anthropic API key/);
  await page.keyboard.press('Escape'); // the settings dialog opened in the page
  await page.evaluate(() => {
    const select = window.__pip.document.querySelector('#lang');
    select.value = '';
    select.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(() => window.__pip.document.querySelector('.box.translation').hidden);

  // Closing the window turns the button off.
  await page.evaluate(() => window.__pip.close());
  await page.locator('#subtitlesBtn', { hasText: /^Subtitles$/ }).waitFor();
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor();
  assert.deepEqual(errors, []);
  await context.close();
});
