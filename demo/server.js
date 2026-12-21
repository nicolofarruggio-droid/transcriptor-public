#!/usr/bin/env node
// `npm run demo`: Transcriptor with no API keys and no microphone.
//
// Starts the real server against local stand-ins for the speech-to-text service
// and the Anthropic API (demo/providers.js), with a fresh data folder holding
// one session ready to record. Press Start in the browser: the scripted,
// fictitious meeting of demo/meeting.js is transcribed live, with speaker
// labels, the live briefing, «Find the answer» on its questions and the
// summary when the recording stops.
//
// Options: --port <n> (or PORT; 0 picks a free port), --speed <x> to replay
// faster (default 1), --data <dir> for the data folder (default data-demo/).
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startClaude, startSpeechToText } from './providers.js';
import { seedDemo } from './seed.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Starts the demo. Environment variables are set before the server modules are
 * loaded, because the server reads its configuration once, at import time.
 * @param {{port?:number, host?:string, speed?:number, dataDir?:string, delayMs?:number}} [opts]
 */
export async function startDemo({ port = Number(process.env.PORT) || 3000, host, speed = 1, dataDir = path.join(ROOT, 'data-demo'), delayMs } = {}) {
  const stt = await startSpeechToText({ speed });
  const claude = await startClaude({ delayMs });
  await seedDemo(dataDir);
  Object.assign(process.env, {
    TRANSCRIPTOR_DEMO: '1',
    DATA_DIR: dataDir,
    PORT: String(port),
    STT_PROVIDER: 'soniox',
    SONIOX_API_KEY: 'demo-key-not-a-secret',
    SONIOX_WS_URL: stt.url,
    ANTHROPIC_API_KEY: 'demo-key-not-a-secret',
    ANTHROPIC_BASE_URL: claude.url,
    CONTEXT_INTERVAL_MS: String(Math.round(6000 / speed)),
    RECAP_DELAY_MS: '800',
  });
  if (host) process.env.HOST = host;
  delete process.env.DEEPGRAM_API_KEY;
  const { createServer } = await import('../server/index.js');
  const { config } = await import('../server/config.js');
  const app = await createServer();
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, config.host, resolve);
  });
  const shown = config.host === '0.0.0.0' ? 'localhost' : config.host;
  return {
    url: `http://${shown}:${app.server.address().port}`,
    app,
    stt,
    claude,
    async close() {
      await app.close();
      await stt.close();
      await claude.close();
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({ options: { port: { type: 'string' }, speed: { type: 'string' }, data: { type: 'string' } } });
  const speed = Math.min(10, Math.max(0.25, Number(values.speed) || 1));
  const port = values.port !== undefined && Number.isInteger(Number(values.port)) ? Number(values.port) : undefined;
  let demo;
  try {
    demo = await startDemo({ port, speed, dataDir: values.data ? path.resolve(values.data) : undefined });
  } catch (err) {
    console.error(err.code === 'EADDRINUSE' ? `\nPort ${err.port} is in use: try  npm run demo -- --port 3100\n` : err);
    process.exit(1);
  }
  console.log(`
  Transcriptor offline demo: ${demo.url}

  Open it in Chrome, Edge or Firefox and press Start: a scripted, fictitious
  meeting is transcribed live. Then try «Find the answer» on a question, the
  Assistant chat and the Summary (written when you press Stop).
  No microphone and no API keys: local stand-ins replace Soniox and Claude.
  Data folder: ${path.relative(process.cwd(), process.env.DATA_DIR) || '.'} (recreated at every start). Stop with Ctrl+C.
`);
  const shutdown = async () => {
    await demo.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
