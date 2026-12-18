// "Find the answer": streams Claude's answer to the question in a transcript
// block, grounded on the session's documents, the conversation and (optionally)
// web search. Documents are sent as citable document blocks, so the answer can
// point back to the files and web pages it used.
import fs from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { selectExcerpts } from '../docs/retrieve.js';
import { contextText, formatTime, participantsText, speakerName, transcriptLine, transcriptText } from '../format.js';
import { storedFile } from '../store.js';
import { answerSystemPrompt } from './prompts.js';
import { splitAnswer } from '../../public/markdown.js';
import {
  EFFORT_BY_MODE,
  WEB_SEARCHES_BY_MODE,
  describeAiError,
  fallbackParams,
  getAnthropic,
  webSearchTool,
} from './client.js';

const MAX_CONTINUATIONS = 4;

/**
 * How much of the documents, transcript and images goes into one request.
 * Claude Haiku 5.5 costs five times as much for requests over 100K tokens, so
 * its requests stay below: about 45K tokens of documents (larger collections
 * are narrowed to the passages most relevant to the question), 25K of
 * transcript (the briefing covers what is older) and a few images. An agenda,
 * a proposal and a company profile still go in full.
 */
export function answerLimits(model) {
  if (/^claude-haiku/.test(model)) {
    return { fullDocsChars: Math.min(config.fullDocsCharLimit, 160_000), excerptChars: 110_000, transcriptChars: 90_000, images: 6 };
  }
  return { fullDocsChars: config.fullDocsCharLimit, excerptChars: 160_000, transcriptChars: 300_000, images: 20 };
}

/**
 * @param {object} args
 * @param {object} args.session
 * @param {object} args.block        transcript block holding the question
 * @param {string} [args.pendingText] words of that block not finalized yet
 * @param {import('../store.js').SessionStore} args.store
 * @param {AbortSignal} [args.signal]
 * @param {(event:string, data:object)=>void} args.emit
 * @returns {Promise<object>} the saved answer
 */
/**
 * Where the conversation is now: the last block and how much of it was said.
 * Kept with an answer, so that «Continue» can tell what was said after it.
 */
export function conversationMark(session) {
  const last = session.blocks.at(-1);
  return last ? { blockId: last.id, chars: last.text.length } : { blockId: null, chars: 0 };
}

/** What was said after a mark (the rest of that block, then the next ones), plus the words being said now. */
export function saidSince(session, mark, liveText = '') {
  const lines = [];
  const start = mark?.blockId ? session.blocks.findIndex((b) => b.id === mark.blockId) : -1;
  if (start >= 0) {
    const rest = session.blocks[start].text.slice(mark.chars).trim();
    if (rest) lines.push(`${speakerName(session, session.blocks[start].speakerId)} (continuing): ${rest}`);
  }
  for (const b of session.blocks.slice(start + 1)) if (b.text?.trim()) lines.push(transcriptLine(session, b));
  if (liveText.trim()) lines.push(`(being said right now) ${liveText.trim()}`);
  return lines.join('\n');
}

