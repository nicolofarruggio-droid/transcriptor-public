// End-to-end test: real browser with a fake microphone, the real server, and
// local stand-ins for the speech-to-text and Anthropic APIs.
// Requires Playwright with Chromium (`playwright` resolvable by require).
// Set E2E_SCREENSHOTS=<dir> to save screenshots of each step.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startAnthropicMock, startSonioxMock } from '../helpers/mocks.js';

const require = createRequire(import.meta.url);
let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // skipped below
}

const shotsDir = process.env.E2E_SCREENSHOTS;
let soniox;
let anthropic;
let app;
let baseUrl;
let browser;
let dataDir;

before(async () => {
  if (!playwright) return;
  soniox = await startSonioxMock();
  anthropic = await startAnthropicMock();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-e2e-'));
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    STT_PROVIDER: 'soniox',
    SONIOX_API_KEY: 'test-soniox-key',
    SONIOX_WS_URL: soniox.url,
    ANTHROPIC_API_KEY: 'test-anthropic-key',
    ANTHROPIC_BASE_URL: anthropic.url,
    RECAP_DELAY_MS: '50',
    TRANSLATE_DELAY_MS: '50',
  });
  const { createServer } = await import('../../server/index.js');
  app = await createServer();
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  browser = await playwright.chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });
});

after(async () => {
  await browser?.close();
  await app?.close();
  await soniox?.close();
  await anthropic?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

async function shot(page, name) {
  if (!shotsDir) return;
  fs.mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, `${name}.png`) });
}

