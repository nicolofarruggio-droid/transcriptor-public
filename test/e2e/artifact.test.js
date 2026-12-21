// End-to-end test of the claude.ai version (claude-ai/transcriptor.html) in a
// real browser, with a stand-in for the claude.ai runtime (dictation, Claude,
// storage, downloads). Requires Playwright with Chromium.
// Optional: PDFJS_DIR=<dir with pdf.min.js and pdf.worker.min.js 3.11.174> also
// tests PDF reading; E2E_SCREENSHOTS=<dir> saves screenshots.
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
const pageFile = path.join(root, 'claude-ai/transcriptor.html');
const mammothFile = path.join(root, 'node_modules/mammoth/mammoth.browser.min.js');
const pdfjsDir = process.env.PDFJS_DIR;
const shotsDir = process.env.E2E_SCREENSHOTS;

// The same document skeleton the Artifact publisher wraps around the page.
const SKELETON_HEAD = '<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style></head><body>';

let server;
let baseUrl;
let browser;

before(async () => {
  if (!playwright) return;
  server = http.createServer((req, res) => {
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

async function newPage(options = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  await context.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', (route) => route.abort());
  await context.route('https://cdnjs.cloudflare.com/**', (route) => {
    const url = route.request().url();
    if (url.includes('/mammoth/')) return route.fulfill({ status: 200, contentType: 'text/javascript', body: fs.readFileSync(mammothFile) });
    if (url.includes('/pdf.js/') && pdfjsDir) {
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: fs.readFileSync(path.join(pdfjsDir, path.basename(new URL(url).pathname))) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await context.addInitScript(installClaudeMock);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => msg.type() === 'error' && !/Failed to load resource/.test(msg.text()) && errors.push(msg.text()));
  return { context, page, errors };
}

async function shot(page, name) {
  if (!shotsDir) return;
  fs.mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, `${name}.png`) });
}

const mockLog = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__mock.log)));
const dbKeys = (page) => page.evaluate(() => [...window.__mock.db.keys()]);

