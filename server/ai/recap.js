// Summary of a conversation, written by Claude Haiku 5.5 when a recording stops
// (complete sessions only) or on request. A summary the user wrote or edited is
// never replaced automatically.
import { config, publicConfig } from '../config.js';
import { participantsText, transcriptText } from '../format.js';
import { describeAiError, fallbackParams, getAnthropic } from './client.js';
import { recapSystemPrompt } from './prompts.js';

const AUTO_DELAY_MS = Number(process.env.RECAP_DELAY_MS) || 2000; // after a recording stops
const MAX_TRANSCRIPT_CHARS = 1_500_000; // about 20 hours of conversation

export class RecapWriter {
  /**
   * @param {object} deps
   * @param {import('../store.js').SessionStore} deps.store
   * @param {(sessionId:string, msg:object)=>void} deps.broadcast
   */
  constructor({ store, broadcast }) {
    this.store = store;
    this.broadcast = broadcast;
    this.running = new Map(); // sessionId -> Promise<{recap, error}>
    this.timers = new Map();
  }

  isWriting(sessionId) {
    return this.running.has(sessionId);
  }

  forget(sessionId) {
    clearTimeout(this.timers.get(sessionId));
    this.timers.delete(sessionId);
  }

  /** Called when a recording stops: writes or refreshes the automatic summary. */
  afterRecording(session) {
    if (!this.shouldAutoWrite(session)) return;
    this.forget(session.id);
    const timer = setTimeout(() => {
      this.timers.delete(session.id);
      if (this.shouldAutoWrite(session)) this.write(session).catch(() => {});
    }, AUTO_DELAY_MS);
    timer.unref?.();
    this.timers.set(session.id, timer);
  }

  shouldAutoWrite(session) {
    if (session.mode !== 'full' || session.settings.autoRecap === false || !publicConfig().ai.configured) return false;
    if (session.recap?.source === 'manual') return false; // the user's own summary stays
    const basis = transcriptBasis(session);
    return basis.chars > 0 && session.recap?.basis !== basis.key;
  }

  /**
   * Writes the summary now and resolves to {recap, error}. `force` replaces a
   * summary the user saved before the request (never one saved while writing).
   */
  write(session, { force = false } = {}) {
    if (this.running.has(session.id)) return this.running.get(session.id);
    const run = (async () => {
      const startedAt = Date.now();
      const basis = transcriptBasis(session);
      this.broadcast(session.id, { type: 'recap', recap: session.recap, notes: session.recapNotes, writing: true, error: null });
      let error = null;
      try {
        const { text: transcript, omitted } = transcriptText(session, session.blocks, MAX_TRANSCRIPT_CHARS);
        if (!transcript.trim()) throw new Error('The transcript is empty.');
        const participants = participantsText(session);
        const user = [
          participants && `<participants>\n${participants}\n</participants>`,
          `<transcript>\n${omitted ? `(The first ${omitted} turns are omitted.)\n` : ''}${transcript}\n</transcript>`,
          'Write the summary of this conversation.',
        ]
          .filter(Boolean)
          .join('\n\n');
        const response = await getAnthropic().beta.messages.create({
          model: config.contextModel,
          max_tokens: 16000,
          system: recapSystemPrompt(session),
          messages: [{ role: 'user', content: user }],
          output_config: { effort: 'medium' },
          ...fallbackParams(config.contextModel),
        });
        if (response.stop_reason === 'refusal') throw new Error('The model did not write the summary.');
        const text = response.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('')
          .trim();
        if (!text) throw new Error('The model returned an empty summary.');
        const mine = session.recap?.source === 'manual';
        if (!mine || (force && session.recap.updatedAt < startedAt)) {
          session.recap = { text, source: 'auto', model: config.contextModel, updatedAt: Date.now(), basis: basis.key };
        }
        session.recapError = null;
      } catch (err) {
        console.error('[recap]', describeAiError(err));
        error = { message: describeAiError(err), at: Date.now() };
        session.recapError = error;
      } finally {
        this.running.delete(session.id);
      }
      await this.store.touch(session, { immediate: true });
      this.broadcast(session.id, { type: 'recap', recap: session.recap, notes: session.recapNotes, writing: false, error: session.recapError });
      return { recap: session.recap, error };
    })();
    this.running.set(session.id, run);
    return run;
  }
}

/** Identifies the transcript a summary was written from. */
function transcriptBasis(session) {
  const blocks = session.blocks.filter((b) => b.text?.trim());
  const chars = blocks.reduce((n, b) => n + b.text.length, 0);
  return { chars, key: `${blocks.length}:${chars}:${blocks.at(-1)?.id || ''}` };
}
