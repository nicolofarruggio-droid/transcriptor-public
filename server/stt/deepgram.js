// Deepgram live streaming speech-to-text (WebSocket API).
// Docs: https://developers.deepgram.com/docs/live-streaming-audio
//
// One language selected  -> `language=<code>`: Deepgram transcribes only that language.
// Several languages      -> `language=multi` (code-switching) with a `language_hint`
//                           per selected language. Hints bias recognition but are not
//                           a hard restriction (use Soniox for strict multi-language).
import WebSocket from 'ws';
import { SttClient, SttError, waitForClose, readUpgradeError } from './base.js';

export class DeepgramClient extends SttClient {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} opts.url
   * @param {string} opts.model
   * @param {string[]} opts.languages
   * @param {string[]} [opts.keyterms]
   * @param {number} opts.sampleRate
   */
  constructor(opts) {
    super();
    this.opts = { keyterms: [], ...opts };
  }

  buildUrl() {
    const { url, model, languages, keyterms, sampleRate } = this.opts;
    const params = new URLSearchParams({
      model,
      encoding: 'linear16',
      sample_rate: String(sampleRate),
      channels: '1',
      punctuate: 'true',
      smart_format: 'true',
      diarize: 'true',
      interim_results: 'true',
      utterance_end_ms: '1000',
      vad_events: 'true',
    });
    if (languages.length === 1) {
      params.set('language', languages[0]);
      params.set('endpointing', '300');
    } else {
      params.set('language', 'multi');
      params.set('endpointing', '100'); // recommended for code-switching
      for (const lang of languages) params.append('language_hint', lang);
    }
    if (/^(nova-3|flux)/.test(model)) {
      for (const term of (keyterms || []).map((t) => String(t).trim()).filter(Boolean).slice(0, 50)) {
        params.append('keyterm', term);
      }
    }
    return `${url}?${params}`;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.buildUrl(), {
        headers: { Authorization: `Token ${this.opts.apiKey}` },
        handshakeTimeout: 10_000,
      });
      this.ws = ws;

      ws.on('open', () => {
        settled = true;
        resolve();
      });

      ws.on('unexpected-response', async (_req, res) => {
        this.rejected = true; // the 'error' emitted by terminate() below is expected
        const body = await readUpgradeError(res);
        const err = httpError(res.statusCode, res.headers['dg-error'] || body);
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
        const wrapped = err instanceof SttError ? err : new SttError(`Connection to Deepgram failed: ${err.message}`);
        if (!settled) {
          settled = true;
          reject(wrapped);
        } else this.emit('error', wrapped);
      });

      ws.on('close', (code, reason) => {
        if (!settled) {
          settled = true;
          reject(new SttError(`Deepgram closed the connection (${code}).`));
        }
        const text = reason?.toString() || '';
        if (code === 1008 || code === 1011) {
          this.emit('error', new SttError(`Deepgram: ${text || `connection closed (${code})`}`, { status: code }));
        }
        this.emit('close', { code, reason: text });
      });
    });
  }

  handleMessage(msg) {
    if (msg.type === 'Error' || msg.err_code) {
      this.emit('error', new SttError(`Deepgram: ${msg.description || msg.err_msg || msg.message || 'error'}`));
      return;
    }
    if (msg.type !== 'Results') return;
    const alt = msg.channel?.alternatives?.[0];
    const tokens = (alt?.words || []).map((w) => ({
      text: ` ${w.punctuated_word || w.word}`,
      startMs: Math.round((w.start ?? 0) * 1000),
      endMs: Math.round((w.end ?? 0) * 1000),
      speaker: w.speaker != null ? String(Number(w.speaker) + 1) : null,
      lang: w.language || alt?.languages?.[0] || null,
    }));
    if (msg.is_final) {
      if (tokens.length) this.emit('final', tokens);
      this.emit('interim', []);
    } else {
      this.emit('interim', tokens);
    }
  }

  keepAlive() {
    if (this.isOpen) this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
  }

  /** Turns everything heard so far into final results (used when pausing). */
  finalize() {
    if (this.isOpen) this.ws.send(JSON.stringify({ type: 'Finalize' }));
  }

  /** Flushes pending audio and waits for the last results. */
  async finish(timeoutMs = 6000) {
    if (this.isOpen) this.ws.send(JSON.stringify({ type: 'CloseStream' }));
    await waitForClose(this.ws, timeoutMs);
  }
}

function httpError(status, detail) {
  const messages = {
    401: 'Deepgram API key invalid or missing.',
    402: 'Deepgram credit exhausted.',
    403: 'Access denied by Deepgram (API key permissions).',
    429: 'Too many requests to Deepgram: connection limit reached.',
  };
  const fatal = status === 400 || status === 401 || status === 402 || status === 403;
  let text = messages[status];
  if (!text) {
    let info = String(detail || '');
    try {
      const parsed = JSON.parse(info);
      info = parsed.err_msg || parsed.message || info;
    } catch {
      // plain text
    }
    text = `Deepgram error${status ? ` ${status}` : ''}: ${info.slice(0, 300)}`;
  }
  return new SttError(text, { status, fatal });
}
