// Plain-text renderings of a session (prompts and export).
import { splitAnswer } from '../public/markdown.js';

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function speakerName(session, speakerId) {
  const speaker = session.speakers.find((s) => s.id === speakerId);
  return speaker ? speaker.name : 'Unknown';
}

export function transcriptLine(session, block, extraText = '') {
  const text = `${block.text}${extraText}`.trim();
  return `[${formatTime(block.t0)}] ${speakerName(session, block.speakerId)}: ${text}`;
}

/** Transcript lines, keeping the most recent ones when longer than `maxChars`. */
export function transcriptText(session, blocks, maxChars = Infinity) {
  const lines = blocks.filter((b) => b.text?.trim()).map((b) => transcriptLine(session, b));
  let total = 0;
  let from = lines.length;
  while (from > 0 && total + lines[from - 1].length + 1 <= maxChars) {
    from -= 1;
    total += lines[from].length + 1;
  }
  return { text: lines.slice(from).join('\n'), omitted: from };
}

export function participantsText(session) {
  if (!session.speakers.length) return '';
  const lines = session.speakers.map((s) => `- ${s.name}${s.isMe ? ' (this is the user)' : ''}`);
  if (!session.speakers.some((s) => s.isMe)) {
    lines.push('(No participant is marked as the user: infer it from context. The user is the one who has to respond.)');
  }
  return lines.join('\n');
}

export function contextText(context) {
  if (!context) return '';
  const parts = [];
  if (context.topic) parts.push(`Current topic: ${context.topic}`);
  if (context.summary) parts.push(`Summary: ${context.summary}`);
  if (context.key_points?.length) parts.push(`Key points:\n${context.key_points.map((p) => `- ${p}`).join('\n')}`);
  if (context.open_questions?.length) {
    parts.push(`Open questions:\n${context.open_questions.map((p) => `- ${p}`).join('\n')}`);
  }
  if (context.participants?.length) {
    parts.push(`Roles:\n${context.participants.map((p) => `- ${p.name}: ${p.role}`).join('\n')}`);
  }
  return parts.join('\n');
}

/** Plain-text transcript: only what was said, one turn per paragraph (no answers). */
export function exportText(session) {
  const out = [session.title];
  if (session.createdAt) {
    out.push(new Date(session.createdAt).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' }));
  }
  out.push('');
  for (const block of session.blocks) {
    const text = block.text?.trim();
    if (text) out.push(`${speakerName(session, block.speakerId)}: ${text}`, '');
  }
  return out.join('\n');
}

/** Markdown export of the whole session. */
export function exportMarkdown(session) {
  const out = [`# ${session.title}`, ''];
  const started = session.createdAt ? new Date(session.createdAt).toLocaleString('en-GB') : '';
  out.push(`Created: ${started} · Languages: ${session.languages.join(', ')}`, '');
  if (session.recap?.text) out.push('## Summary', '', session.recap.text.trim(), '');
  if (session.recapNotes?.text) out.push('## Personal notes', '', session.recapNotes.text.trim(), '');
  if (session.context?.summary) {
    out.push('## Context', '', session.context.summary, '');
    if (session.context.key_points?.length) {
      out.push(...session.context.key_points.map((p) => `- ${p}`), '');
    }
  }
  out.push('## Transcript', '');
  for (const block of session.blocks) {
    if (!block.text?.trim()) continue;
    out.push(`**${speakerName(session, block.speakerId)}** _(${formatTime(block.t0)})_: ${block.text.trim()}`, '');
    if (block.translation?.text) out.push(`_Translation (${block.translation.lang}):_ ${block.translation.text}`, '');
    const answer = session.answers[block.id];
    if (answer?.text) {
      const { say, more } = splitAnswer(answer.text);
      if (say) out.push(...say.split('\n').map((l) => `> ${l}`), '');
      if (more) out.push('_More context_', '', more, '');
    }
  }
  return out.join('\n');
}
