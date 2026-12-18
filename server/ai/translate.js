// Simultaneous translation: while a recording runs, Claude Haiku 5.5 translates
// what is being said into the session's chosen language, words still being
// recognized included, so the translation is written along with the original.
// The translation streams in word by word. When more words arrive while a
// request is running, a second one starts at once (at most two per block):
// whichever is newer wins, so the translation keeps up with the speaker.
// Works in both modes; it is the only AI feature of «Transcription only», and
// only when the user turns it on.
import { config, publicConfig } from '../config.js';
import { LANGUAGE_NAMES, describeAiError, getAnthropic } from './client.js';

const NATIVE_NAMES = { it: 'italiano', en: 'English', fr: 'français', es: 'español', de: 'Deutsch' };

/**
 * Still (mostly) the words that were spoken, not a translation: most of its words
 * are words of the source. Short texts are not judged.
 */
export function looksUntranslated(text, source) {
  const words = fold(text).split(' ').filter((w) => w.length > 2);
  if (words.length < 3) return false;
  const spoken = new Set(fold(source).split(' '));
  return words.filter((w) => spoken.has(w)).length / words.length >= 0.6;
}

const fold = (text) => String(text).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Removes a speaker label the model may still put in front ("Speaker 1:", "Interlocuteur 1 :"). */
function withoutSpeakerLabel(text, session) {
  let out = text;
  for (const speaker of session.speakers) {
    const name = speaker.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`^\\s*${name}\\s*:\\s*`, 'i'), '');
  }
  return out.replace(/^\s*(interlocut\w*|speaker|hablante|sprecher|gesprächspartner)\s*\d*\s*:\s*/i, '').trim();
}

// Gathers the words that arrive together before asking for a translation.
const DELAY_MS = Number(process.env.TRANSLATE_DELAY_MS) || 120;
const PARALLEL = 2; // requests at the same time for one block
const PARTIAL_EVERY_MS = 70; // how often a translation being written is sent

/**
 * The value of "translation" in a JSON object still being written,
 * e.g. '{"translation": "Good mor' -> 'Good mor'.
 */
export function partialTranslation(raw) {
  const m = /"translation"\s*:\s*"/.exec(raw);
  if (!m) return '';
  let out = '';
  for (let i = m.index + m[0].length; i < raw.length; i += 1) {
    const c = raw[i];
    if (c === '"') break;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    if (next === 'u') {
      const hex = raw.slice(i + 2, i + 6);
      if (hex.length < 4) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
    } else {
      out += { n: '\n', t: '\t', r: '', b: '', f: '' }[next] ?? next;
      i += 1;
    }
  }
  return out;
}
const CONTEXT_LINES = 3;

export class Translator {
  /**
   * @param {object} deps
   * @param {import('../store.js').SessionStore} deps.store
   * @param {(sessionId:string, msg:object)=>void} deps.broadcast
   * @param {(sessionId:string, blockId:string)=>string} [deps.pendingText] words of a block not final yet
   */
  constructor({ store, broadcast, pendingText = () => '' }) {
    this.store = store;
    this.broadcast = broadcast;
    this.pendingText = pendingText;
    this.jobs = new Map(); // key -> {timer, running, again, seq, shown}
    this.live = new Map(); // sessionId -> the phrase being spoken that has no block yet
    this.liveDone = new Map(); // sessionId -> its last translation
  }

  enabledFor(session) {
    return Boolean(session.settings.translateTo) && publicConfig().ai.configured;
  }

  /** The text of a block as it is shown now: final words, then the ones still being recognized. */
  sourceOf(session, block) {
    return `${block.text || ''}${this.pendingText(session.id, block.id)}`.trim();
  }

  /** A block's text changed. */
  notify(session, block) {
    if (!this.enabledFor(session) || !block) return;
    this.schedule(`b:${block.id}`, (claim) => this.runBlock(session, block, claim));
  }

  /** The words being recognized changed (`segments` as sent to the browser). */
  notifyInterim(session, segments) {
    if (!this.enabledFor(session)) return;
    for (const seg of segments) {
      if (!seg.attachTo) continue;
      const block = session.blocks.find((b) => b.id === seg.attachTo);
      if (block) this.notify(session, block);
    }
    const loose = segments.filter((s) => !s.attachTo);
    const text = loose.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
    this.live.set(session.id, { text, speakerId: loose[0]?.speakerId || null });
    if (text) this.schedule(`l:${session.id}`, (claim) => this.runLive(session, claim));
    else this.liveDone.delete(session.id);
  }

  /**
   * Up to PARALLEL requests per key. The task gets `claim()`: true while no newer
   * request has shown its translation (an older answer must not replace a newer one).
   */
  schedule(key, task) {
    let job = this.jobs.get(key);
    if (!job) {
      job = { timer: null, running: 0, again: false, seq: 0, shown: 0 };
      this.jobs.set(key, job);
    }
    if (job.timer) return; // already waiting: it will read the latest text
    if (job.running >= PARALLEL) {
      job.again = true;
      return;
    }
    job.timer = setTimeout(async () => {
      job.timer = null;
      job.running += 1;
      job.seq += 1;
      const seq = job.seq;
      const claim = () => {
        if (seq < job.shown) return false;
        job.shown = seq;
        return true;
      };
      try {
        await task(claim);
      } finally {
        job.running -= 1;
        if (job.again) {
          job.again = false;
          this.schedule(key, task);
        } else if (!job.running && !job.timer) {
          this.jobs.delete(key);
        }
      }
    }, DELAY_MS);
    job.timer.unref?.();
  }

