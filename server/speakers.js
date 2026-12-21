// IDs and speakers: plain JavaScript with no Node.js imports, so the same code
// runs on the server and in the browser (the static demo assembles its
// transcript with server/transcript.js, which depends on this module).

export const SPEAKER_COLORS = [
  '#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed',
  '#0891b2', '#dc2626', '#65a30d', '#c026d3', '#ea580c',
];

/** A unique, sortable ID such as `s_m1abc2de4f9a0b1c`: prefix, timestamp, 4 random bytes. */
export function newId(prefix) {
  const random = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}${random}`;
}

/** Creates a new speaker with the next free "Speaker N" name and color. */
export function createSpeaker(session, name) {
  const used = new Set(session.speakers.map((s) => s.name));
  let n = session.speakers.filter((s) => !s.isMe).length + 1; // «Me» is not counted
  while (!name && used.has(`Speaker ${n}`)) n += 1;
  const taken = new Set(session.speakers.map((s) => s.color));
  const speaker = {
    id: newId('spk'),
    name: name || `Speaker ${n}`,
    color: SPEAKER_COLORS.find((c) => !taken.has(c)) || SPEAKER_COLORS[session.speakers.length % SPEAKER_COLORS.length],
    isMe: false,
  };
  session.speakers.push(speaker);
  return speaker;
}