export async function findAnswer({ session, block, pendingText = '', question: confirmed = '', followUp = false, liveText = '', store, signal, emit }) {
  const model = config.answerModel;
  const limits = answerLimits(model);
  const mode = EFFORT_BY_MODE[session.settings.answerMode] ? session.settings.answerMode : 'fast';
  const passage = `${block.text}${pendingText}`.trim();
  // «Continue»: the next step of the same exchange, after the other person replied.
  const previous = followUp && session.answers[block.id]?.text ? session.answers[block.id] : null;
  // The question found in the recent conversation and confirmed (or corrected) by the user, if any.
  const asked = String(confirmed || previous?.question || '').trim().slice(0, 2000);
  const question = asked || passage;
  const steps = previous ? [...(previous.steps || []), { text: previous.text, at: previous.finishedAt || previous.createdAt }] : [];
  const newPart = previous ? saidSince(session, previous.seenUpTo, liveText) : '';
  const answer = {
    status: 'streaming',
    question,
    text: '',
    sources: [],
    queries: [],
    model,
    createdAt: Date.now(),
    seenUpTo: conversationMark(session),
    ...(steps.length ? { steps } : {}),
  };
  session.answers[block.id] = answer;

  const sources = new Map();
  try {
    const client = getAnthropic();
    emit('status', { phase: 'thinking' });

    // The passages of large documents are chosen for the question, what was said just before it and the topic.
    const index = session.blocks.indexOf(block);
    const lead = session.blocks.slice(Math.max(0, index - 2), index).map((b) => b.text).join('\n');
    const query = [question, lead, session.context?.topic || ''].join('\n');
    const documents = await documentBlocks(session, store, query, limits);
    const userText = previous
      ? buildFollowUpText(session, block, limits, asked, steps, newPart)
      : buildUserText(session, block, passage, limits, asked);
    const tools = session.settings.webSearch
      ? [webSearchTool(model, WEB_SEARCHES_BY_MODE[mode])]
      : [];

    const params = {
      model,
      max_tokens: 64000,
      system: [{ type: 'text', text: answerSystemPrompt(session), cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [...documents, { type: 'text', text: userText }] }],
      output_config: { effort: EFFORT_BY_MODE[mode] },
      ...(tools.length ? { tools } : {}),
      ...fallbackParams(model),
    };

    let message;
    const firstTurn = params.messages;
    try {
      message = await streamTurns(client, params, { signal, answer, sources, emit });
    } catch (err) {
      // Web search can be disabled for the organization: answer without it.
      if (!(params.tools && !answer.text && err instanceof Anthropic.BadRequestError && /web.?search/i.test(err.message))) {
        throw err;
      }
      delete params.tools;
      params.messages = firstTurn;
      answer.queries = [];
      emit('notice', { message: 'Web search is not available for this API key: answering without web search.' });
      message = await streamTurns(client, params, { signal, answer, sources, emit });
    }

    if (message?.stop_reason === 'refusal') {
      answer.status = 'error';
      answer.text = '';
      answer.error = 'The model did not answer this request.';
      emit('error', { message: answer.error, discard: true });
    } else {
      answer.status = 'done';
      answer.model = message?.model || model;
    }
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError || signal?.aborted) {
      answer.status = 'stopped';
    } else {
      console.error('[answer]', err);
      answer.status = 'error';
      answer.error = describeAiError(err);
      emit('error', { message: answer.error });
    }
  }

  answer.sources = [...sources.values()].slice(0, 12);
  answer.finishedAt = Date.now();
  store.touch(session);
  return answer;
}

/** Streams one answer, resuming server-side tool loops that pause. */
export async function streamTurns(client, params, { signal, answer, sources, emit }) {
  let message;
  for (let round = 0; round <= MAX_CONTINUATIONS; round += 1) {
    const stream = client.beta.messages.stream(params, { signal });
    stream.on('streamEvent', (event) => {
      if (event.type === 'content_block_start') {
        const type = event.content_block?.type;
        if (type === 'server_tool_use') emit('status', { phase: 'searching' });
        else if (type === 'web_search_tool_result') emit('status', { phase: 'reading' });
        else if (type === 'fallback') emit('notice', { message: 'Answer completed by a fallback model.' });
      }
    });
    stream.on('contentBlock', (content) => {
      if (content.type === 'server_tool_use' && content.name === 'web_search' && content.input?.query) {
        answer.queries.push(content.input.query);
        emit('status', { phase: 'searching', query: content.input.query });
      }
    });
    stream.on('text', (delta) => {
      if (!answer.text) emit('status', { phase: 'writing' });
      answer.text += delta;
      emit('delta', { text: delta });
    });
    message = await stream.finalMessage();
    collectSources(message, sources);
    logUsage(message);

    // A long server-side tool loop can pause: send the turn back to let it continue.
    if (message.stop_reason !== 'pause_turn') break;
    params.messages = [...params.messages, { role: 'assistant', content: message.content }];
  }
  return message;
}

function buildUserText(session, block, question, limits, asked = '') {
  const index = session.blocks.indexOf(block);
  const upTo = session.blocks.slice(0, index + 1);
  const { text: transcript, omitted } = transcriptText(session, upTo, limits.transcriptChars);
  const sections = [];

  const participants = participantsText(session);
  if (participants) sections.push(`<participants>\n${participants}\n</participants>`);

  const ctx = contextText(session.context);
  if (ctx) sections.push(`<conversation_briefing>\n${ctx}\n</conversation_briefing>`);

  // Answers suggested earlier, so a new answer tells the same story.
  const earlier = [];
  for (const prev of upTo.slice(0, -1)) {
    const a = session.answers[prev.id];
    if (a?.status !== 'done' || !a.text) continue;
    const { say } = splitAnswer(a.text);
    if (say) earlier.push(`Question: ${clip((a.question || prev.text).trim(), 300)}\nSuggested answer: ${clip(say, 700)}`);
  }
  if (earlier.length) sections.push(`<earlier_suggested_answers>\n${earlier.slice(-6).join('\n\n')}\n</earlier_suggested_answers>`);

  const note = omitted ? `(The first ${omitted} turns are omitted here; the briefing covers them.)\n` : '';
  sections.push(`<transcript>\n${note}${transcript}\n</transcript>`);

  sections.push(
    `<selected_passage speaker="${escapeAttr(speakerName(session, block.speakerId))}" time="${formatTime(block.t0)}">\n${question}\n</selected_passage>`,
  );
  if (asked) {
    sections.push(`<question_to_answer>\n${asked}\n</question_to_answer>`);
    sections.push('The user confirmed (and may have edited) the question to answer, found in the recent conversation: write both parts as the reply to <question_to_answer>, using the selected passage and the transcript as context.');
  } else {
    sections.push('Write both parts for the selected passage.');
  }
  return sections.join('\n\n');
}

