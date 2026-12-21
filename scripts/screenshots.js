#!/usr/bin/env node
// Takes the README's screenshots and the animated GIF from the offline demo
// (`npm run demo`), in Chromium driven by Playwright. Fictitious data only.
//
//   npm run screenshots            -> docs/screenshots/*.png and demo.gif
//   npm run screenshots -- --no-gif
//
// Requires Playwright's Chromium (npx playwright install chromium) and, for the
// GIF, ffmpeg on the PATH. The GIF is recorded by a second process with its own
// demo server, so both recordings start from the same untouched session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startDemo } from '../demo/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs/screenshots');
const { chromium } = createRequire(import.meta.url)('playwright');
const gifOnly = process.argv.includes('--gif-only');
const withGif = gifOnly || !process.argv.includes('--no-gif');
if (withGif && !gifOnly) execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--gif-only'], { stdio: 'inherit' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'transcriptor-shots-'));
fs.mkdirSync(OUT, { recursive: true });
const demo = await startDemo({ port: 0, speed: 1.6, dataDir: path.join(tmp, 'data') });
const browser = await chromium.launch();

/** A page of the demo with the banner hidden, as a returning visitor sees it. */
async function openDemo({ width = 1440, height = 900, scale = 2 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: 'light' });
  await context.addInitScript(() => localStorage.setItem('demoBannerHidden', '1'));
  const page = await context.newPage();
  await page.goto(demo.url);
  await page.locator('#recordBtn').waitFor();
  return { context, page };
}

const turn = (page, text) => page.locator('.turn', { hasText: text });

async function answer(page, text) {
  const block = turn(page, text);
  await block.getByRole('button', { name: 'Find the answer' }).click();
  await block.locator('.question-draft.ready').waitFor();
  await block.locator('.question-draft').getByRole('button', { name: 'Get the answer' }).click();
  await block.locator('.answer-actions', { hasText: 'Regenerate' }).waitFor({ timeout: 30_000 });
  return block;
}

// ---- the animated GIF: live transcription, then «Find the answer» ------------------
async function recordGif() {
  const { context, page } = await openDemo({ width: 1280, height: 800, scale: 1 });
  const frames = path.join(tmp, 'frames');
  fs.mkdirSync(frames);
  let n = 0;
  let recording = true;
  const loop = (async () => {
    while (recording) {
      await page.screenshot({ path: path.join(frames, `${String(n).padStart(4, '0')}.png`) });
      n += 1;
      await page.waitForTimeout(120);
    }
  })();
  await page.waitForTimeout(800);
  await page.locator('#recordBtn').click();
  await turn(page, 'Westmere turbines?').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1200);
  await answer(page, 'Westmere turbines?');
  await page.waitForTimeout(1500);
  await turn(page, 'whether it paid off?').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2500);
  recording = false;
  await loop;
  await context.close();
  // ~4 frames a second, 960 px wide, with a palette made for these frames.
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error', '-framerate', '4', '-i', path.join(frames, '%04d.png'),
    '-vf', 'scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
    '-loop', '0', path.join(OUT, 'demo.gif'),
  ]);
  console.log(`demo.gif: ${n} frames, ${(fs.statSync(path.join(OUT, 'demo.gif')).size / 1e6).toFixed(1)} MB`);
}

// ---- still screenshots, from one full run of the meeting --------------------------
async function takeStills() {
  const { context, page } = await openDemo();
  await page.locator('#recordBtn').click();
  await turn(page, 'Westmere turbines?').waitFor({ timeout: 30_000 });
  const first = await answer(page, 'Westmere turbines?');
  await first.locator('.diagram svg').waitFor({ timeout: 30_000 });
  await turn(page, 'How do you handle that?').waitFor({ timeout: 60_000 });
  const data = await answer(page, 'How do you handle that?');
  await data.locator('.src', { hasText: 'europa.eu' }).waitFor();
  await page.getByRole('tab', { name: 'Context' }).click();
  await turn(page, 'whole fleet?').waitFor({ timeout: 60_000 });
  await data.scrollIntoViewIfNeeded();
  await data.evaluate((node) => node.scrollIntoView({ block: 'end' }));
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(OUT, 'find-the-answer.png') });

  await first.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, 'live-transcript.png') });

  await turn(page, 'week after the committee').waitFor({ timeout: 60_000 });
  await page.locator('#recordBtn').click();
  await page.locator('#recordLabel', { hasText: 'Start' }).waitFor({ timeout: 15_000 });
  await page.getByRole('tab', { name: 'Summary' }).click();
  await page.locator('#recapSummary .recap-body').waitFor({ timeout: 15_000 });
  await page.locator('#notesText').fill('Ask Sam for the cost of one unplanned gearbox stop before Friday.');
  await page.locator('#notesStatus', { hasText: 'Saved' }).waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, 'summary.png') });

  await page.getByRole('tab', { name: 'Transcript' }).click();
  await page.locator('#assistantInput').fill('Draw the pilot timeline');
  await page.locator('#assistantInput').press('Enter');
  await page.locator('#assistant .diagram svg, .assistant .diagram svg').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, 'assistant-chat.png') });
  await context.close();

  // ---- the phone layout -------------------------------------------------------------
  const phone = await openDemo({ width: 390, height: 844, scale: 2 });
  await phone.page.waitForTimeout(800);
  await phone.page.screenshot({ path: path.join(OUT, 'mobile.png') });
  await phone.context.close();
  console.log(`Screenshots written to ${path.relative(process.cwd(), OUT)}/`);
}

try {
  if (gifOnly) await recordGif();
  else await takeStills();
} finally {
  await browser.close();
  await demo.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
