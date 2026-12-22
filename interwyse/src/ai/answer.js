// «Find the answer» for Interwyse. The app sends the selected passage, the
// whole transcript of the session up to it, the session's documents and notes
// (all kept on the user's device); Claude writes what to say, streamed back
// while it is written. The server keeps none of it; it only counts one answer.
//
// The public app uses Claude Haiku 5.5. A self-hosted copy can set
// ANSWER_MODEL=claude-opus-5-5: larger limits (the whole session, documents
// in full), web search with filtering, a fallback model.
import Anthropic from '@anthropic-ai/sdk';
import { answerSystemPrompt } from './prompts.js';
import { selectExcerpts } from '../docs/retrieve.js';

const MAX_CONTINUATIONS = 3;
const WEB_SEARCHES = 3;

/**
 * How much of the session goes into one request. Claude Haiku 5.5 costs five
 * times as much above 100K tokens, so its requests stay below; larger models
 * (Opus) take the whole session, as in the Transcriptor app.
 */
export function limitsFor(model) {
  if (/^claude-haiku/.test(model)) return { fullDocsChars: 160_000, excerptChars: 110_000, transcriptChars: 90_000, images: 6, pdfs: 2 };
  return { fullDocsChars: 600_000, excerptChars: 160_000, transcriptChars: 300_000, images: 20, pdfs: 5 };
}

/** Web search with result filtering exists on the larger models; the others use the basic one. */
function webSearchTool(model) {
  const filtering = /^claude-(opus-5|opus-4-[678]|fable-5|mythos-5|sonnet-5|sonnet-4-6)/.test(model);
  return { type: filtering ? 'web_search_20260209' : 'web_search_20250305', name: 'web_search', max_uses: WEB_SEARCHES };
}

/** On the models that have it, a declined request is answered by a fallback model. */
function fallbackParams(model) {
  return /^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {};
}

const clip = (text, n) => (text.length > n ? `${text.slice(0, n)}…` : text);
const escapeAttr = (text) => String(text).replace(/[<>"&]/g, ' ');

export class AnswerError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Checks and trims what the app sent. */
export function readRequest(body = {}, limits = limitsFor('claude-haiku-5-5')) {
  const str = (v, n) => String(v ?? '').slice(0, n);
  const question = str(body.question, 4000).trim();
  if (!question) throw new AnswerError(400, 'Choose the passage to answer.');
  const transcript = (Array.isArray(body.transcript) ? body.transcript : [])
    .slice(-2000)
    .map((b) => ({ speaker: str(b?.speaker, 80) || 'Speaker', text: str(b?.text, 8000), isMe: Boolean(b?.isMe) }))
    .filter((b) => b.text.trim());
  const documents = (Array.isArray(body.documents) ? body.documents : []).slice(0, 50).map((d) => ({
    name: str(d?.name, 200) || 'Document',
    text: str(d?.text, 2_000_000),
  })).filter((d) => d.text.trim());
  const files = (Array.isArray(body.files) ? body.files : []).slice(0, 20).filter((f) => typeof f?.data === 'string' && /^[A-Za-z0-9+/=]+$/.test(f.data.slice(0, 100)));
  const images = files.filter((f) => /^image\/(png|jpeg|webp|gif)$/.test(f.mediaType)).slice(-limits.images);
  const pdfs = files.filter((f) => f.mediaType === 'application/pdf').slice(-limits.pdfs);
  const earlier = (Array.isArray(body.earlier) ? body.earlier : []).slice(-6).map((e) => ({ question: str(e?.question, 300), answer: str(e?.answer, 700) }));
  return {
    question,
    speaker: str(body.speaker, 80) || 'Speaker',
    transcript,
    documents,
    images: images.map((f) => ({ name: str(f.name, 200), mediaType: f.mediaType, data: f.data })),
    pdfs: pdfs.map((f) => ({ name: str(f.name, 200), data: f.data })),
    earlier,
    settings: {
      instructions: str(body.instructions, 8000),
      answerLanguage: str(body.answerLanguage || 'auto', 10),
      webSearch: body.webSearch !== false,
    },
  };
}

function userText(req, limits) {
  const sections = [];
  const people = [...new Map(req.transcript.map((b) => [b.speaker, b.isMe])).entries()];
  if (people.length) sections.push(`<participants>\n${people.map(([name, me]) => `- ${name}${me ? ' (the user)' : ''}`).join('\n')}\n</participants>`);
  if (req.earlier.length) {
    sections.push(`<earlier_suggested_answers>\n${req.earlier.map((e) => `Question: ${clip(e.question, 300)}\nSuggested answer: ${clip(e.answer, 700)}`).join('\n\n')}\n</earlier_suggested_answers>`);
  }
  // The most recent part of the conversation, within the limit.
  let lines = req.transcript.map((b) => `${b.speaker}: ${b.text.trim()}`);
  let omitted = 0;
  while (lines.join('\n').length > limits.transcriptChars && lines.length > 1) {
    lines = lines.slice(1);
    omitted += 1;
  }
  sections.push(`<transcript>\n${omitted ? `(The first ${omitted} turns are omitted.)\n` : ''}${lines.join('\n')}\n</transcript>`);
  sections.push(`<selected_passage speaker="${escapeAttr(req.speaker)}">\n${req.question}\n</selected_passage>`);
  sections.push('Write both parts for the selected passage.');
  return sections.join('\n\n');
}

function documentBlocks(req, limits) {
  const blocks = [];
  for (const image of req.images) {
    blocks.push({ type: 'text', text: `Image from the user's documents: "${image.name}"` });
    blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } });
  }
  const total = req.documents.reduce((n, d) => n + d.text.length, 0);
  const excerpts = total > limits.fullDocsChars;
  const lead = req.transcript.slice(-2).map((b) => b.text).join('\n');
  const docs = excerpts ? selectExcerpts(req.documents, `${req.question}\n${lead}`, limits.excerptChars) : req.documents;
  for (const doc of docs) {
    blocks.push({
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: doc.text },
      title: doc.name,
      ...(excerpts ? { context: 'Excerpts selected as relevant to the question; other parts of the document are omitted.' } : {}),
      citations: { enabled: true },
    });
  }
  for (const pdf of req.pdfs) {
    blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.data }, title: pdf.name, citations: { enabled: true } });
  }
  if (blocks.length) blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
  return blocks;
}