test('create session, transcribe, rename speaker, find the answer', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(err.message));
  page.on('console', (msg) => msg.type() === 'error' && consoleErrors.push(msg.text()));
  await page.goto(baseUrl);

  // First visit: the new-session dialog opens; languages are chosen at creation.
  const dialog = page.locator('#newSessionDialog');
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('input[name="title"]').fill('Call Acme');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // add Italian to the English default
  await shot(page, '01-new-session');
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Call Acme');
  assert.deepEqual(await page.locator('#sessionLangs .lang-tag').allTextContents(), ['IT', 'EN']);

  // Upload a document for the answers.
  await page.getByRole('tab', { name: 'Documents' }).click();
  await page.locator('#fileInput').setInputFiles({
    name: 'Proposta Acme.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Proposta Acme. 5 anni di esperienza in Python (FastAPI, Django). Laurea in Informatica.'),
  });
  await page.locator('.doc-item .doc-name', { hasText: 'Proposta Acme.txt' }).waitFor();

  // A large image is reduced in the browser before the upload, then previewed.
  const bigPng = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 3000;
    canvas.height = 1800;
    const g = canvas.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, 3000, 1800);
    g.fillStyle = '#111111';
    g.font = '160px sans-serif';
    g.fillText('Obiettivi Q4: +20% clienti', 120, 500);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  });
  await page.locator('#fileInput').setInputFiles({ name: 'lavagna.png', mimeType: 'image/png', buffer: Buffer.from(bigPng, 'base64') });
  const imageItem = page.locator('.doc-item', { hasText: 'lavagna.png' });
  await imageItem.locator('.doc-meta', { hasText: 'Image · 1568×941' }).waitFor();
  await imageItem.locator('.doc-name').click();
  await page.waitForFunction(() => {
    const img = document.querySelector('#docDialogImage');
    return !img.hidden && img.complete && img.naturalWidth === 1568;
  });
  assert.equal(await page.locator('#docDialogText').isVisible(), false);
  await page.locator('#docDialog').getByRole('button', { name: 'Close' }).click();

  // Record: the fake microphone streams audio, the mock returns a dialogue.
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Stop' }).waitFor();
  await page.locator('.block-text', { hasText: 'esperienza con Python?' }).waitFor({ timeout: 15_000 });
  const blocks = page.locator('.turn');
  assert.equal(await blocks.count(), 3);
  assert.deepEqual(await page.locator('.speaker-pill').allTextContents(), ['Speaker 1', 'Speaker 2', 'Speaker 1']);

  // The language selection reached the speech-to-text request.
  const config = soniox.sessions[0].config;
  assert.deepEqual(config.language_hints, ['it', 'en']);
  assert.equal(config.language_hints_strict, true);
  assert.equal(config.enable_speaker_diarization, true);
  assert.equal(soniox.sessions[0].headers.authorization, 'Bearer test-soniox-key');

  // Rename a speaker from the transcript.
  await page.locator('.speaker-pill').first().click();
  const menu = page.locator('#speakerMenu');
  await menu.locator('input').fill('Cliente');
  await menu.getByRole('button', { name: 'OK' }).click();
  await page.locator('.speaker-pill', { hasText: 'Cliente' }).first().waitFor();
  assert.equal(await page.locator('.speaker-pill', { hasText: 'Cliente' }).count(), 2);

  // Find the answer on the question: first the last question asked is found and
  // shown in a box, to send as it is or corrected.
  const question = page.locator('.turn').nth(2);
  await question.getByRole('button', { name: 'Find the answer' }).click();
  const draft = question.locator('.question-draft.ready');
  await draft.waitFor();
  const found = await draft.locator('textarea').inputValue();
  assert.equal(found, 'Mi può parlare della sua esperienza con Python? (domanda trovata)');
  const finder = anthropic.requests.findLast((r) => /last question or request/i.test(String(r.body.system))).body;
  assert.equal(finder.model, 'claude-haiku-5-5');
  assert.match(finder.messages[0].content, /<earlier_conversation>\n[\s\S]*Buongiorno, grazie per essere qui\.[\s\S]*<\/earlier_conversation>/);
  assert.match(finder.messages[0].content, /<selected_passage>\n.*esperienza con Python\?\n<\/selected_passage>/);
  await shot(page, '02a-question');
  // Corrected, then sent.
  await draft.locator('textarea').fill('Mi può parlare della sua esperienza con Python e con Django?');
  await draft.getByRole('button', { name: 'Get the answer' }).click();
  await question.locator('.question-draft').waitFor({ state: 'detached' });
  const answer = question.locator('.answer');
  await answer.locator('.answer-say', { hasText: 'cinque anni' }).waitFor();
  await answer.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor();
  // Words to say on top; the extra context in the collapsible box below.
  assert.doesNotMatch(await answer.locator('.answer-say').innerText(), /CON|FastAPI/);
  assert.match(await answer.locator('details.answer-more').innerText(), /FastAPI, Django[\s\S]*Possibile domanda/);
  assert.equal(await answer.locator('.answer-say mark.placeholder').count(), 1);
  const sources = await answer.locator('.src').allTextContents();
  assert.ok(sources.some((s) => s.includes('Proposta Acme.txt')), `doc source missing: ${sources}`);
  assert.ok(sources.some((s) => s.includes('example.com')), `web source missing: ${sources}`);
  await shot(page, '02-answer');
  // «Continue»: the next step, with the previous one kept (collapsed).
  await answer.getByRole('button', { name: 'Continue →' }).click();
  await answer.locator('.answer-title', { hasText: 'Answer · step 2' }).waitFor();
  await answer.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor();
  assert.equal(await answer.locator('.answer-steps summary').textContent(), 'Previous steps (1)');
  await answer.locator('.answer-steps summary').click();
  await shot(page, '02b-next-step');
  const followUp = anthropic.requests.findLast((r) => r.body.stream).body.messages[0].content.at(-1).text;
  assert.match(followUp, /<your_previous_steps>/);

  // What was sent to Claude.
  const streamed = anthropic.requests.find((r) => r.body.stream);
  assert.ok(streamed, 'no streaming request');
  assert.equal(streamed.body.model, 'claude-opus-5-5');
  assert.equal(streamed.body.fallbacks, 'default');
  assert.match(streamed.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.equal(streamed.body.tools[0].type, 'web_search_20260209');
  assert.equal(streamed.body.output_config.effort, 'low');
  const content = streamed.body.messages[0].content;
  const doc = content.find((c) => c.type === 'document');
  assert.equal(doc.title, 'Proposta Acme.txt');
  assert.match(content.at(-1).text, /<question_to_answer>\nMi può parlare della sua esperienza con Python e con Django\?\n<\/question_to_answer>/);
  assert.deepEqual(doc.citations, { enabled: true });
  const image = content.find((c) => c.type === 'image');
  assert.equal(image.source.media_type, 'image/png');
  assert.ok(content.some((c) => c.type === 'text' && c.text === 'Image from the user\'s documents: "lavagna.png"'));
  const prompt = content.at(-1).text;
  assert.match(prompt, /<selected_passage speaker="Cliente"/);
  assert.match(prompt, /Mi può parlare della sua esperienza con Python\?/);
  assert.match(prompt, /Speaker 2: Grazie a voi per l’invito\./);

  // Mark "me", stop, and get the context briefing.
  await page.getByRole('tab', { name: 'Speakers' }).click();
  await page.locator('.speaker-row').nth(1).getByLabel('This is me').check();
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });
  await page.getByRole('tab', { name: 'Context' }).click();
  await page.locator('#ctxTopic', { hasText: 'Esperienza con Python' }).waitFor({ timeout: 10_000 });
  assert.ok(anthropic.requests.some((r) => !r.body.stream && r.body.output_config?.format?.type === 'json_schema'));
  await shot(page, '03-context');

  // When the recording stops, Claude Haiku 5.5 writes the summary; the notes are the user's.
  await page.getByRole('tab', { name: 'Summary' }).click();
  const summary = page.locator('#recapSummary');
  await summary.locator('.recap-body', { hasText: 'Call con Acme sul progetto Python.' }).waitFor({ timeout: 10_000 });
  assert.match(await summary.locator('.recap-meta').textContent(), /^Written by Claude Haiku 5\.5 · /);
  assert.equal(await summary.locator('.recap-body h4').textContent(), 'Punti principali');
  assert.equal(await page.locator('#transcript').isVisible(), false);
  await page.locator('#notesText').fill('Mandare il portfolio entro lunedì.');
  await page.locator('#notesStatus', { hasText: 'Saved' }).waitFor();
  await shot(page, '03b-summary');

  // Plain text download: only what was said, without the answers.
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#downloadTxtBtn').click()]);
  assert.equal(download.suggestedFilename(), 'Call Acme.txt');
  const plain = fs.readFileSync(await download.path(), 'utf8');
  assert.match(plain, /^Call Acme\n.+\n\nCliente: Buongiorno, grazie per essere qui\.\n\nSpeaker 2: Grazie a voi per l’invito\.\n\nCliente: Mi può parlare della sua esperienza con Python\?\n$/);
  assert.doesNotMatch(plain, /cinque anni|portfolio/);
  await page.getByRole('tab', { name: 'Transcript' }).click();
  await page.locator('#transcript').waitFor();

  // Reload: everything was saved.
  await page.reload();
  await page.locator('.block-text', { hasText: 'esperienza con Python?' }).waitFor();
  await page.locator('.answer-say', { hasText: 'cinque anni' }).waitFor();
  assert.equal(await page.locator('.speaker-pill', { hasText: 'Cliente' }).count(), 2);

  // Mobile layout renders without horizontal scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400); // drawers slide out of view
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
  await shot(page, '04-mobile');

  assert.deepEqual(consoleErrors, []);
  await context.close();
});

