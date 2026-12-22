import { EventEmitter } from 'node:events';

/**
 * Error from a speech-to-text provider.
 * `fatal` errors (bad key, no credit, invalid request) are not retried.
 */
export class SttError extends Error {
  constructor(message, { status = null, fatal = false, code = null } = {}) {
    super(message);
    this.name = 'SttError';
    this.status = status;
    this.fatal = fatal;
    this.code = code;
  }
}

/**
 * Common interface of the provider clients. Events:
 *   'final'   (tokens)  newly finalized tokens, each sent once
 *   'interim' (tokens)  current provisional tokens (replace the previous set)
 *   'error'   (SttError)
 *   'close'   ({ code, reason })
 * Tokens: { text, startMs, endMs, speaker, lang }
 */
export class SttClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.rejected = false;
    // An 'error' event without listeners would crash the process: callers add
    // their own listener, this one only makes a late error harmless.
    this.on('error', () => {});
  }

  get isOpen() {
    return this.ws?.readyState === 1;
  }

  sendAudio(buffer) {
    if (this.isOpen) this.ws.send(buffer);
  }

  /** Forcefully closes the connection without waiting for pending results. */
  abort() {
    try {
      this.ws?.terminate();
    } catch {
      // already closed
    }
  }
}

/** Waits for the socket to close, or forces it closed after `timeoutMs`. */
export function waitForClose(ws, timeoutMs) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === 3) return resolve();
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      resolve();
    }, timeoutMs);
    ws.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Reads the body of a failed WebSocket upgrade (HTTP error) as text. */
export function readUpgradeError(res) {
  return new Promise((resolve) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      if (body.length < 4000) body += chunk;
    });
    res.on('end', () => resolve(body));
    res.on('error', () => resolve(body));
  });
}