function collectSources(message, sources) {
  for (const block of message.content || []) {
    if (block.type !== 'text' || !Array.isArray(block.citations)) continue;
    for (const c of block.citations) {
      if (c.type === 'web_search_result_location' && c.url) {
        if (!sources.has(c.url)) sources.set(c.url, { type: 'web', url: c.url, title: c.title || c.url });
      } else if (c.document_title || c.cited_text) {
        const quote = String(c.cited_text || '').trim().replace(/\s+/g, ' ').slice(0, 220);
        const key = `doc:${c.document_title}:${quote}`;
        if (!sources.has(key)) sources.set(key, { type: 'doc', title: c.document_title || 'Document', quote });
      }
    }
  }
}

export class Answerer {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} [opts.baseURL]  (tests)
   * @param {string} [opts.model]    default Claude Haiku 5.5
   */
  constructor({ apiKey, baseURL, model = 'claude-haiku-5-5' }) {
    this.client = new Anthropic({ apiKey, ...(baseURL ? { baseURL } : {}) });
    this.model = model;
    this.limits = limitsFor(model);
  }

  /**
   * Writes the answer. `emit(event, data)`: 'status' ({phase}), 'text' ({text}).
   * @returns {Promise<{text:string, sources:object[]}>}
   */
  async answer(req, emit, signal) {
    const params = {
      model: this.model,
      max_tokens: 16000,
      system: [{ type: 'text', text: answerSystemPrompt({ settings: req.settings }), cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [...documentBlocks(req, this.limits), { type: 'text', text: userText(req, this.limits) }] }],
      output_config: { effort: 'low' }, // speed matters most during an interview
      ...(req.settings.webSearch ? { tools: [webSearchTool(this.model)] } : {}),
      ...fallbackParams(this.model),
    };
    let text = '';
    const sources = new Map();
    for (let round = 0; round <= MAX_CONTINUATIONS; round += 1) {
      const stream = this.client.beta.messages.stream(params, { signal });
      stream.on('streamEvent', (event) => {
        if (event.type !== 'content_block_start') return;
        const type = event.content_block?.type;
        if (type === 'server_tool_use') emit('status', { phase: 'searching' });
        else if (type === 'web_search_tool_result') emit('status', { phase: 'reading' });
      });
      stream.on('text', (delta) => {
        text += delta;
        emit('text', { text: delta });
      });
      const message = await stream.finalMessage();
      collectSources(message, sources);
      if (message.stop_reason === 'refusal') throw new AnswerError(422, 'The AI did not answer this request.');
      if (message.stop_reason !== 'pause_turn') break;
      // A web search paused the answer: continue it.
      params.messages = [...params.messages, { role: 'assistant', content: message.content }];
    }
    return { text: text.trim(), sources: [...sources.values()].slice(0, 12) };
  }
}

/** Short Italian messages for the app. */
export function describeError(err) {
  if (err instanceof AnswerError) return err.message;
  if (err instanceof Anthropic.RateLimitError) return 'Too many requests right now: try again shortly.';
  if (err instanceof Anthropic.APIConnectionError) return 'The AI service is not responding: try again shortly.';
  return 'The answer failed: try again.';
}