test('pause/resume, speaker fixes, notes, options, settings and dark mode', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, colorScheme: 'dark' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(baseUrl);
  await page.locator('#newSessionBtn').click();
  const dialog = page.locator('#newSessionDialog');
  await dialog.locator('input[name="title"]').fill('Call settimanale');
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await assertVisibleText(page, '#newSessionError', 'Choose at least one language.');
  await dialog.locator('label.chip', { hasText: 'German' }).click();
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Call settimanale');
  assert.deepEqual(await page.locator('#sessionLangs .lang-tag').allTextContents(), ['DE']);

  // Pasted notes become a document.
  await page.getByRole('tab', { name: 'Documents' }).click();
  await page.locator('#pasteBox summary').click();
  await page.locator('#noteTitle').fill('Agenda');
  await page.locator('#noteText').fill('Punti: budget Q4, assunzioni, roadmap.');
  await page.getByRole('button', { name: 'Add text' }).click();
  await page.locator('.doc-item .doc-name', { hasText: 'Agenda' }).waitFor();

  // Record, pause and resume.
  await page.locator('#recordBtn').click();
  await page.locator('.block-text', { hasText: 'esperienza con Python?' }).waitFor({ timeout: 15_000 });
  await page.locator('#pauseBtn').click();
  await page.locator('#recTime', { hasText: 'Paused' }).waitFor();
  assert.equal(await page.locator('#pauseBtn').textContent(), 'Resume');
  // Languages cannot change while recording.
  await page.getByRole('tab', { name: 'Options' }).click();
  assert.equal(await page.locator('#optLanguages input').first().isDisabled(), true);
  await page.locator('#pauseBtn').click();
  await page.waitForFunction(() => document.querySelector('#pauseBtn').textContent === 'Pause');
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });
  const stt = soniox.sessions.at(-1);
  assert.deepEqual(stt.config.language_hints, ['de']);
  assert.ok(stt.controls.some((c) => c.type === 'finalize'));

  // Reassign the second block to a new speaker, then merge it back.
  await page.locator('.speaker-pill').nth(1).click();
  await page.locator('#speakerMenu').getByRole('menuitem', { name: '+ New speaker' }).click();
  await page.locator('.speaker-pill', { hasText: 'Speaker 3' }).waitFor();
  await page.getByRole('tab', { name: 'Speakers' }).click();
  const row = page.locator('.speaker-row').nth(2);
  await row.getByLabel('Merge with').selectOption({ label: 'Speaker 2' });
  await page.waitForFunction(() => document.querySelectorAll('.speaker-row').length === 2);
  assert.deepEqual(await page.locator('.speaker-pill').allTextContents(), ['Speaker 1', 'Speaker 2', 'Speaker 1']);

  // Options are saved.
  await page.getByRole('tab', { name: 'Options' }).click();
  await page.locator('#optLanguages label.chip', { hasText: 'English' }).click();
  await page.locator('#optMode button', { hasText: 'Deep' }).click();
  await page.locator('#optAnswerLanguage').selectOption('it');
  await page.locator('#optWebSearch').uncheck();
  await page.locator('#optKeyterms').fill('Kubernetes, Acme');
  await page.locator('#optKeyterms').blur();
  await page.locator('#optInstructions').fill('Sono il project manager.');
  await page.waitForTimeout(1000);
  const sessionId = new URL(page.url()).hash.slice(1);
  const saved = await (await fetch(`${baseUrl}/api/sessions/${sessionId}`)).json();
  assert.deepEqual(saved.languages, ['en', 'de']);
  assert.deepEqual(saved.settings.keyterms, ['Kubernetes', 'Acme']);
  assert.equal(saved.settings.answerMode, 'deep');
  assert.equal(saved.settings.answerLanguage, 'it');
  assert.equal(saved.settings.webSearch, false);
  assert.equal(saved.settings.instructions, 'Sono il project manager.');

  // Answer then close it.
  const turn = page.locator('.turn').nth(2);
  await turn.getByRole('button', { name: 'Find the answer' }).click();
  // Enter in the box sends the question found.
  await turn.locator('.question-draft.ready textarea').press('Enter');
  await turn.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor();
  await shot(page, '05-dark');
  await turn.locator('.answer-actions').getByRole('button', { name: '✕' }).click();
  await page.waitForFunction(() => !document.querySelectorAll('.turn')[2].querySelector('.answer'));

  // Settings dialog shows key status without revealing keys.
  await page.locator('#settingsBtn').click();
  const settings = page.locator('#settingsDialog');
  await settings.waitFor({ state: 'visible' });
  assert.match(await settings.locator('.key-state[data-key="soniox"]').textContent(), /configured/);
  assert.equal(await settings.locator('input[name="sonioxApiKey"]').inputValue(), '');
  await shot(page, '06-settings');
  await settings.getByRole('button', { name: 'Close' }).click();

  assert.deepEqual(errors, []);
  await context.close();
});

