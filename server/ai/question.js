// «Find the answer», first step: the question to answer. The user clicks on a
// block (one speaker's turn, which keeps growing while they talk): the last
// question or request in that block is found, as it is at that moment, so a
// click later on the same block finds the newer question. The conversation
// before it is only context (for references like «that project»). It comes
// back written as one clear question that the user can correct before the
// answer is looked for.
// Claude Haiku 5.5: about a second, a fraction of a cent.
import { config } from '../config.js';
import { contextText, transcriptLine } from '../format.js';
import { describeAiError, getAnthropic } from './client.js';

const RECENT_TURNS = 14;
const RECENT_CHARS = 6000;
const PASSAGE_CHARS = 12000; // a very long turn: its last part

const SYSTEM = `You help someone who is in a live business meeting or call that is transcribed automatically. They clicked on a passage because they have to reply now. The passage is one speaker's turn so far, and it may be long: the speaker may have talked about several things and asked several questions along the way.

- Find the LAST question or request in the selected passage: the one the user is expected to answer now. Earlier questions in the same passage count only if the last one is part of them (several questions asked together, to be answered together). It may be implicit ("tell me about…", "and on the previous project?").
- The earlier conversation is only context, to understand what the passage refers to. Use it for a question only if the selected passage contains none.
- Rewrite the question as one clear question, in the language it was asked in, as the speaker meant it: keep the names, numbers and details, complete it with what it refers to ("that project" -> which project), and fix obvious speech-recognition mistakes. Do not answer it.
- If there is no question at all, set found to false and write what the user most likely has to respond to.`;

const SCHEMA = {
  type: 'object',
  properties: {
    question: { type: 'string', description: 'The question to answer, written clearly' },
    found: { type: 'boolean', description: 'False when there is no recent question addressed to the user' },
  },
  required: ['question', 'found'],
  additionalProperties: false,
};

/**
 * @returns {Promise<{question:string, found:boolean}>}
 */
export async function findQuestion({ session, block, pendingText = '' }) {
  const index = session.blocks.indexOf(block);
  const earlier = session.blocks.slice(Math.max(0, index - RECENT_TURNS), index).filter((b) => b.text?.trim());
  let lines = earlier.map((b) => transcriptLine(session, b));
  while (lines.join('\n').length > RECENT_CHARS && lines.length) lines = lines.slice(1);
  // The clicked block as it is now: the words still being recognized included.
  const passage = transcriptLine(session, block, pendingText).slice(-PASSAGE_CHARS);
  const me = session.speakers.find((s) => s.isMe);
  const briefing = contextText(session.context);
  const content = [
    me ? `The user is "${me.name}".` : 'No participant is marked as the user: the user is the one who has to reply.',
    briefing ? `<conversation_briefing>\n${briefing}\n</conversation_briefing>` : '',
    lines.length ? `<earlier_conversation>\n${lines.join('\n')}\n</earlier_conversation>` : '',
    `<selected_passage>\n${passage}\n</selected_passage>`,
    'What is the last question in the selected passage, the one the user must answer now?',
  ].filter(Boolean).join('\n\n');

  const response = await getAnthropic().messages.create({
    model: config.contextModel,
    max_tokens: 2000,
    system: SYSTEM,
    messages: [{ role: 'user', content }],
    thinking: { type: 'disabled' },
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
  });
  const raw = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    const data = JSON.parse(raw);
    const question = String(data.question || '').trim();
    if (!question) throw new Error('empty');
    return { question: question.slice(0, 2000), found: data.found !== false };
  } catch {
    throw new Error('Could not identify the question.');
  }
}

export { describeAiError };
