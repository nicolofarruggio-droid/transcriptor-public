// Live briefing of the conversation (topic, summary, key points, open
// questions, roles). Updated incrementally: each update sends Claude the
// previous briefing plus only the transcript added since the last update.
import { config, publicConfig } from '../config.js';
import { participantsText, transcriptLine } from '../format.js';
import { describeAiError, fallbackParams, getAnthropic } from './client.js';
import { CONTEXT_SCHEMA, contextSystemPrompt } from './prompts.js';

const MIN_INTERVAL_MS = Number(process.env.CONTEXT_INTERVAL_MS) || 15_000; // at most one automatic update every 15 s
const MIN_NEW_CHARS = 160; // about a sentence of new conversation
const FINAL_DELAY_MS = 1500; // after recording stops
const MAX_NEW_CHARS = 60_000; // per update
const ERROR_BACKOFF_MS = 90_000;

export class ContextTracker {
  /**
   * @param {object} deps
   * @param {import('../store.js').SessionStore} deps.store
   * @param {(sessionId:string, msg:object)=>void} deps.broadcast
   */
  constructor({ store, broadcast }) {
    this.store = store;
    this.broadcast = broadcast;
    this.states = new Map();
  }

  state(id) {
    if (!this.states.has(id)) {
      this.states.set(id, { running: null, timer: null, lastRun: 0, rerun: false, backoffUntil: 0 });
    }
    return this.states.get(id);
  }

  forget(sessionId) {
    const st = this.states.get(sessionId);
    if (st?.timer) clearTimeout(st.timer);
    this.states.delete(sessionId);
  }

  /** Called when the transcript changes; schedules an update when enough is new. */
  notify(session, { final = false } = {}) {
    if (session.mode === 'transcription' || session.settings.autoContext === false || !publicConfig().ai.configured) return;
    const st = this.state(session.id);
    const pending = pendingTranscript(session);
    if (!pending.text.trim()) return;
    if (st.running) {
      st.rerun = true;
      return;
    }
    const now = Date.now();
    let delay;
    if (final) delay = Math.max(FINAL_DELAY_MS, st.backoffUntil - now);
    else if (pending.text.length >= MIN_NEW_CHARS) {
      delay = Math.max(0, st.lastRun + MIN_INTERVAL_MS - now, st.backoffUntil - now);
    } else return;
    if (st.timer) {
      if (!final) return;
      clearTimeout(st.timer);
    }
    st.timer = setTimeout(() => {
      st.timer = null;
      this.update(session).catch(() => {});
    }, delay);
    st.timer.unref?.();
  }

  /**
   * Runs an update now. `rebuild` regenerates the briefing from the whole
   * transcript (manual "Refresh" button).
   */
  async update(session, { rebuild = false } = {}) {
    if (session.mode === 'transcription') return session.context; // no AI in this mode
    const st = this.state(session.id);
    if (st.running) {
      if (!rebuild) st.rerun = true;
      return st.running;
    }
    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    const pending = pendingTranscript(session, rebuild);
    if (!pending.text.trim()) return session.context;

    st.lastRun = Date.now();
    st.running = (async () => {
      try {
        const previous = rebuild ? null : session.context;
        const user = [
          participantsText(session) && `<participants>\n${participantsText(session)}\n</participants>`,
          `<previous_briefing>\n${previous?.summary ? JSON.stringify(briefingOnly(previous)) : 'none (start of the conversation)'}\n</previous_briefing>`,
          pending.earlier && `<earlier_lines>\n${pending.earlier}\n</earlier_lines>`,
          `<new_transcript>\n${pending.text}\n</new_transcript>`,
          'Return the updated briefing.',
        ]
          .filter(Boolean)
          .join('\n\n');

        const response = await getAnthropic().beta.messages.create({
          model: config.contextModel,
          max_tokens: 16000,
          system: contextSystemPrompt(session),
          messages: [{ role: 'user', content: user }],
          output_config: { effort: 'low', format: { type: 'json_schema', schema: CONTEXT_SCHEMA } },
          ...fallbackParams(config.contextModel),
        });
        if (response.stop_reason === 'refusal') throw new Error('The model did not update the context.');
        const text = response.content.find((b) => b.type === 'text')?.text || '';
        const data = JSON.parse(text);
        session.context = { ...briefingOnly(data), cursor: pending.cursor, updatedAt: Date.now(), error: null };
        st.backoffUntil = 0;
      } catch (err) {
        console.error('[context]', describeAiError(err));
        session.context = { ...(session.context || {}), error: describeAiError(err), errorAt: Date.now() };
        st.backoffUntil = Date.now() + ERROR_BACKOFF_MS;
      } finally {
        st.running = null;
        this.store.touch(session);
        this.broadcast(session.id, { type: 'context', context: session.context });
        if (st.rerun) {
          st.rerun = false;
          this.notify(session);
        }
      }
      return session.context;
    })();
    return st.running;
  }
}

function briefingOnly(c) {
  return {
    topic: c.topic || '',
    summary: c.summary || '',
    key_points: c.key_points || [],
    open_questions: c.open_questions || [],
    participants: c.participants || [],
  };
}

/**
 * Transcript added after the briefing's cursor ({blockId, offset}).
 * Returns the new text, a few already-covered lines for continuity, and the new cursor.
 */
export function pendingTranscript(session, fromStart = false) {
  const blocks = session.blocks.filter((b) => b.text?.trim());
  if (!blocks.length) return { text: '', earlier: '', cursor: null };

  let startIndex = 0;
  let offset = 0;
  const cursor = fromStart ? null : session.context?.cursor;
  if (cursor?.blockId) {
    const i = blocks.findIndex((b) => b.id === cursor.blockId);
    if (i >= 0) {
      startIndex = i;
      offset = Math.min(cursor.offset || 0, blocks[i].text.length);
      if (offset >= blocks[i].text.length) {
        startIndex = i + 1;
        offset = 0;
      }
    }
  }

  const lines = [];
  for (let i = startIndex; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (i === startIndex && offset > 0) {
      const rest = block.text.slice(offset).trim();
      if (rest) lines.push(`${transcriptLine(session, { ...block, text: '' })}(continues) …${rest}`);
    } else lines.push(transcriptLine(session, block));
  }
  let text = lines.join('\n');
  if (text.length > MAX_NEW_CHARS) text = `…${text.slice(-MAX_NEW_CHARS)}`;

  const earlier = blocks
    .slice(Math.max(0, startIndex - 3), startIndex)
    .map((b) => transcriptLine(session, b))
    .join('\n');
  const last = blocks[blocks.length - 1];
  return { text, earlier, cursor: { blockId: last.id, offset: last.text.length } };
}
