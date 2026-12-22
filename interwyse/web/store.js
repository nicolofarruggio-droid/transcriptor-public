// Sessions are kept on this device (IndexedDB), never on the server. Each
// account sees only its own: several people signing in on the same browser
// do not see each other's sessions.
const DB_NAME = 'interwyse';
const STORE = 'sessions';

let opening = null;
function open() {
  opening ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: 'id' });
      store.createIndex('user', 'userId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return opening;
}

async function run(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const result = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(result?.result ?? result);
    tx.onerror = () => reject(tx.error);
  });
}

export async function listSessions(userId) {
  const all = await run('readonly', (s) => s.index('user').getAll(userId));
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getSession(userId, id) {
  const session = await run('readonly', (s) => s.get(id));
  return session && session.userId === userId ? session : null;
}

export async function saveSession(session) {
  session.updatedAt = Date.now();
  await run('readwrite', (s) => s.put(session));
}

export async function deleteSession(userId, id) {
  const session = await getSession(userId, id);
  if (session) await run('readwrite', (s) => s.delete(id));
}

export function newSession(userId, { title, languages }) {
  const now = Date.now();
  return {
    id: `ses_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    userId,
    title: title || `Session of ${new Date(now).toLocaleDateString('en-GB')}`,
    languages,
    createdAt: now,
    updatedAt: now,
    speakers: [],
    speakerMap: {},
    blocks: [],
    answers: {},
    documents: [],
    instructions: '',
  };
}
