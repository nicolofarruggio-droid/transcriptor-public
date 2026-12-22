// Ids and speakers of a session (shared by the transcript assembler and the sessions store).
import { randomBytes } from 'node:crypto';

export const SPEAKER_COLORS = [
  '#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed',
  '#0891b2', '#dc2626', '#65a30d', '#c026d3', '#ea580c',
];

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
}

/** Adds a speaker to the session ("Speaker N", “Me” not counted) and returns it. */
export function createSpeaker(session, name, { isMe = false } = {}) {
  const used = new Set(session.speakers.map((s) => s.name));
  let n = session.speakers.filter((s) => !s.isMe).length + 1;
  while (!name && used.has(`Speaker ${n}`)) n += 1;
  const taken = new Set(session.speakers.map((s) => s.color));
  const speaker = {
    id: newId('spk'),
    name: name || `Speaker ${n}`,
    color: SPEAKER_COLORS.find((c) => !taken.has(c)) || SPEAKER_COLORS[session.speakers.length % SPEAKER_COLORS.length],
    isMe,
  };
  session.speakers.push(speaker);
  return speaker;
}
