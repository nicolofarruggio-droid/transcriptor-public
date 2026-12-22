// Turns the token stream of a speech-to-text provider into transcript blocks:
// one block per turn of a speaker ("Speaker 1: ..."), split again after
// a long pause, or every two sentences so that a long turn stays readable.
//
// Tokens are provider-neutral: { text, startMs, endMs, speaker, lang }, or carry
// `speakerId` (a session speaker) when the speaker was chosen by hand.
// `text` carries its own spacing (Soniox sends spaces as separate tokens,
// the Deepgram adapter prefixes every word with a space), so concatenating
// token texts in order rebuilds the transcript.
import { newId, createSpeaker } from './speakers.js';

const SPECIAL_TOKEN = /^<[a-z]+>$/i; // <end>, <fin>
const PUNCTUATION_ONLY = /^[.,;:!?…)\]}"'»”’%]+$/;
const SENTENCE_END = /[.!?…]["'”’»)\]]*$/;
const STARTS_UPPERCASE = /^\p{Lu}/u;
const WORD_GAP_MS = 300; // pieces of one word arrive back to back
// A block holds at most two sentences, then the same speaker continues in a new
// block. Speech without punctuation (or one endless sentence) is cut after
// MAX_WORDS words, about two sentences.
const MAX_SENTENCES = 2;
const MAX_WORDS = 32;

export class TranscriptAssembler {
  /**
   * @param {object} session  the live session object (blocks/speakers are mutated)
   * @param {object} opts
   * @param {number} [opts.pauseSplitMs]  pause that starts a new block for the same speaker
   * @param {number} [opts.maxBlockMs]    split long monologues at the next sentence end
   * @param {number} [opts.maxSentences]  sentences per block before the next one starts
   * @param {(audioMs:number)=>number} [opts.toWallClock]
   * @param {(block:object)=>void} [opts.onBlock]
   * @param {(segments:object[])=>void} [opts.onInterim]
   * @param {(speakers:object[])=>void} [opts.onSpeakers]
   */
  constructor(session, opts = {}) {
    this.session = session;
    this.pauseSplitMs = opts.pauseSplitMs ?? 2500;
    this.maxBlockMs = opts.maxBlockMs ?? 60_000;
    this.maxSentences = opts.maxSentences ?? MAX_SENTENCES;
    this.maxWords = opts.maxWords ?? MAX_WORDS;
    this.sentences = 0; // sentences finished in the open block
    this.atPhraseEnd = false; // the last final phrase ended (speech without punctuation)
    this.toWallClock = opts.toWallClock || (() => Date.now());
    this.onBlock = opts.onBlock || (() => {});
    this.onInterim = opts.onInterim || (() => {});
    this.onSpeakers = opts.onSpeakers || (() => {});
    this.openBlock = null;
    this.openStartMs = null;
    this.lastEndMs = null;
    this.pendingSpace = '';
    this.langCounts = new Map();
    this.interim = [];
  }

  /** A new provider connection starts its audio clock from zero. */
  resetTimeline() {
    this.closeBlock();
    this.lastEndMs = null;
  }

  /** The next final token starts a new block (used after pause/resume). */
  closeBlock() {
    this.openBlock = null;
    this.openStartMs = null;
    this.pendingSpace = '';
    this.langCounts = new Map();
    this.sentences = 0;
    this.atPhraseEnd = false;
  }

  /** The open block has enough sentences: the next one starts a new block. */
  blockFull(block = this.openBlock) {
    if (!block) return false;
    if (block.text.split(/\s+/).filter(Boolean).length >= this.maxWords) return true;
    return (this.atPhraseEnd || SENTENCE_END.test(block.text)) && this.sentences >= this.maxSentences;
  }

  /** Maps a provider speaker label ("1", "2", ...) to a session speaker, creating it if new. */
  speakerIdFor(label) {
    const key = String(label ?? '1');
    const mapped = this.session.speakerMap[key];
    if (mapped && this.session.speakers.some((s) => s.id === mapped)) return mapped;
    const speaker = createSpeaker(this.session);
    this.session.speakerMap[key] = speaker.id;
    this.onSpeakers(this.session.speakers);
    return speaker.id;
  }

  knownSpeaker(id) {
    return id && this.session.speakers.some((s) => s.id === id) ? id : null;
  }

  existingSpeakerId(label) {
    const mapped = this.session.speakerMap[String(label ?? '1')];
    return mapped && this.session.speakers.some((s) => s.id === mapped) ? mapped : null;
  }

  /**
   * Appends finalized tokens. Returns the blocks that changed.
   * @param {object[]} tokens
   * @param {{phrase?:boolean}} [opts] phrase: the tokens are a whole phrase (browser speech,
   *   often without punctuation), which counts as a sentence
   */
  addFinal(tokens, { phrase = false } = {}) {
    const changed = new Map();
    for (const tok of tokens) {
      const text = tok?.text ?? '';
      if (!text || SPECIAL_TOKEN.test(text.trim())) continue;
      if (!text.trim()) {
        // Keep spaces until we know whether the next word continues this block.
        if (this.openBlock) this.pendingSpace = ' ';
        continue;
      }

      const gap = this.lastEndMs != null && tok.startMs != null ? tok.startMs - this.lastEndMs : 0;
      const spaced = Boolean(this.pendingSpace) || /^\s/.test(text);
      let block = this.openBlock;
      const sameWord = Boolean(block) && this.continuesWord(text, spaced, gap, block);

      if (!sameWord) {
        const speakerId = this.knownSpeaker(tok.speakerId) || this.speakerIdFor(tok.speaker);
        const tooLong =
          block &&
          this.openStartMs != null &&
          tok.startMs != null &&
          tok.startMs - this.openStartMs > this.maxBlockMs &&
          SENTENCE_END.test(block.text);
        if (!block || block.speakerId !== speakerId || gap > this.pauseSplitMs || tooLong || this.blockFull(block)) {
          block = this.startBlock(speakerId, tok);
        }
      }

      if (!block.text) block.text = text.trimStart();
      // A new word (e.g. a new sentence sent without its space) is spaced from the last one.
      else block.text += ((this.pendingSpace || !sameWord) && !/^\s/.test(text) ? ' ' : '') + text;
      this.pendingSpace = '';
      this.atPhraseEnd = false;
      if (SENTENCE_END.test(text.trimEnd())) this.sentences += 1;

      if (tok.endMs != null) {
        this.lastEndMs = tok.endMs;
        block.t1 = this.toWallClock(tok.endMs);
      }
      if (tok.lang) this.countLanguage(block, tok.lang);
      changed.set(block.id, block);
    }
    if (phrase && this.openBlock && changed.size) {
      // Ended with its own punctuation: already counted.
      if (!SENTENCE_END.test(this.openBlock.text)) this.sentences += 1;
      this.atPhraseEnd = true;
    }
    for (const block of changed.values()) this.onBlock(block);
    return [...changed.values()];
  }

  /** Replaces the provisional (non-final) text shown after the last block. */
  setInterim(tokens) {
    const segments = [];
    let current = null;
    let spaceBefore = Boolean(this.pendingSpace);
    for (const tok of tokens) {
      const text = tok?.text ?? '';
      if (!text || SPECIAL_TOKEN.test(text.trim())) continue;
      if (!text.trim()) {
        spaceBefore = true;
        continue;
      }
      const wordStart = spaceBefore || /^\s/.test(text);
      const known = this.knownSpeaker(tok.speakerId);
      const label = known || String(tok.speaker ?? '1');
      if (!current || (wordStart && !PUNCTUATION_ONLY.test(text) && label !== current.label)) {
        current = {
          label,
          speakerId: known || this.existingSpeakerId(tok.speaker),
          startMs: tok.startMs ?? null,
          lead: wordStart,
          text: text.trimStart(),
        };
        segments.push(current);
      } else {
        current.text += (spaceBefore && !/^\s/.test(text) ? ' ' : '') + text;
      }
      spaceBefore = false;
    }

    const open = this.openBlock;
    const out = segments
      .map((seg, i) => {
        const gap = this.lastEndMs != null && seg.startMs != null ? seg.startMs - this.lastEndMs : 0;
        const attached =
          i === 0 && Boolean(open) && seg.speakerId === open.speakerId && gap <= this.pauseSplitMs && !this.blockFull(open);
        return {
          speakerId: seg.speakerId,
          text: attached && seg.lead ? ` ${seg.text}` : seg.text,
          attachTo: attached ? open.id : null,
        };
      })
      .filter((seg) => seg.text.trim());
    this.interim = out;
    this.onInterim(out);
    return out;
  }

  /** Provisional text currently attached to a block (spoken but not yet final). */
  interimFor(blockId) {
    return this.interim
      .filter((seg) => seg.attachTo === blockId)
      .map((seg) => seg.text)
      .join('');
  }

  continuesWord(text, spaced, gap, block) {
    if (PUNCTUATION_ONLY.test(text)) return true; // punctuation belongs to the previous word
    if (spaced) return false;
    if (gap > WORD_GAP_MS) return false;
    if (SENTENCE_END.test(block.text) && STARTS_UPPERCASE.test(text)) return false;
    return true;
  }

  startBlock(speakerId, tok) {
    const t0 = tok.startMs != null ? this.toWallClock(tok.startMs) : Date.now();
    const block = { id: newId('b'), speakerId, text: '', t0, t1: t0, lang: null };
    this.session.blocks.push(block);
    this.openBlock = block;
    this.openStartMs = tok.startMs ?? null;
    this.pendingSpace = '';
    this.langCounts = new Map();
    this.sentences = 0;
    this.atPhraseEnd = false;
    return block;
  }

  countLanguage(block, lang) {
    const code = String(lang).toLowerCase().split('-')[0];
    this.langCounts.set(code, (this.langCounts.get(code) || 0) + 1);
    let best = null;
    let bestCount = 0;
    for (const [code2, count] of this.langCounts) {
      if (count > bestCount) {
        best = code2;
        bestCount = count;
      }
    }
    block.lang = best;
  }
}
