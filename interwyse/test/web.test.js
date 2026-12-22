// The app in a real browser (Chromium with a fake microphone), against the
// Interwyse server with stand-ins for Soniox and Claude: sign in, a session
// kept on the device, a recording, «Find the answer», documents.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { createServer } from '../src/app.js';
import { SonioxClient } from '../src/stt/soniox.js';
import { Answerer } from '../src/ai/answer.js';
import { startAnthropicMock, startSonioxMock } from '../../test/helpers/mocks.js';

const require = createRequire(import.meta.url);
let playwright = null;
try {
  playwright = require('playwright');
} catch {
  // not installed: the test is skipped
}
const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = process.env.E2E_SCREENSHOTS;

let db;
let soniox;
let anthropic;
let srv;
let base;
let browser;

before(async () => {
  if (!playwright) return;
  soniox = await startSonioxMock();
  anthropic = await startAnthropicMock();
  db = await openDatabase();
  srv = createServer({
    db,
    mailer: { send: async () => {} },
    authSecret: 'test-secret-1234567890',
    devShowCodes: true,
    webDir: path.join(here, '..', 'web'),
    stt: { create: ({ languages, sampleRate }) => new SonioxClient({ apiKey: 'test', url: soniox.url, model: 'stt-rt-v6', languages, sampleRate }) },
    answerer: new Answerer({ apiKey: 'test', baseURL: anthropic.url }),
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${srv.server.address().port}`;
  browser = await playwright.chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
});
after(async () => {
  await browser?.close();
  srv?.live.close();
  srv?.server.close();
  await soniox?.close();
  await anthropic?.close();
  await db?.close();
});

async function shot(page, name) {
  if (!shotsDir) return;
  fs.mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, `${name}.png`) });
}

test('sign in, record an interview, find the answer, and find it all again after reloading', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(base);

  // Sign in with the code (shown in the app in the test version).
  await page.locator('#emailForm input[name=email]').fill('alex@example.com');
  await shot(page, '01-login');
  await page.getByRole('button', { name: 'Get a sign-in code' }).click();
  await page.locator('#codeHint', { hasText: /\d{6}/ }).waitFor();
  const code = /(\d{6})/.exec(await page.locator('#codeHint').textContent())[1];
  await page.locator('#codeForm input[name=code]').fill(code);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.locator('#account', { hasText: 'Free trial until' }).waitFor();
  assert.match(await page.locator('#account').textContent(), /Recording: 1 h.*Find the answer: 20/);
  assert.doesNotMatch(await page.locator('#account').textContent(), /null/);

  // A new session, on this device.
  await page.getByRole('button', { name: '+ New session' }).click();
  await page.locator('#newForm input[name=title]').fill('Acme interview');
  await page.locator('#langChoices label', { hasText: 'French' }).click();
  await page.getByRole('button', { name: 'Create' }).click();
  await page.waitForFunction(() => document.querySelector('#title').value === 'Acme interview');
  assert.equal(await page.locator('#langs').textContent(), 'EN · FR');
  await page.locator('#instructions').fill('I am the candidate for the Python developer role.');

  // A document.
  await page.locator('#fileInput').setInputFiles({ name: 'CV Alex.txt', mimeType: 'text/plain', buffer: Buffer.from('Alex Martin, 5 years of Python at Acme.') });
  await page.locator('#docs li', { hasText: 'CV Alex.txt' }).waitFor();

  // Recording in person: the fake microphone, transcribed by the Soniox stand-in.
  await page.getByRole('button', { name: 'Start' }).click();
  await page.locator('#recordLabel', { hasText: 'Stop' }).waitFor();
  const question = page.locator('.block', { hasText: 'Could you tell me about your experience with Python?' });
  await question.waitFor({ timeout: 15_000 });
  assert.deepEqual(await page.locator('#speakers input[type=text]').evaluateAll((els) => els.map((e) => e.value)), ['Speaker 1', 'Speaker 2']);
  await shot(page, '02-recording');
  await page.getByRole('button', { name: 'Stop' }).click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 10_000 });

  // Rename the interviewer; mark “This is me”.
  await page.locator('#speakers li').nth(0).locator('input[type=text]').fill('Recruiter Acme');
  await page.locator('#speakers li').nth(0).locator('input[type=text]').press('Enter');
  await page.locator('#speakers li').nth(1).locator('input[type=checkbox]').check();
  await page.locator('.block .who', { hasText: 'Recruiter Acme' }).first().waitFor();

  // Find the answer: written while it streams, with the CV and the notes.
  const before = anthropic.requests.length;
  await question.getByRole('button', { name: 'Find the answer' }).click();
  await question.locator('.answer .say', { hasText: 'five years' }).waitFor({ timeout: 10_000 });
  await question.locator('.answer summary', { hasText: 'More detail' }).waitFor();
  const sentToAi = anthropic.requests.slice(before).find((r) => r.body.stream).body;
  assert.equal(sentToAi.model, 'claude-haiku-5-5');
  assert.equal(sentToAi.messages[0].content.find((b) => b.type === 'document').title, 'CV Alex.txt');
  assert.match(sentToAi.messages[0].content.at(-1).text, /Recruiter Acme: Could you tell me/);
  assert.match(sentToAi.system[0].text, /I am the candidate/);
  await page.locator('#account', { hasText: 'Find the answer: 19' }).waitFor();
  // My own blocks have no «Find the answer».
  assert.equal(await page.locator('.block', { hasText: 'Thank you for having us' }).getByRole('button', { name: 'Find the answer' }).count(), 0);
  await shot(page, '03-answer');

  // Reloaded: still signed in, the session is still there (from this device).
  await page.reload();
  await page.locator('.block', { hasText: 'Could you tell me' }).locator('.answer .say').waitFor();
  assert.equal(await page.locator('.session-item').count(), 1);
  assert.equal(await page.locator('#instructions').inputValue(), 'I am the candidate for the Python developer role.');
  assert.deepEqual(errors, []);
  await context.close();
});

test('another account on the same browser does not see the sessions, and has no second trial', { skip: !playwright && 'playwright not installed' }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(base);
  const signIn = async (email) => {
    await page.locator('#emailForm input[name=email]').fill(email);
    await page.getByRole('button', { name: 'Get a sign-in code' }).click();
    await page.locator('#codeHint', { hasText: /\d{6}/ }).waitFor();
    const code = /(\d{6})/.exec(await page.locator('#codeHint').textContent())[1];
    await page.locator('#codeForm input[name=code]').fill(code);
    await page.getByRole('button', { name: 'Sign in' }).click();
  };
  await signIn('primo@example.com');
  await page.locator('#account', { hasText: 'Free trial' }).waitFor();
  await page.getByRole('button', { name: '+ New session' }).click();
  await page.locator('#newForm input[name=title]').fill('Private');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.locator('.session-item', { hasText: 'Private' }).waitFor();
  await page.getByRole('button', { name: 'Sign out' }).click();

  await signIn('second@example.com');
  await page.locator('#account', { hasText: 'No active subscription' }).waitFor();
  assert.equal(await page.locator('.session-item').count(), 0, 'the other account’s sessions are not shown');
  await page.getByRole('button', { name: 'Subscribe' }).click();
  assert.match(await page.locator('#paywallText').textContent(), /The free trial has already been used on this device/);
  assert.match(await page.locator('#paywallOffer').textContent(), /€9\.99 per month: 3 hours of recording and 60 Find the answer/);
  await context.close();
});
