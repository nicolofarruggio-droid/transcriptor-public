// Runtime configuration: environment variables (optionally from a .env file)
// plus API keys saved from the UI in data/settings.json.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  // Variables already set in the environment win over the file.
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // No .env file: that's fine.
}

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const port = num(process.env.PORT, 3000);

/**
 * Host names that may reach the loopback-bound server besides localhost:
 * ALLOWED_HOSTS (comma-separated) and, inside GitHub Codespaces, the
 * forwarded address of the port (only the codespace's owner can open it).
 */
function allowedHosts() {
  const list = (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const { CODESPACE_NAME: name, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: domain } = process.env;
  if (name && domain) list.push(`${name}-${port}.${domain}`.toLowerCase());
  return list;
}

export const config = {
  port,
  host: process.env.HOST || '127.0.0.1',
  allowedHosts: allowedHosts(),
  dataDir: path.resolve(ROOT, process.env.DATA_DIR || 'data'),

  // Claude models: the most capable model writes the answers; a fast, light
  // model keeps the live context updated continuously.
  answerModel: process.env.ANSWER_MODEL || 'claude-opus-5-5',
  // The assistant chat under the transcript (always the most capable model, on this computer only).
  chatModel: process.env.CHAT_MODEL || 'claude-opus-5-5',
  contextModel: process.env.CONTEXT_MODEL || 'claude-haiku-5-5',

  // Speech-to-text.
  sonioxModel: process.env.SONIOX_MODEL || 'stt-rt-v6',
  sonioxUrl: process.env.SONIOX_WS_URL || 'wss://stt-rt.soniox.com/transcribe-websocket',
  deepgramModel: process.env.DEEPGRAM_MODEL || 'nova-3',
  deepgramUrl: process.env.DEEPGRAM_WS_URL || 'wss://api.deepgram.com/v1/listen',

  // A pause longer than this (same speaker) starts a new transcript block.
  // A block ends when another speaker talks or after this much silence.
  pauseSplitMs: num(process.env.PAUSE_SPLIT_MS, 5000),
  // Documents up to this many characters are sent to Claude in full;
  // larger collections are narrowed to the most relevant excerpts.
  fullDocsCharLimit: num(process.env.FULL_DOCS_CHAR_LIMIT, 600_000),
  maxUploadBytes: num(process.env.MAX_UPLOAD_MB, 25) * 1024 * 1024,

  // Offline demo (`npm run demo`): local stand-ins replay a scripted meeting
  // instead of Soniox/Deepgram and Anthropic, and the browser sends generated
  // audio instead of opening the microphone.
  demo: process.env.TRANSCRIPTOR_DEMO === '1',
};

export const SUPPORTED_LANGUAGES = [
  { code: 'it', label: 'Italian' },
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'French' },
  { code: 'es', label: 'Spanish' },
  { code: 'de', label: 'German' },
];
export const LANGUAGE_CODES = SUPPORTED_LANGUAGES.map((l) => l.code);

const SETTINGS_FILE = () => path.join(config.dataDir, 'settings.json');
let savedSettings = null;

function loadSavedSettings() {
  if (savedSettings) return savedSettings;
  try {
    savedSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8'));
  } catch {
    savedSettings = {};
  }
  return savedSettings;
}

/** Saves keys/preferences entered in the UI. Empty strings remove a value. */
export function saveSettings(patch) {
  const current = { ...loadSavedSettings() };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined || value === '') delete current[key];
    else current[key] = String(value).trim();
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${SETTINGS_FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE());
  savedSettings = current;
}

/** API keys: environment variables take precedence over keys saved from the UI. */
export function getKeys() {
  const saved = loadSavedSettings();
  return {
    anthropic: process.env.ANTHROPIC_API_KEY || saved.anthropicApiKey || '',
    anthropicFromEnv: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    soniox: process.env.SONIOX_API_KEY || saved.sonioxApiKey || '',
    deepgram: process.env.DEEPGRAM_API_KEY || saved.deepgramApiKey || '',
  };
}

/** Which speech-to-text provider to use: explicit choice, else the first one with a key. */
function sttChoice() {
  const choice = (process.env.STT_PROVIDER || loadSavedSettings().sttProvider || '').toLowerCase();
  return choice === 'soniox' || choice === 'deepgram' ? choice : '';
}

export function getSttProvider() {
  const keys = getKeys();
  const choice = sttChoice();
  if (choice) return choice;
  if (keys.soniox) return 'soniox';
  if (keys.deepgram) return 'deepgram';
  return null;
}

/** When the running code was last updated (the date of its git commit), or null. */
function readVersion() {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cI'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 });
    return out.toString().trim() || null;
  } catch {
    return null; // not a git folder (e.g. downloaded as a zip)
  }
}
const VERSION = readVersion();

export function publicConfig() {
  const keys = getKeys();
  const provider = getSttProvider();
  return {
    languages: SUPPORTED_LANGUAGES,
    stt: {
      provider,
      choice: sttChoice(),
      choiceFromEnv: Boolean(process.env.STT_PROVIDER),
      configured: Boolean(provider && keys[provider]),
      soniox: Boolean(keys.soniox),
      deepgram: Boolean(keys.deepgram),
    },
    ai: {
      configured: Boolean(keys.anthropic || keys.anthropicFromEnv),
      answerModel: config.answerModel,
      chatModel: config.chatModel,
      contextModel: config.contextModel,
    },
    docs: { fullCharLimit: config.fullDocsCharLimit },
    demo: config.demo,
    version: VERSION,
  };
}