test('simultaneous translation: original on the left, translation on the right at the same height', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(baseUrl);
  await page.locator('#newSessionBtn').click();
  const dialog = page.locator('#newSessionDialog');
  await dialog.locator('input[name="mode"][value="full"]').check();
  await dialog.locator('input[name="title"]').fill('Call con Londra');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Call con Londra');

  await page.locator('#translateSelect').selectOption('en');
  await page.locator('#bilingualHead', { hasText: 'Translation · English' }).waitFor();
  await page.locator('#recordBtn').click();
  const question = page.locator('.turn', { hasText: 'esperienza con Python?' });
  await question.locator('.translation-text', { hasText: 'EN: Mi può parlare della sua esperienza con Python?' }).waitFor({ timeout: 15_000 });
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });
  await page.waitForFunction(() => document.querySelectorAll('.translation:not(.behind)').length === 3);

  // Every translation is beside its block, at exactly the same height.
  for (const turn of await page.locator('.turn').all()) {
    const a = await turn.locator('.block').boundingBox();
    const b = await turn.locator('.translation').boundingBox();
    assert.equal(Math.round(a.y), Math.round(b.y));
    assert.equal(Math.round(a.height), Math.round(b.height));
    assert.ok(b.x > a.x + a.width, 'translation on the right');
  }
  await shot(page, '07-translation');

  // Saved with the session; turning it off returns to one column.
  await page.reload();
  await page.locator('.translation-text', { hasText: 'EN: Buongiorno, grazie per essere qui.' }).waitFor();
  await page.locator('#translateSelect').selectOption('');
  await page.locator('#bilingualHead').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.translation').first().isVisible(), false);
  assert.deepEqual(errors, []);
  await context.close();
});