test('claude.ai version: session, dictation, speakers, answer, context, persistence', { skip: !playwright && 'playwright not installed' }, async () => {
  const { context, page, errors } = await newPage();
  await page.goto(baseUrl);

  // First visit: create a session with two languages.
  const dialog = page.locator('#newDialog');
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('#newTitle').fill('Call Acme');
  await dialog.locator('label.chip', { hasText: 'Italian' }).click(); // add Italian to the English default
  await dialog.locator('#newInstructions').fill('I am presenting the project.');
  await shot(page, 'a1-new');
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.waitForFunction(() => document.querySelector('#titleInput').value === 'Call Acme');
  assert.deepEqual(await page.locator('#langGroup .lang-chip').allTextContents(), ['IT', 'EN']);
  assert.deepEqual(await page.locator('#speakerGroup .spk-chip').allTextContents(), ['Speaker 11', 'Me2']);
  const keys = await dbKeys(page);
  const sessionKey = keys.find((k) => /^data\/users\/u1\/s_[a-z0-9]+$/.test(k));
  assert.ok(sessionKey, `session not stored: ${keys}`);

  // Documents: a text file and a Word file, read in the page.
  await page.getByRole('tab', { name: 'Documents' }).click();
  const docx = fs.readFileSync(path.join(root, 'test/fixtures/sample.docx'));
  await page.locator('#fileInput').setInputFiles([
    { name: 'Acme proposal.txt', mimeType: 'text/plain', buffer: Buffer.from('Acme proposal. 5 years of experience with Python (FastAPI, Django).') },
    { name: 'Agenda.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: docx },
  ]);
  await page.locator('.doc-item:not(.busy) .doc-name', { hasText: 'Agenda.docx' }).waitFor();
  assert.equal(await page.locator('.doc-item:not(.busy)').count(), 2);

  // Dictation: start from the button. Each settled phrase becomes a block and
  // Claude Haiku 5.5 decides in the background who said it.
  await page.locator('#recBtn').click();
  await page.locator('#recStatus', { hasText: 'Listening' }).waitFor();
  await page.evaluate(() => {
    window.__mock.dictation.partial('Good morning');
    window.__mock.dictation.final('Good morning, thank you for being here.');
    window.__mock.dictation.final(' Thank you for having us.');
    window.__mock.dictation.partial('Could you tell');
  });
  await page.locator('#liveRow', { hasText: 'Could you tell' }).waitFor();
  await page.evaluate(() => {
    window.__mock.dictation.final(' Could you tell');
    window.__mock.dictation.final(' me about your experience with Python?');
  });
  await page.locator('.block-text', { hasText: 'experience with Python?' }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.turn').length === 4 && !document.querySelector('.block.pending'), null, { timeout: 15000 });
  assert.deepEqual(await page.locator('.speaker-pill').allTextContents(), ['Speaker 1', 'Me', 'Speaker 1', 'Speaker 1']);
  assert.deepEqual(await page.locator('.block-text').allTextContents(), [
    'Good morning, thank you for being here.',
    'Thank you for having us.',
    'Could you tell',
    'me about your experience with Python?',
  ]);
  // The two phrases of the question form one turn, answered once at its end.
  assert.equal(await page.locator('.turn').nth(3).getAttribute('class'), 'turn cont');
  assert.equal(await page.locator('.turn').nth(2).locator('.find-btn').isVisible(), false);
  let log = await mockLog(page);
  const live = log.sample.find((c) => c.kind === 'json');
  assert.equal(live.model, 'claude-haiku-5-5');
  assert.equal(live.modelTier, 'quick');
  // The same background call keeps the context up to date.
  await page.waitForFunction(() => document.querySelector('#ctxTopic').textContent === 'Experience with Python');

  // Keys 1-9 still say who is about to speak.
  await page.keyboard.press('2');
  await page.evaluate(() => window.__mock.dictation.final(' Sure, happy to.'));
  await page.locator('.block-text', { hasText: 'Sure, happy to.' }).waitFor();
  assert.equal(await page.locator('.speaker-pill').nth(4).textContent(), 'Me');
  assert.equal(await page.locator('.block.pending').count(), 0);

  // Switching language restarts dictation in English.
  await page.locator('#langGroup .lang-chip', { hasText: 'EN' }).click();
  await page.locator('#recStatus', { hasText: 'English' }).waitFor();
  log = await mockLog(page);
  assert.deepEqual(log.dictation.filter((c) => c.call === 'start').map((c) => c.language), ['it', 'en']);
  assert.ok(log.dictation.every((c) => c.call !== 'start' || c.activation !== false), 'start() must run inside a user gesture');

  // Find the answer on the question: Claude Opus 5.5 gets the whole turn.
  const question = page.locator('.turn').nth(3);
  await question.getByRole('button', { name: 'Find the answer' }).click();
  await question.locator('.answer-say', { hasText: 'five years' }).waitFor();
  await question.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor();
  // The words to say on top, the extra context below in a collapsible box.
  assert.doesNotMatch(await question.locator('.answer-say').innerText(), /CONTEXT|Possible question/);
  assert.equal(await question.locator('.answer-say mark.placeholder').count(), 1);
  assert.equal(await question.locator('details.answer-more').getAttribute('open'), '');
  assert.match(await question.locator('details.answer-more').innerText(), /More context[\s\S]*Possible question: a concrete project\?/i);
  log = await mockLog(page);
  const asked = log.sample.find((c) => c.kind === 'text');
  assert.equal(asked.model, 'claude-opus-5-5');
  assert.equal(asked.modelTier, 'complex');
  assert.equal(asked.effort, 'low');
  assert.match(asked.input, /Part 1, the suggested reply/);
  assert.match(asked.input, /a line containing only ===CONTEXT===/);
  assert.match(asked.input, /Write part 1 in the language of the selected passage[^\n]*Write part 2 in the same language as part 1\./);
  assert.match(asked.input, /<document title="Acme proposal.txt">\n\s*Acme proposal/);
  assert.match(asked.input, /<document title="Agenda.docx">[\s\S]*Project review/);
  assert.match(asked.input, /<user_notes>\nI am presenting the project\.\n<\/user_notes>/);
  assert.match(asked.input, /Me: Thank you for having us\./);
  assert.match(asked.input, /Speaker 1: Could you tell me about your experience with Python\?/);
  assert.match(asked.input, /<selected_passage speaker="Speaker 1"[^>]*>\nCould you tell me about your experience with Python\?\n/);
  assert.match(asked.input, /- Me \(this is the user\)/);
  assert.match(asked.input, /cannot search the web/);
  await shot(page, 'a2-answer');

  // "Refresh" runs the analysis on request.
  await page.getByRole('tab', { name: 'Context' }).click();
  await page.locator('#ctxBtn').click();
  await page.locator('#toast', { hasText: 'Context and speakers updated' }).waitFor();

  // A hand correction survives a new recognition.
  await page.locator('.speaker-pill').nth(1).click();
  await page.locator('#blockMenu').getByRole('menuitem', { name: '+ New speaker' }).click();
  await page.locator('.speaker-pill', { hasText: 'Speaker 2' }).waitFor();
  await page.getByRole('tab', { name: 'Speakers' }).click();
  await page.locator('#attributeBtn').click();
  await page.locator('#toast', { hasText: 'Context and speakers updated' }).waitFor();
  assert.deepEqual(await page.locator('.speaker-pill').allTextContents(), ['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 1', 'Me']);

  // A typed note; its answer stays consistent with the earlier one.
  await page.locator('#composerInput').fill('A question typed by hand?');
  await page.locator('#composerBtn').click();
  await page.locator('.block-text', { hasText: 'A question typed by hand?' }).waitFor();
  const typed = page.locator('.turn').nth(5);
  await typed.getByRole('button', { name: 'Find the answer' }).click();
  await typed.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor();
  log = await mockLog(page);
  const second = log.sample.filter((c) => c.kind === 'text').at(-1).input;
  assert.match(second, /<earlier_suggested_answers>\nQuestion: Could you tell me about your experience with Python\?\nSuggested answer: I have \*\*five years\*\*/);
  assert.doesNotMatch(second.slice(second.indexOf('<earlier_suggested_answers>'), second.indexOf('</earlier_suggested_answers>')), /Possible question/);
  await page.locator('#recBtn').click();
  await page.locator('#recLabel', { hasText: 'Resume' }).waitFor();
  await page.waitForTimeout(2200); // debounced writes

  // Everything is stored and comes back after a reload.
  await page.reload();
  await page.locator('.block-text', { hasText: 'experience with Python?' }).waitFor();
  assert.equal(await page.locator('.turn').count(), 6);
  await page.locator('.answer-say', { hasText: 'five years' }).first().waitFor();
  assert.equal(await page.locator('details.answer-more').count(), 2);
  // The typed note went to whoever was last chosen with a key (2 = Me).
  assert.deepEqual(await page.locator('.speaker-pill').allTextContents(), ['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 1', 'Me', 'Me']);
  await page.getByRole('tab', { name: 'Context' }).click();
  await page.locator('#ctxTopic', { hasText: 'Experience with Python' }).waitFor();
  await page.getByRole('tab', { name: 'Documents' }).click();
  assert.equal(await page.locator('.doc-item').count(), 2);

  // Export through the downloads capability.
  await page.getByRole('tab', { name: 'Options' }).click();
  await page.locator('#exportBtn').click();
  await page.waitForFunction(() => window.__mock.log.downloads.length === 1);
  log = await mockLog(page);
  assert.equal(log.downloads[0].filename, 'Call Acme.md');
  assert.match(log.downloads[0].data, /\*\*Speaker 1\*\* _\(\d\d:\d\d:\d\d\)_: Good morning, thank you for being here\./);
  assert.match(log.downloads[0].data, /\*\*Speaker 1\*\* _\(\d\d:\d\d:\d\d\)_: Could you tell me about your experience with Python\?\n/);
  assert.match(log.downloads[0].data, /> I have \*\*five years\*\*[^\n]*\n\n_More context_\n\n- From the proposal/);

  // Narrow screens: no horizontal scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
  await shot(page, 'a3-mobile');
  await page.setViewportSize({ width: 1440, height: 900 });

  // Delete the session: everything under it goes away.
  await page.locator('#deleteSessionBtn').click();
  await page.locator('#confirmYes').click();
  await page.locator('#toast', { hasText: 'Session deleted' }).waitFor();
  assert.deepEqual(await dbKeys(page), []);

  log = await mockLog(page);
  assert.deepEqual(log.errors, [], 'overlapping writes to the same document');
  assert.deepEqual(errors, []);
  await context.close();
});

test('claude.ai version: dark theme and PDF documents', { skip: !playwright && 'playwright not installed' }, async (t) => {
  const { context, page, errors } = await newPage({ colorScheme: 'dark', viewport: { width: 1100, height: 760 } });
  await page.goto(baseUrl);
  const dialog = page.locator('#newDialog');
  await dialog.waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: 'Create session' }).click();
  await page.locator('#recBtn').waitFor();
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  assert.equal(bg, 'rgb(12, 14, 19)');

  if (pdfjsDir) {
    const { makePdf } = await import('../helpers/tiny-pdf.js');
    await page.locator('#panelToggle').click();
    await page.getByRole('tab', { name: 'Documents' }).click();
    await page.locator('#fileInput').setInputFiles({ name: 'proposal.pdf', mimeType: 'application/pdf', buffer: makePdf('Proposal: five years of experience with Python and cloud computing, a team of ten people.') });
    await page.locator('.doc-item:not(.busy) .doc-name', { hasText: 'proposal.pdf' }).waitFor({ timeout: 15000 });
    await page.locator('.doc-item .doc-name', { hasText: 'proposal.pdf' }).click();
    await page.locator('#docDialogText', { hasText: 'five years of experience' }).waitFor();
    await shot(page, 'a4-dark-pdf');
  } else {
    t.diagnostic('PDFJS_DIR not set: PDF reading not tested');
  }
  assert.deepEqual(errors, []);
  await context.close();
});
