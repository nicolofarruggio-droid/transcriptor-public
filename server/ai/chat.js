// The assistant chat under the transcript (personal app only): the user asks
// questions about the conversation and Claude Opus 5.5 answers from the whole
// transcript, the live briefing, the session's documents and notes, and the
// earlier messages of the chat. The chat is kept with the session.
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { contextText, participantsText, transcriptText } from '../format.js';
import { answerLimits, conversationMark, documentBlocks, saidSince, streamTurns } from './answer.js';
import { chatSystemPrompt } from './prompts.js';
import { WEB_SEARCHES_BY_MODE, describeAiError, fallbackParams, getAnthropic, webSearchTool } from './client.js';

const HISTORY = 20; // earlier messages of the chat given as context
const MAX_QUESTION = 4000;

/**
 * Answers a question in the session's chat; saves both messages in session.chat.
 * `emit(event, data)`: 'status', 'delta' ({text}), 'notice'.
 * @returns {Promise<object>} the assistant's message
 */
export const FOLLOW_UP_TEXT = 'Continue: the reply is in the transcript.';

export async function askAssistant({ session, question: raw, followUp = false, liveText = '', store, signal, emit }) {
  session.chat ||= [];
  const earlier = session.chat.filter((m) => m.status !== 'error' && m.text).slice(-HISTORY);
  // «Continue»: what was said after the last reply (e.g. the other person's answer to a question suggested).
  const lastReply = [...earlier].reverse().find((m) => m.role === 'assistant');
  const newPart = followUp && lastReply ? saidSince(session, lastReply.seenUpTo, liveText) : '';
  const question = followUp ? FOLLOW_UP_TEXT : String(raw || '').trim().slice(0, MAX_QUESTION);
  const asked = { id: `msg_${crypto.randomUUID()}`, role: 'user', text: question, at: Date.now(), ...(followUp ? { followUp: true } : {}) };
  const reply = { id: `msg_${crypto.randomUUID()}`, role: 'assistant', text: '', status: 'streaming', sources: [], queries: [], at: Date.now(), model: config.chatModel, seenUpTo: conversationMark(session) };
  session.chat.push(asked, reply);
  store.touch(session);

  const sources = new Map();
  try {
    const model = config.chatModel;
    const limits = answerLimits(model);
    const documents = await documentBlocks(session, store, `${question}\n${session.context?.topic || ''}`, limits);
    const { text: transcript, omitted } = transcriptText(session, session.blocks, limits.transcriptChars);
    const sections = [];
    const participants = participantsText(session);
    if (participants) sections.push(`<participants>\n${participants}\n</participants>`);
    const briefing = contextText(session.context);
    if (briefing) sections.push(`<conversation_briefing>\n${briefing}\n</conversation_briefing>`);
    const note = omitted ? `(The first ${omitted} turns are omitted here; the briefing covers them.)\n` : '';
    sections.push(`<transcript>\n${note}${transcript || '(Nothing has been transcribed yet.)'}${liveText ? `\n(being said right now: ${liveText})` : ''}\n</transcript>`);
    if (earlier.length) {
      sections.push(`<earlier_chat>\n${earlier.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n\n')}\n</earlier_chat>`);
    }
    if (followUp) {
      sections.push(`<said_since_your_last_reply>\n${newPart || '(Nothing new has been transcribed yet.)'}\n</said_since_your_last_reply>`);
      sections.push(
        '<question>\nThe conversation went on after your last reply: <said_since_your_last_reply> is what was said since then, including the other person\'s reply. Continue with the next step: read it, then give what the user needs now, building on your last reply. If the reply is not there yet, say so in one short sentence.\n</question>',
      );
    } else sections.push(`<question>\n${question}\n</question>`);

    const tools = session.settings.webSearch ? [webSearchTool(model, WEB_SEARCHES_BY_MODE.balanced)] : [];
    const params = {
      model,
      max_tokens: 32000,
      system: [{ type: 'text', text: chatSystemPrompt(session), cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [...documents, { type: 'text', text: sections.join('\n\n') }] }],
      output_config: { effort: 'medium' },
      ...(tools.length ? { tools } : {}),
      ...fallbackParams(model),
    };
    let message;
    try {
      message = await streamTurns(getAnthropic(), params, { signal, answer: reply, sources, emit });
    } catch (err) {
      // Web search disabled for this API key: answer without it.
      if (!(params.tools && !reply.text && err instanceof Anthropic.BadRequestError && /web.?search/i.test(err.message))) throw err;
      delete params.tools;
      emit('notice', { message: 'Web search is not available for this API key: answering without web search.' });
      message = await streamTurns(getAnthropic(), params, { signal, answer: reply, sources, emit });
    }
    if (message?.stop_reason === 'refusal') {
      reply.status = 'error';
      reply.text = '';
      reply.error = 'The assistant did not answer this question.';
    } else {
      reply.status = 'done';
      reply.model = message?.model || model;
    }
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError || signal?.aborted) reply.status = 'stopped';
    else {
      console.error('[chat]', err);
      reply.status = 'error';
      reply.error = describeAiError(err);
    }
  }
  reply.sources = [...sources.values()].slice(0, 12);
  delete reply.queries;
  store.touch(session);
  return reply;
}