test('simultaneous translation follows the words while they are still being spoken', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // A scriptable stand-in for the browser's speech recognition.
  await context.addInitScript(() => {
    const speech = { active: null };
    window.__speech = speech;
    class FakeRecognition {
      start(track) {
        if (arguments.length && !(track instanceof MediaStreamTrack)) throw new TypeError('not a track');
        this.results = [];
        speech.active = this;
      }
      stop() { this.abort(); }
      abort() {
        if (speech.active === this) speech.active = null;
        setTimeout(() => this.onend?.(new Event('end')), 0);
      }
    }
    speech.say = (text, isFinal) => {
      const rec = speech.active;
      let index = rec.results.length;
      if (index && !rec.results[index - 1].isFinal) index -= 1;
      rec.results[index] = Object.assign([{ transcript: text }], { isFinal });
      rec.onresult?.({ resultIndex: index, results: rec.results });
    };
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(baseUrl);
  await page.locator('#newSessionBtn').click();
  const dialog = page.locator('#newSessionDialog');
  await dialog.locator('input[name="mode"][value="transcription"]').check();
  await dialog.locator('input[name="title"]').fill('Riunione tradotta');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Riunione tradotta');
  await page.locator('#translateSelect').selectOption('en');
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Stop' }).waitFor();
  await page.waitForFunction(() => window.__speech.active);
  const say = (text, final) => page.evaluate(([t, f]) => window.__speech.say(t, f), [text, final]);

  // A phrase just started: its translation is written beside it, before it is final.
  await say('buongiorno a', false);
  await page.locator('#liveRow .live-translation', { hasText: 'EN: buongiorno a' }).waitFor();
  await say('buongiorno a tutti', true);
  const turn = page.locator('.turn').first();
  await turn.locator('.translation-text', { hasText: 'EN: buongiorno a tutti' }).waitFor();
  // More words, still grey on the left: the translation on the right already has them.
  await say('come', false);
  await turn.locator('.block-text .pending', { hasText: 'come' }).waitFor();
  await turn.locator('.translation-text', { hasText: 'EN: buongiorno a tutti come' }).waitFor();
  assert.equal(await turn.locator('.block-text .pending').textContent(), ' come', 'the word is not final yet');
  await shot(page, '08-translation-live');
  await say('come state', true);
  await turn.locator('.translation-text', { hasText: 'EN: buongiorno a tutti come state' }).waitFor();
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });
  assert.deepEqual(errors, []);
  await context.close();
});

async function assertVisibleText(page, selector, text) {
  await page.locator(selector, { hasText: text }).waitFor({ state: 'visible' });
}

