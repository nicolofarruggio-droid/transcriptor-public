// End-to-end test of the two offline demos in a real browser, with no API keys
// and no microphone: `npm run demo` (the real server with local stand-ins) and
// the static GitHub Pages build (the same UI driven by an in-browser backend).
// Requires Playwright with Chromium (`playwright` resolvable by require).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { MEETING } from '../../demo/meeting.js';
import { buildPages } from '../../scripts/build-pages.js';
import { serveStatic } from '../helpers/static-server.js';

const require = createRequire(import.meta.url);
let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // skipped below
}
const skip = !playwright && 'playwright not installed';

let browser;
let demo;
let site;
let tmp;

before(async () => {
  if (!playwright) return;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-demo-e2e-'));
  for (const key of ['ANTHROPIC_API_KEY', 'SONIOX_API_KEY', 'DEEPGRAM_API_KEY']) delete process.env[key];
  // The server reads its configuration at import: one demo per test process.
  const { startDemo } = await import('../../demo/server.js');
  demo = await startDemo({ port: 0, host: '127.0.0.1', speed: 4, dataDir: path.join(tmp, 'data') });
  site = await serveStatic(buildPages(path.join(tmp, 'site')));
  browser = await playwright.chromium.launch(); // no fake devices: the demo needs no microphone
});

after(async () => {
  await browser?.close();
  await demo?.close();
  await site?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/** The demo flow every visitor follows: Start, ask, Stop, read the summary. */
async function runMeeting(page, { url, banner }) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  await page.goto(url);
  await page.locator('.banner.demo', { hasText: banner }).waitFor();
  await page.locator('#sessionTitle').waitFor();
  assert.equal(await page.locator('#sessionTitle').inputValue(), MEETING.title);

  await page.locator('#recordBtn').click();
  const asked = page.locator('.turn', { hasText: 'Westmere turbines?' });
  await asked.waitFor({ timeout: 30_000 });
  assert.equal(await asked.locator('.speaker-pill').textContent(), 'Dana Reyes', 'speakers carry their names');

  // «Find the answer»: the question is found, then answered from the documents.
  await asked.getByRole('button', { name: 'Find the answer' }).click();
  const draft = asked.locator('.question-draft.ready');
  await draft.waitFor();
  assert.match(await draft.locator('textarea').inputValue(), /\?$/);
  await draft.getByRole('button', { name: 'Get the answer' }).click();
  const answer = asked.locator('.answer');
  await answer.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor({ timeout: 30_000 });
  assert.match(await answer.locator('.answer-say').innerText(), /shadow mode/);
  await answer.locator('.answer-sources .src', { hasText: 'Brightline proposal' }).first().waitFor();

  // The live briefing follows the meeting.
  await page.locator('#ctxTopic', { hasText: 'Westmere' }).waitFor({ timeout: 30_000 });

  // The end of the meeting, then Stop: the summary is written.
  await page.locator('.block-text', { hasText: 'week after the committee' }).waitFor({ timeout: 60_000 });
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 15_000 });
  await page.getByRole('tab', { name: 'Summary' }).click();
  await page.locator('#recapSummary .recap-body', { hasText: 'Next steps' }).waitFor({ timeout: 15_000 });
  assert.deepEqual(errors, []);
}

test('npm run demo: the scripted meeting in the browser, end to end', { skip }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await runMeeting(await context.newPage(), { url: demo.url, banner: 'through the real server' });
  await context.close();
});

test('GitHub Pages demo: the same flow with no server, and it survives a reload', { skip }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  await runMeeting(page, { url: `${site.url}?speed=4`, banner: 'Everything runs in your browser' });

  // The assistant draws a diagram from the meeting.
  await page.getByRole('tab', { name: 'Transcript' }).click();
  await page.locator('#assistantInput').fill('Draw the pilot timeline');
  await page.locator('#assistantInput').press('Enter');
  await page.locator('#assistantLog .chat-msg.assistant .diagram-ready svg').first().waitFor({ timeout: 20_000 });

  // Exports work without a server.
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#downloadTxtBtn').click()]);
  assert.match(download.suggestedFilename(), /\.txt$/);
  assert.match(fs.readFileSync(await download.path(), 'utf8'), /Dana Reyes: Our spring maintenance window opens in April/);

  // The meeting is kept in the browser.
  const turns = await page.locator('.turn').count();
  await page.reload();
  await page.locator('.turn').nth(turns - 1).waitFor();
  assert.equal(await page.locator('.turn').count(), turns);
  await context.close();
});
