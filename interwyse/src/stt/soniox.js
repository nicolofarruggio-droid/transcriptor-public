// Soniox real-time speech-to-text (WebSocket API).
// Docs: https://docs.soniox.com/stt/api-reference/websocket-api
//
// The languages chosen for the session become `language_hints`, and
// `language_hints_strict` asks the model to transcribe only those languages.
// Endpoint detection and manual finalization are left off on purpose: Soniox
// documents that both reduce speaker-diarization accuracy.
import WebSocket from 'ws';
import { SttClient, SttError, waitForClose, readUpgradeError } from './base.js';

const SPECIAL = new Set(['<end>', '<fin>']);

export class SonioxClient extends SttClient {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} opts.url
   * @param {string} opts.model
   * @param {string[]} opts.languages  ISO 639-1 codes chosen for the session
   * @param {boolean} [opts.strict]     restrict recognition to `languages`
   * @param {string[]} [opts.keyterms] names / jargon to recognize better
   * @param {number} opts.sampleRate
   */
  constructor(opts) {
    super();
    this.opts = { strict: true, keyterms: [], ...opts };
    this.finished = false;
  }

  startRequest() {
    const { model, languages, strict, keyterms, sampleRate } = this.opts;
    const request = {
      model,
      audio_format: 's16le',
      sample_rate: sampleRate,
      num_channels: 1,
      language_hints: languages,
      enable_speaker_diarization: true,
      enable_language_identification: true,
    };
    if (strict) request.language_hints_strict = true;
    const terms = (keyterms || []).map((t) => String(t).trim()).filter(Boolean).slice(0, 100);
    if (terms.length) request.context = { terms };
    return request;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.opts.url, {
        headers: { Authorization: `Bearer ${this.opts.apiKey}` },
        handshakeTimeout: 10_000,
      });
      this.ws = ws;

      ws.on('open', () => {
        ws.send(JSON.stringify(this.startRequest()));
        settled = true;
        resolve();
      });

      ws.on('unexpected-response', async (_req, res) => {
        this.rejected = true; // the 'error' emitted by terminate() below is expected
        const body = await readUpgradeError(res);
        const err = httpError(res.statusCode, body);
        if (!settled) {
          settled = true;
          reject(err);
        } else this.emit('error', err);
        ws.terminate();
      });

      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        this.handleMessage(msg);
      });

      ws.on('error', (err) => {
        if (this.rejected) return;
        const wrapped = err instanceof SttError ? err : new SttError(`Connection to Soniox failed: ${err.message}`);
        if (!settled) {
          settled = true;
          reject(wrapped);
        } else this.emit('error', wrapped);
      });

      ws.on('close', (code, reason) => {
        if (!settled) {
          settled = true;
          reject(new SttError(`Soniox closed the connection (${code}).`));
        }
        this.emit('close', { code, reason: reason?.toString() || '', finished: this.finished });
      });
    });
  }

  handleMessage(msg) {
    if (msg.error_code || msg.error_message) {
      this.emit('error', apiError(msg));
      return;
    }
    const finals = [];
    const interim = [];
    for (const t of msg.tokens || []) {
      if (SPECIAL.has(t.text)) continue;
      const token = {
        text: t.text,
        startMs: t.start_ms ?? null,
        endMs: t.end_ms ?? null,
        speaker: t.speaker ?? null,
        lang: t.language ?? null,
      };
      (t.is_final ? finals : interim).push(token);
    }
    if (finals.length) this.emit('final', finals);
    // Non-final tokens are re-sent in full with every response.
    this.emit('interim', interim);
    if (msg.finished) this.finished = true;
  }

  keepAlive() {
    if (this.isOpen) this.ws.send(JSON.stringify({ type: 'keepalive' }));
  }

  /** Turns everything heard so far into final tokens (used when pausing). */
  finalize() {
    if (this.isOpen) this.ws.send(JSON.stringify({ type: 'finalize' }));
  }

  /** Ends the audio stream and waits for the remaining final tokens. */
  async finish(timeoutMs = 6000) {
    if (this.isOpen) this.ws.send(''); // empty text frame = end of audio
    await waitForClose(this.ws, timeoutMs);
  }
}

function apiError(msg) {
  const status = Number(msg.error_code) || null;
  const detail = msg.error_message || msg.error_type || 'unknown error';
  const type = msg.error_type || null;
  if (status === 400 && /strict/i.test(`${detail} ${type}`)) {
    return new SttError(`Soniox: ${detail}`, { status, fatal: true, code: 'strict_unsupported' });
  }
  return httpError(status, detail, type);
}

function httpError(status, detail, type = null) {
  const messages = {
    401: 'Soniox API key invalid or missing.',
    402: 'Soniox credit exhausted or spending limit reached.',
    403: 'Access denied by Soniox (API key permissions).',
    429: 'Too many requests to Soniox: connection limit reached.',
  };
  const fatal = status === 400 || status === 401 || status === 402 || status === 403;
  const text = messages[status] || `Soniox error${status ? ` ${status}` : ''}: ${String(detail).slice(0, 300)}`;
  return new SttError(text, { status, fatal, code: type });
}