test('subtitles: a second box with the translation in the language chosen in the window', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(baseUrl);
  await page.waitForLoadState('networkidle');
  const dialog = page.locator('#newSessionDialog');
  if (!(await dialog.isVisible())) await page.locator('#newSessionBtn').click(); // opens by itself with no sessions
  await dialog.locator('input[name="mode"][value="full"]').check();
  await dialog.locator('input[name="title"]').fill('Sottotitoli tradotti');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Sottotitoli tradotti');

  // This Chromium has the real Document Picture-in-Picture: the always-on-top window.
  assert.equal(await page.evaluate(() => 'documentPictureInPicture' in window), true);
  const popup = context.waitForEvent('page');
  await page.locator('#subtitlesBtn').click();
  const pip = await popup;
  await page.locator('#subtitlesBtn', { hasText: 'Subtitles on' }).waitFor();
  await page.evaluate(() => {
    const select = documentPictureInPicture.window.document.querySelector('#lang');
    select.value = 'en';
    select.dispatchEvent(new Event('change'));
  });
  await page.locator('#bilingualHead', { hasText: 'Translation · English' }).waitFor();

  await page.locator('#recordBtn').click();
  const box = (name) => page.evaluate((n) => documentPictureInPicture.window.document.querySelector(`.box.${n} .flow`).textContent, name);
  await page.waitForFunction(() => documentPictureInPicture.window.document.querySelector('.box.translation .flow').textContent.includes('EN: Mi può parlare della sua esperienza con Python?'), null, { timeout: 15_000 });
  assert.match(await box('original'), /Mi può parlare della sua esperienza con Python\?$/);
  assert.doesNotMatch(await box('original'), /Speaker/, 'no speaker names');
  assert.equal(await page.evaluate(() => documentPictureInPicture.window.document.querySelector('.note').hidden), true);
  if (shotsDir) await pip.screenshot({ path: path.join(shotsDir, '08-subtitles-translation.png') });
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });
  assert.deepEqual(errors, []);
  await context.close();
});

test('assistant chat under the transcript: ask about the conversation, kept after reloading', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(baseUrl);
  await page.waitForLoadState('networkidle');
  const dialog = page.locator('#newSessionDialog');
  if (!(await dialog.isVisible())) await page.locator('#newSessionBtn').click();
  await dialog.locator('input[name="mode"][value="full"]').check();
  await dialog.locator('input[name="title"]').fill('Call con assistente');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Call con assistente');

  // The chat is at the bottom of the transcript.
  const box = page.locator('#assistant');
  await box.waitFor();
  assert.match(await box.locator('.assistant-sub').textContent(), /Opus 5\.5/);

  await page.locator('#recordBtn').click();
  await page.locator('.block-text', { hasText: 'esperienza con Python?' }).waitFor({ timeout: 15_000 });
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });

  await page.locator('#assistantInput').fill('Cosa mi hanno chiesto finora?');
  await page.locator('#assistantInput').press('Enter');
  await box.locator('.chat-msg.user', { hasText: 'Cosa mi hanno chiesto finora?' }).waitFor();
  await box.locator('.chat-msg.assistant', { hasText: 'cinque anni' }).waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('#assistantInput').inputValue(), '');
  // «Continue» under the last reply.
  await box.getByRole('button', { name: /Continue/ }).click();
  await box.locator('.chat-msg.user', { hasText: 'Continue: the reply is in the transcript.' }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#assistantLog .chat-msg.assistant').length === 2 && !document.querySelector('#assistantSend').disabled);
  await shot(page, '09-assistant');

  // Resized by dragging its top edge: the height is remembered.
  const logHeight = () => page.locator('#assistantLog').evaluate((n) => n.getBoundingClientRect().height);
  const before = await logHeight();
  const grip = await page.locator('#assistantResize').boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, grip.y - 250, { steps: 8 });
  await page.mouse.up();
  const taller = await logHeight();
  assert.ok(taller > before + 200, `taller: ${before} -> ${taller}`);
  await shot(page, '09b-assistant-taller');
  // Enlarged to the window, and back with Esc.
  await box.getByRole('button', { name: /Enlarge/ }).click();
  const big = await box.boundingBox();
  assert.ok(big.height > 800 && big.width > 1200, JSON.stringify(big));
  await shot(page, '09c-assistant-maximized');
  await page.keyboard.press('Escape');
  await box.getByRole('button', { name: /Enlarge/ }).waitFor();
  assert.ok(Math.abs((await logHeight()) - taller) < 2);

  // Kept with the session.
  await page.reload();
  await box.locator('.chat-msg.assistant', { hasText: 'cinque anni' }).first().waitFor();
  assert.ok(Math.abs((await logHeight()) - taller) < 2, 'height remembered');
  await page.locator('#assistantResize').dblclick();
  assert.ok((await logHeight()) < taller - 100, 'double click: normal size');
  // Collapsed and opened again; cleared.
  await page.locator('#assistantToggle').click();
  assert.equal(await page.locator('#assistantLog').isVisible(), false);
  await page.locator('#assistantToggle').click();
  page.once('dialog', (d) => d.accept());
  await page.locator('#assistantClear').click();
  await page.waitForFunction(() => !document.querySelector('#assistantLog').children.length);
  // Not shown on the summary view.
  await page.locator('.view-tab[data-view="recap"]').click();
  assert.equal(await box.isVisible(), false);
  assert.deepEqual(errors, []);
  await context.close();
});