  async runBlock(session, block, claim = () => true) {
    const target = session.settings.translateTo;
    const source = this.sourceOf(session, block);
    if (!target || !source) return;
    if (block.translation?.lang === target && block.translation.source === source) return;
    const current = () => session.settings.translateTo === target && session.blocks.includes(block);
    // While it is being written: only once it is longer than what is shown, to avoid flicker.
    const onPartial = (text) => {
      const shown = block.translation?.lang === target ? block.translation.text.length : 0;
      if (text.length <= shown || !current() || !claim()) return;
      this.broadcast(session.id, { type: 'translation', blockId: block.id, translation: { lang: target, text, source, partial: true } });
    };
    try {
      const text = await this.translate(session, block.speakerId, this.linesBefore(session, block), source, target, onPartial);
      // Still the same language and block (not deleted meanwhile), and no newer translation shown.
      if (!current() || !claim()) return;
      block.translation = { lang: target, text, source };
      this.store.touch(session);
      this.broadcast(session.id, { type: 'translation', blockId: block.id, translation: block.translation });
    } catch (err) {
      console.error('[translate]', describeAiError(err));
      this.broadcast(session.id, { type: 'translation', blockId: block.id, translation: block.translation || null, error: describeAiError(err) });
    }
  }

  async runLive(session, claim = () => true) {
    const target = session.settings.translateTo;
    const live = this.live.get(session.id);
    if (!target || !live?.text || this.liveDone.get(session.id)?.source === live.text) return;
    const source = live.text;
    const onPartial = (text) => {
      const shown = this.liveDone.get(session.id)?.text.length || 0;
      if (text.length <= shown || session.settings.translateTo !== target || !claim()) return;
      this.broadcast(session.id, { type: 'translation-live', translation: { lang: target, text, source, partial: true } });
    };
    try {
      const text = await this.translate(session, live.speakerId, this.linesBefore(session, null), source, target, onPartial);
      if (session.settings.translateTo !== target || !claim()) return;
      const translation = { lang: target, text, source };
      this.liveDone.set(session.id, translation);
      this.broadcast(session.id, { type: 'translation-live', translation });
    } catch (err) {
      console.error('[translate]', describeAiError(err));
    }
  }

  /** What was said just before a block (or the phrase being spoken), as context. */
  linesBefore(session, block) {
    const index = block ? session.blocks.indexOf(block) : session.blocks.length;
    return session.blocks
      .slice(Math.max(0, index - CONTEXT_LINES), Math.max(0, index))
      .filter((b) => b.text?.trim())
      .map((b) => b.text.trim());
  }

  async translate(session, speakerId, before, source, target, onPartial = () => {}) {
    const spoken = session.languages.length === 1 ? session.languages[0] : null;
    // Words written so far, shown unless they are still the original language.
    const partial = (raw) => {
      const text = withoutSpeakerLabel(raw, session);
      if (text && !(spoken !== target && (source.startsWith(text) || looksUntranslated(text, source)))) onPartial(text);
    };
    let text = await this.request(before, source, target, false, partial);
    // Came back in the language it was spoken in: ask once more, firmly.
    const spokenInTarget = session.languages.length === 1 && session.languages[0] === target;
    if (!spokenInTarget && (fold(text) === fold(source) || looksUntranslated(text, source))) {
      text = await this.request(before, source, target, true);
    }
    return withoutSpeakerLabel(text, session);
  }

  async request(before, source, target, again, onPartial = null) {
    const language = LANGUAGE_NAMES[target] || target;
    const native = NATIVE_NAMES[target] || language;
    const params = {
      model: config.contextModel,
      max_tokens: 4000,
      system: `You are a simultaneous interpreter for a live business meeting or call. You translate into ${language} (${native}) and only into ${language}: every translation you write is in ${language}, whatever language the passage is in (Italian, English, French, Spanish, German or a mix of them).

Translate only the text inside <passage>, all of it, as naturally as a professional interpreter would say it, keeping names, numbers and technical terms. The <earlier_lines> are what was said just before; they are there only to help you understand the passage: never translate them and never include them in your answer. Do not add speaker names, labels, quotation marks or comments.

The passage comes from live speech recognition while the person is still talking: it may stop mid-sentence or contain misheard words, so translate what was most likely meant and leave an unfinished sentence unfinished.`,
      messages: [
        {
          role: 'user',
          content: [
            before.length ? `<earlier_lines>\n${before.join('\n')}\n</earlier_lines>` : '',
            `<passage>\n${source}\n</passage>`,
            again
              ? `Your previous answer was not in ${language}. Translate only the passage into ${language} (${native}).`
              : `Translate only the passage into ${language} (${native}).`,
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ],
      // Speed matters more than depth here; the format keeps the answer to the passage alone.
      thinking: { type: 'disabled' },
      output_config: {
        effort: 'low',
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { translation: { type: 'string', description: `The passage only, translated into ${language}` } },
            required: ['translation'],
            additionalProperties: false,
          },
        },
      },
    };
    let response;
    if (onPartial) {
      // Streamed: the translation is shown while it is being written.
      const stream = getAnthropic().beta.messages.stream(params);
      let raw = '';
      let sentAt = 0;
      let sent = '';
      stream.on('text', (delta) => {
        raw += delta;
        const now = Date.now();
        if (now - sentAt < PARTIAL_EVERY_MS) return;
        const text = partialTranslation(raw).trim();
        if (!text || text === sent) return;
        sentAt = now;
        sent = text;
        onPartial(text);
      });
      response = await stream.finalMessage();
    } else {
      response = await getAnthropic().beta.messages.create(params);
    }
    if (response.stop_reason === 'refusal') throw new Error('The model did not translate this passage.');
    const raw = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    try {
      return String(JSON.parse(raw).translation || '').trim();
    } catch {
      throw new Error('Unreadable translation: retrying with the next words.');
    }
  }
}
