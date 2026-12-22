// End-to-end test of the Interwyse phone prototype for claude.ai
// (claude-ai/interwyse.html) in a real browser, with the same stand-in for the
// claude.ai runtime as the Transcriptor artifact test. Requires Playwright with
// Chromium.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installClaudeMock } from '../helpers/claude-runtime-mock.js';

const require = createRequire(import.meta.url);
let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // skipped below
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pageFile = path.join(root, 'claude-ai/interwyse.html');
const SKELETON_HEAD = '<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"></head><body>';

let server;
let baseUrl;
let browser;

before(async () => {
  if (!playwright) return;
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`${SKELETON_HEAD}${fs.readFileSync(pageFile, 'utf8')}</body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://localhost:${server.address().port}/`;
  browser = await playwright.chromium.launch();
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
});

test('Interwyse prototype: sign in, example session, dictation, Find the answer, plans', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await context.addInitScript(installClaudeMock);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(baseUrl);

  // Sign in by email: the prototype shows the code it would have emailed.
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.locator('#email').fill('alex@example.com');
  await page.getByRole('button', { name: 'Get the code' }).click();
  const hint = await page.locator('.hint').textContent();
  const code = /here it is: (\d{6})/.exec(hint)[1];
  await page.locator('#code').fill(code);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Sessions' }).waitFor();
  assert.match(await page.locator('.app').textContent(), /Free trial.*Recording.*1 h 00 min/s);

  // The example session comes with a CV, a job description and three turns.
  await page.getByText('Example · Product Manager interview').click();
  await page.getByRole('button', { name: 'Documents (2)' }).waitFor();
  assert.equal(await page.locator('.turn').count(), 3);

  // Dictation from the other speaker adds a turn with its own Find the answer.
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.evaluate(() => {
    window.__mock.dictation.partial('Could you tell');
    window.__mock.dictation.final('Could you tell me about your experience with Python?');
  });
  const question = page.locator('.turn', { hasText: 'experience with Python?' });
  await question.waitFor();
  await page.getByRole('button', { name: 'Stop recording' }).click();

  // Find the answer: written while it streams, with the documents in the prompt.
  await question.getByRole('button', { name: 'Find the answer' }).click();
  await question.locator('.answer', { hasText: 'five years' }).waitFor();
  await question.locator('.answer summary', { hasText: 'More detail' }).waitFor();
  const log = await page.evaluate(() => JSON.parse(JSON.stringify(window.__mock.log)));
  const prompt = log.sample.at(-1).input;
  assert.match(prompt, /<document name="CV Alex Martin \(example\)\.txt">/);
  assert.match(prompt, /<selected_passage>\nCould you tell me about your experience with Python\?/);

  // Plans: a simulated in-app purchase.
  await page.getByRole('button', { name: '‹ Sessions' }).click();
  await page.getByRole('button', { name: 'Account' }).click();
  await page.getByRole('button', { name: /Choose a plan/ }).first().click();
  await page.getByRole('radio', { name: /^M\b/ }).click();
  await page.getByRole('button', { name: 'Subscribe to M · €15.99/month' }).click();
  await page.getByRole('button', { name: 'Confirm €15.99' }).click();
  await page.locator('.toast', { hasText: 'Done! M plan active: 5 hours and 100 Find the answer per month.' }).waitFor();

  assert.deepEqual(errors, []);
  await context.close();
});