test('diagrams: reasoning trees, charts, mind maps and drawings in the chat and in Find the answer', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(baseUrl);
  await page.waitForLoadState('networkidle');
  const dialog = page.locator('#newSessionDialog');
  if (!(await dialog.isVisible())) await page.locator('#newSessionBtn').click();
  await dialog.locator('input[name="mode"][value="full"]').check();
  await dialog.locator('input[name="title"]').fill('Call con schemi');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // Italian test conversation
  await dialog.locator('label.chip', { hasText: 'English' }).click(); // deselect the English default
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#sessionTitle').value === 'Call con schemi');
  await page.locator('#recordBtn').click();
  await page.locator('.block-text', { hasText: 'esperienza con Python?' }).waitFor({ timeout: 15_000 });
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });

  anthropic.mock.scenario = 'diagrams';
  try {
    // The assistant: everything drawn, the drawing cleaned of scripts.
    await page.locator('#assistantInput').fill('Fammi un albero di ragionamento, un grafico e una mappa mentale');
    await page.locator('#assistantInput').press('Enter');
    const reply = page.locator('#assistantLog .chat-msg.assistant').last();
    await page.waitForFunction(() => document.querySelectorAll('#assistantLog .chat-msg.assistant:last-child .diagram-ready svg').length === 4 && !document.querySelector('#assistantSend').disabled, null, { timeout: 20_000 });
    assert.equal(await reply.locator('.diagram-error').count(), 0);
    const tree = await reply.locator('.diagram-ready').first().innerText();
    assert.match(tree, /Perché dovremmo scegliervi\?[\s\S]*5 anni di Python[\s\S]*un progetto concreto\?/);
    assert.match(await reply.locator('.diagram-ready').nth(1).innerText(), /Ore per progetto/);
    assert.match(await reply.locator('.diagram-ready').nth(2).innerText(), /Call Acme/);
    assert.equal(await reply.locator('.diagram-ready script').count(), 0, 'no scripts in drawings');
    assert.match(await reply.locator('.diagram-ready').nth(3).innerText(), /Fornitore[\s\S]*Progetto/);
    await reply.locator('.diagram-ready').first().scrollIntoViewIfNeeded();
    await shot(page, '10-diagram-chat');
    if (shotsDir) {
      const ready = reply.locator('.diagram-ready');
      for (let i = 0; i < 4; i += 1) {
        await ready.nth(i).click();
        await page.locator('.diagram-large').screenshot({ path: path.join(shotsDir, `example-${i + 1}.png`) });
        await page.keyboard.press('Escape');
      }
    }
    // Bigger on click; Escape closes it.
    await reply.locator('.diagram-ready').first().click();
    await page.locator('.diagram-overlay svg').waitFor();
    await shot(page, '11-diagram-large');
    await page.keyboard.press('Escape');
    await page.locator('.diagram-overlay').waitFor({ state: 'detached' });

    // Find the answer: the words to say stay words, the drawings are in the extra context.
    const turn = page.locator('.turn', { hasText: 'esperienza con Python?' }).first();
    await turn.getByRole('button', { name: 'Find the answer' }).click();
    await turn.locator('.question-draft.ready textarea').press('Enter');
    const answer = turn.locator('.answer');
    await answer.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor({ timeout: 20_000 });
    assert.match(await answer.locator('.answer-say').innerText(), /tre motivi concreti/);
    assert.equal(await answer.locator('.answer-say .diagram').count(), 0);
    await answer.locator('details.answer-more').evaluate((d) => { d.open = true; });
    await page.waitForFunction(() => [...document.querySelectorAll('.answer-more .diagram-ready svg')].length >= 4);
    await answer.locator('details.answer-more .diagram-ready').first().scrollIntoViewIfNeeded();
    await shot(page, '12-diagram-answer');
  } finally {
    anthropic.mock.scenario = 'normal';
  }
  assert.deepEqual(errors, []);
  await context.close();
});
