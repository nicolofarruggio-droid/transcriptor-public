// Prepares the demo's data folder: one session, ready to record, with the
// meeting's documents, the user's notes and the participants' names.
import fs from 'node:fs/promises';
import path from 'node:path';
import { SessionStore, createSpeaker, newId } from '../server/store.js';
import { MEETING } from './meeting.js';

// Written in every demo data folder: only a folder with this mark (or an empty
// one) is ever emptied, so a mistyped --data never deletes real sessions.
const MARK = '.transcriptor-demo';

/**
 * Empties `dataDir` and writes the demo session into it.
 * @returns {Promise<{sessionId:string, folderId:string}>}
 */
export async function seedDemo(dataDir) {
  const existing = await fs.readdir(dataDir).catch(() => []);
  if (existing.length && !existing.includes(MARK)) {
    throw new Error(`${dataDir} is not empty and is not a demo data folder: choose another --data folder`);
  }
  await fs.rm(dataDir, { recursive: true, force: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, MARK), 'Data folder of the Transcriptor offline demo: recreated at every start.\n');
  const store = new SessionStore(dataDir);
  await store.init();
  const folder = await store.createFolder('Demo meetings', null);
  const session = await store.create({
    title: MEETING.title,
    languages: MEETING.languages,
    settings: { instructions: MEETING.instructions, keyterms: MEETING.keyterms, webSearch: true },
    folderId: folder.id,
  });
  // The voices as numbered by the speech-to-text service, already named by the user.
  for (const { label, name, isMe } of MEETING.speakers) {
    const speaker = createSpeaker(session, name);
    speaker.isMe = Boolean(isMe);
    session.speakerMap[label] = speaker.id;
  }
  for (const doc of MEETING.documents) {
    const id = newId('d');
    await store.writeDocText(session.id, id, doc.text);
    session.documents.push({
      id,
      name: doc.name,
      kind: 'text',
      size: Buffer.byteLength(doc.text),
      chars: doc.text.length,
      pages: null,
      createdAt: Date.now(),
    });
  }
  await store.touch(session, { immediate: true });
  store.flushAll();
  return { sessionId: session.id, folderId: folder.id };
}