/** «Continue»: the next step, after the other person replied to what was suggested. */
function buildFollowUpText(session, block, limits, asked, steps, newPart) {
  const { text: transcript, omitted } = transcriptText(session, session.blocks, limits.transcriptChars);
  const sections = [];
  const participants = participantsText(session);
  if (participants) sections.push(`<participants>\n${participants}\n</participants>`);
  const ctx = contextText(session.context);
  if (ctx) sections.push(`<conversation_briefing>\n${ctx}\n</conversation_briefing>`);
  const note = omitted ? `(The first ${omitted} turns are omitted here; the briefing covers them.)\n` : '';
  sections.push(`<transcript>\n${note}${transcript}\n</transcript>`);
  sections.push(`<question_to_answer>\n${asked || block.text}\n</question_to_answer>`);
  sections.push(
    `<your_previous_steps>\n${steps.map((s, i) => `Step ${i + 1}:\n${clip(s.text, 4000)}`).join('\n\n')}\n</your_previous_steps>`,
  );
  sections.push(`<said_since_your_last_step>\n${newPart || '(Nothing new has been transcribed yet.)'}\n</said_since_your_last_step>`);
  sections.push(
    'This is the next step of the same exchange. You suggested the previous steps (for example clarifying questions to ask first); the user went on, and <said_since_your_last_step> is what was said after your last step, including the other person\'s reply. Write both parts again for the next step: what the user should say now, building on that reply and on everything said so far. If the reply is not there yet, say so in one short sentence and give the essential of the previous step again.',
  );
  return sections.join('\n\n');
}

/**
 * Document blocks for the request: images, then documents. Small collections are
 * sent in full and cached across clicks; large ones are narrowed to the excerpts
 * relevant to the question (images are always sent, and stay cached).
 */
export async function documentBlocks(session, store, query, limits) {
  const docs = [];
  const images = [];
  for (const meta of session.documents) {
    if (meta.kind === 'pdf-scan' || meta.kind === 'image') {
      const file = storedFile(meta);
      try {
        const data = file && (await fs.readFile(path.join(store.docsDir(session.id), file))).toString('base64');
        if (data && meta.kind === 'image') images.push({ ...meta, data });
        else if (data) docs.push({ ...meta, pdf: data });
      } catch {
        // file missing: skip it
      }
      continue;
    }
    const text = await store.readDocText(session.id, meta.id);
    if (text.trim()) docs.push({ ...meta, text });
  }
  if (!docs.length && !images.length) return [];

  const textDocs = docs.filter((d) => d.text);
  const totalChars = textDocs.reduce((n, d) => n + d.text.length, 0);
  let selected = textDocs;
  let excerpts = false;
  if (totalChars > limits.fullDocsChars) {
    selected = selectExcerpts(textDocs, query, limits.excerptChars);
    excerpts = true;
  }

  const blocks = [];
  for (const image of images.slice(-limits.images)) {
    blocks.push({ type: 'text', text: `Image from the user's documents: "${image.name}"` });
    blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } });
  }
  const imageBlocks = blocks.length;
  for (const doc of selected) {
    blocks.push({
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: doc.text },
      title: doc.name,
      ...(excerpts ? { context: 'Excerpts selected as relevant to the question; other parts of the document are omitted.' } : {}),
      citations: { enabled: true },
    });
  }
  for (const doc of docs.filter((d) => d.pdf)) {
    blocks.push({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: doc.pdf },
      title: doc.name,
      citations: { enabled: true },
    });
  }
  if (blocks.length && !excerpts) blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
  else if (imageBlocks) blocks[imageBlocks - 1].cache_control = { type: 'ephemeral' };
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
        if (!sources.has(key)) {
          sources.set(key, {
            type: 'doc',
            title: c.document_title || 'Document',
            quote,
            page: c.start_page_number ?? null,
          });
        }
      }
    }
  }
}

function logUsage(message) {
  const u = message.usage || {};
  console.log(
    `[answer] ${message.model} stop=${message.stop_reason} in=${u.input_tokens ?? '?'} cache_read=${u.cache_read_input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens ?? '?'}`,
  );
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function escapeAttr(value) {
  return String(value).replace(/"/g, "'");
}
