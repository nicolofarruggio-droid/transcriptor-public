// A stand-in for the claude.ai artifact runtime (`window.claude.use(...)`), used
// to test claude-ai/transcriptor.html outside claude.ai. Injected with
// Playwright's addInitScript; the test drives it through `window.__mock`.
// The store survives reloads (sessionStorage), like the real per-user store.
export function installClaudeMock(options = {}) {
  const KEY = '__mock_db';
  const opts = {
    answer: 'I have **five years** of experience with Python, mostly on APIs and data pipelines, as in the project [your example].\n\n===CONTEXT===\n- From the proposal: 5 years with Python, FastAPI and Django (Acme proposal.txt)\n- Possible question: a concrete project? Tell the result and the numbers.',
    ...options,
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const data = new Map(Object.entries(JSON.parse(sessionStorage.getItem(KEY) || '{}')));
  const persist = () => sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries(data)));
  const log = { db: [], dictation: [], sample: [], downloads: [], errors: [] };

  // ---- db ------------------------------------------------------------------
  const SEGMENT = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
  function check(path, wantDoc) {
    const parts = path.split('/');
    if (parts.some((p) => !SEGMENT.test(p) || p === '.' || p === '..')) throw new TypeError(`bad path ${path}`);
    if ((parts.length % 2 === 0) !== wantDoc) throw new TypeError(`wrong parity for ${wantDoc ? 'doc' : 'collection'}: ${path}`);
  }
  const snap = (path) => {
    const body = data.get(path);
    const id = path.split('/').pop();
    return { id, exists: body !== undefined, data: () => (body === undefined ? undefined : JSON.parse(JSON.stringify(body))), metadata: { fromCache: false, hasPendingWrites: false } };
  };
  const inFlight = new Map();
  function docRef(path) {
    check(path, true);
    const guard = async (op, fn) => {
      if (inFlight.get(path)) log.errors.push(`overlapping ${op} on ${path}`);
      inFlight.set(path, true);
      await sleep(5);
      try {
        return fn();
      } finally {
        inFlight.delete(path);
      }
    };
    return {
      id: path.split('/').pop(),
      path,
      get: async () => { await sleep(3); return snap(path); },
      set: (body) => guard('set', () => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw { code: 'invalid_argument', message: 'body must be an object' };
        const json = JSON.stringify(body);
        if (new TextEncoder().encode(json).length > 256 * 1024) throw { code: 'invalid_argument', message: 'document over 256 KiB' };
        data.set(path, JSON.parse(json));
        log.db.push({ op: 'set', path });
        persist();
      }),
      update: (body) => guard('update', () => {
        if (!data.has(path)) throw { code: 'invalid_argument', message: 'missing' };
        data.set(path, { ...data.get(path), ...JSON.parse(JSON.stringify(body)) });
        persist();
      }),
      delete: () => guard('delete', () => { data.delete(path); log.db.push({ op: 'delete', path }); persist(); }),
      collection: (name) => collRef(`${path}/${name}`),
      onSnapshot: (next) => { setTimeout(() => next(snap(path)), 5); return () => {}; },
    };
  }
  function collRef(path) {
    check(path, false);
    const depth = path.split('/').length + 1;
    const list = () => [...data.keys()].filter((k) => k.startsWith(`${path}/`) && k.split('/').length === depth).sort().map(snap);
    return {
      path,
      doc: (id) => docRef(`${path}/${id || Math.random().toString(36).slice(2)}`),
      add: async (body) => { const ref = docRef(`${path}/${Math.random().toString(36).slice(2)}`); await ref.set(body); return ref; },
      get: async () => { await sleep(3); const docs = list(); return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: { fromCache: false, hasPendingWrites: false } }; },
      where() { return this; },
      orderBy() { return this; },
      limit() { return this; },
      onSnapshot: (next) => { setTimeout(async () => next(await collRef(path).get()), 5); return () => {}; },
    };
  }
  const db = { doc: docRef, collection: collRef };

  // ---- dictation ---------------------------------------------------------------
  const handlers = { partial: new Set(), final: new Set(), state: new Set() };
  let state = 'idle';
  let stopping = null;
  const setState = (next, reason) => {
    state = next;
    for (const h of handlers.state) h(reason ? { state: next, reason } : { state: next });
  };
  const sub = (set, h) => { set.add(h); return () => set.delete(h); };
  const dictation = {
    start(o = {}) {
      log.dictation.push({ call: 'start', language: o.language, activation: navigator.userActivation?.isActive ?? null });
      const begin = async () => {
        if (stopping) await stopping;
        setState('starting');
        await sleep(20);
        setState('listening');
      };
      return begin();
    },
    stop() {
      log.dictation.push({ call: 'stop' });
      if (state === 'idle') return Promise.resolve();
      setState('finishing');
      stopping = sleep(20).then(() => { setState('idle', 'stopped'); stopping = null; });
      return stopping;
    },
    active: () => state !== 'idle',
    onPartial: (h) => sub(handlers.partial, h),
    onFinal: (h) => sub(handlers.final, h),
    onState: (h) => sub(handlers.state, h),
  };

  // ---- sample -------------------------------------------------------------
  async function sample(input, o = {}) {
    const text = typeof input === 'string' ? input : input.map((t) => t.content).join('\n');
    log.sample.push({ kind: 'text', input: text, model: o.model, modelTier: o.modelTier, effort: o.effort, cache: o.cache });
    let out = '';
    for (const piece of opts.answer.match(/.{1,12}/gs)) {
      await sleep(15);
      if (o.signal?.aborted) throw { code: 'cancelled', message: 'aborted', text: out };
      out += piece;
      o.onText?.({ text: out, delta: piece });
    }
    return { text: out, truncated: false, modelTierApplied: o.modelTier || 'default' };
  }
  sample.json = async (input, o = {}) => {
    log.sample.push({ kind: 'json', input, model: o.model, modelTier: o.modelTier, cache: o.cache });
    await sleep(20);
    if (input.includes('cannot tell voices apart')) {
      // Live analysis: answers by content, like the real model would.
      const speakers = [];
      for (const line of input.split('\n')) {
        const m = line.match(/^#(\d+) \[\? guess P\d+\] (.*)$/);
        if (m) speakers.push({ n: Number(m[1]), p: /Thank you for having us|Sure/.test(m[2]) ? 'P2' : 'P1' });
      }
      return {
        speakers,
        briefing: {
          topic: 'Experience with Python',
          summary: 'Call: the client asks the supplier about their experience.',
          key_points: ['Python project'],
          open_questions: ['Experience with Python'],
          participants: [{ name: 'Speaker 1', role: 'client' }],
        },
      };
    }
    throw { code: 'invalid_json', message: 'unexpected prompt' };
  };
  sample.limits = async () => ({ maxPromptBytes: 262144 });

  const user = { id: async () => 'u1', isOwner: async () => true, canEdit: async () => true, can: async () => true };
  const downloads = { save: async (req) => { log.downloads.push({ filename: req.filename, data: String(req.data) }); return 'saved'; } };
  const permissions = { state: async () => 'granted', request: async () => ({}), manage: async () => {} };
  const caps = { db, user, dictation, sample, downloads, permissions };

  window.claude = { use: (name) => new Promise((r) => setTimeout(() => r(caps[name] ?? null), 10)) };
  window.__mock = {
    log,
    db: data,
    dictation: {
      state: () => state,
      partial: (text) => { for (const h of handlers.partial) h({ text }); },
      final: (text) => { for (const h of handlers.partial) h({ text: '' }); for (const h of handlers.final) h({ text }); },
      end: (reason) => setState('idle', reason),
    },
  };
}
