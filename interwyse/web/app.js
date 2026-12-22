// Interwyse: the app. Sign in, sessions kept on this device, live
// transcription through the Interwyse server, «Find the answer».
import { renderMarkdown, splitAnswer } from './markdown.js';
import { Capture } from './capture.js';
import * as store from './store.js';

const $ = (sel) => document.querySelector(sel);
const LANGS = { en: 'English', it: 'Italian', fr: 'French', es: 'Spanish', de: 'German' };

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'html') node.innerHTML = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c.nodeType ? c : String(c));
  return node;
}

const state = {
  token: localStorage.getItem('iw-token'),
  me: null, // {user, balance, access}
  sessions: [],
  session: null,
  rec: { state: 'idle', startedAt: 0 },
  ws: null,
  capture: null,
  interim: [],
  answering: new Set(),
};

function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 4000);
}

/** This device for the one-free-trial-per-device rule (kept in the browser). */
function deviceId() {
  let id = localStorage.getItem('iw-device');
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem('iw-device', id);
  }
  return id;
}

function deviceName() {
  const ua = navigator.userAgent;
  const os = /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone' : 'Computer';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : 'browser';
  return `${browser} on ${os}`;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(state.token ? { authorization: `Bearer ${state.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => {
    throw new Error('The Interwyse server is not responding: check that it is running.');
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && state.token) {
    signOut(false);
    throw new Error('Please sign in again.');
  }
  if (!res.ok) throw Object.assign(new Error(data?.error || `Error ${res.status}`), { status: res.status, data });
  return data;
}

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------
let loginEmail = '';

$('#emailForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginError').textContent = '';
  $('#codeHint').textContent = '';
  loginEmail = e.target.email.value.trim();
  try {
    const res = await api('POST', '/v1/auth/code', { email: loginEmail });
    $('#emailForm').hidden = true;
    $('#codeForm').hidden = false;
    $('#codeHint').textContent = res.devCode
      ? `Test version: your code is ${res.devCode} (in the public version it is emailed to ${loginEmail}).`
      : `We sent a code to ${loginEmail}.`;
    $('#codeForm').code.focus();
  } catch (err) {
    $('#loginError').textContent = err.message;
  }
});

$('#codeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginError').textContent = '';
  try {
    const res = await api('POST', '/v1/auth/verify', {
      email: loginEmail,
      code: e.target.code.value,
      device: deviceName(),
      platform: 'web',
      deviceId: deviceId(),
    });
    state.token = res.token;
    localStorage.setItem('iw-token', res.token);
    e.target.reset();
    await enterApp();
    if (res.created && res.trial?.granted) toast('Welcome! Your free trial has started: 14 days, 1 hour of recording and 20 Find the answer.');
  } catch (err) {
    $('#loginError').textContent = err.message;
  }
});

$('#changeEmail').addEventListener('click', () => {
  $('#codeForm').hidden = true;
  $('#emailForm').hidden = false;
});

function signOut(callServer = true) {
  if (callServer && state.token) api('POST', '/v1/auth/sign-out').catch(() => {});
  stopRecording();
  state.token = null;
  state.me = null;
  state.session = null;
  localStorage.removeItem('iw-token');
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#emailForm').hidden = false;
  $('#codeForm').hidden = true;
  $('#codeHint').textContent = '';
}

// ---------------------------------------------------------------------------
// Account and balance
// ---------------------------------------------------------------------------
async function loadMe() {
  state.me = await api('GET', '/v1/me');
  renderAccount();
}

function minutes(s) {
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function renderAccount() {
  const me = state.me;
  if (!me) return;
  const { balance, access } = me;
  const box = $('#account');
  let plan;
  if (access.status === 'trial') {
    plan = `Free trial until ${new Date(balance.trial.endsAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`;
  } else if (access.status === 'subscribed') plan = 'Subscription active';
  else plan = 'No active subscription';
  const source = balance.trial || balance.plan;
  const bar = (left, total) => el('div', { class: 'bar' }, el('span', { style: `width:${total ? Math.round((100 * left) / total) : 0}%` }));
  box.replaceChildren(...[
    el('div', { class: 'email' }, me.user.email),
    el('div', { class: 'plan' }, plan),
    el('div', {}, `Recording: ${minutes(balance.left.seconds)}`),
    source ? bar(Math.min(balance.left.seconds, source.seconds.total), source.seconds.total) : null,
    el('div', {}, `Find the answer: ${balance.left.answers}`),
    source ? bar(Math.min(balance.left.answers, source.answers.total), source.answers.total) : null,
    access.paywall ? el('button', { class: 'btn btn-small btn-primary btn-block', type: 'button', onclick: () => showPaywall(access.paywall) }, access.paywall.offer === 'packs' ? 'Add a pack' : 'Subscribe') : null,
    el('button', { class: 'btn btn-small btn-ghost btn-block', type: 'button', onclick: () => signOut() }, 'Sign out'),
  ].filter(Boolean));
}

function showPaywall(paywall) {
  const plan = state.catalog?.plans?.[0];
  $('#paywallTitle').textContent = paywall.offer === 'packs' ? 'Add a pack' : 'Subscribe to Interwyse';
  $('#paywallText').textContent = paywall.message;
  $('#paywallOffer').textContent =
    paywall.offer === 'packs'
      ? 'Packs from 3 to 200 hours, with 20 Find the answer per hour, valid for 12 months.'
      : plan
        ? `€${(plan.priceCents / 100).toFixed(2)} per month: ${plan.seconds / 3600} hours of recording and ${plan.answers} Find the answer.`
        : '';
  $('#paywall').showModal();
}
$('#paywallClose').addEventListener('click', () => $('#paywall').close());

// ---------------------------------------------------------------------------
// Sessions (on this device)
// ---------------------------------------------------------------------------
async function enterApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  await loadMe();
  state.catalog = await api('GET', '/v1/catalog').catch(() => null);
  state.sessions = await store.listSessions(state.me.user.id);
  renderSessionList();
  if (state.sessions[0]) openSession(state.sessions[0].id);
  else renderSession();
}

function renderSessionList() {
  $('#sessionList').replaceChildren(
    ...state.sessions.map((s) =>
      el('button', { class: `session-item${state.session?.id === s.id ? ' active' : ''}`, type: 'button', onclick: () => openSession(s.id) },
        s.title,
        el('small', {}, `${new Date(s.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} · ${s.languages.map((l) => l.toUpperCase()).join(' ')}`),
      ),
    ),
  );
}

async function openSession(id) {
  if (state.rec.state !== 'idle') {
    toast('Stop the recording before switching sessions.');
    return;
  }
  state.session = await store.getSession(state.me.user.id, id);
  state.interim = [];
  renderSessionList();
  renderSession();
}

let saveTimer = null;
function save(now = false) {
  const s = state.session;
  if (!s) return;
  clearTimeout(saveTimer);
  const run = () => store.saveSession(s).then(() => {
    const i = state.sessions.findIndex((x) => x.id === s.id);
    if (i >= 0) state.sessions[i] = s;
    else state.sessions.unshift(s);
  });
  if (now) {
    saveTimer = null;
    return run();
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    run();
  }, 800);
}

$('#newSessionBtn').addEventListener('click', () => {
  if (state.rec.state !== 'idle') return toast('Stop the recording before creating a new session.');
  $('#langChoices').replaceChildren(
    ...Object.entries(LANGS).map(([code, name]) =>
      el('label', { class: 'chip' }, el('input', { type: 'checkbox', name: 'lang', value: code, checked: code === 'en' }), name),
    ),
  );
  $('#newForm').reset();
  $('#newForm').querySelector('input[value=en]').checked = true;
  $('#newDialog').showModal();
});

$('#newDialog').addEventListener('close', async () => {
  if ($('#newDialog').returnValue !== 'ok') return;
  const form = $('#newForm');
  const languages = [...form.querySelectorAll('input[name=lang]:checked')].map((i) => i.value);
  if (!languages.length) return toast('Choose at least one language.');
  const session = store.newSession(state.me.user.id, { title: form.title.value.trim(), languages });
  await store.saveSession(session);
  state.sessions.unshift(session);
  openSession(session.id);
});

$('#title').addEventListener('change', (e) => {
  state.session.title = e.target.value.trim() || state.session.title;
  save(true).then(renderSessionList);
});
$('#instructions').addEventListener('input', (e) => {
  state.session.instructions = e.target.value;
  save();
});
$('#deleteBtn').addEventListener('click', async () => {
  const s = state.session;
  if (!s || state.rec.state !== 'idle') return;
  if (!confirm(`Delete “${s.title}” from this device? This cannot be undone.`)) return;
  await store.deleteSession(state.me.user.id, s.id);
  state.sessions = state.sessions.filter((x) => x.id !== s.id);
  state.session = null;
  renderSessionList();
  renderSession();
});

function speaker(id) {
  return state.session?.speakers.find((s) => s.id === id) || null;
}
const timeOf = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function renderSession() {
  const s = state.session;
  $('#empty').hidden = Boolean(s);
  $('#session').hidden = !s;
  if (!s) return;
  if (document.activeElement !== $('#title')) $('#title').value = s.title;
  $('#langs').textContent = s.languages.map((l) => l.toUpperCase()).join(' · ');
  if (document.activeElement !== $('#instructions')) $('#instructions').value = s.instructions || '';
  renderBlocks();
  renderSpeakers();
  renderDocs();
  renderRec();
}

function renderBlocks() {
  const s = state.session;
  $('#blocks').replaceChildren(...s.blocks.map(blockNode));
  $('#placeholder').hidden = s.blocks.length > 0 || state.interim.length > 0;
  renderLive();
}

function blockNode(block) {
  const sp = speaker(block.speakerId);
  const answer = state.session.answers[block.id];
  return el('li', { class: 'block', id: `b-${block.id}`, style: `--spk:${sp?.color || '#8a91a5'}` },
    el('div', { class: 'block-head' },
      el('button', { class: 'who', type: 'button', title: 'Rename', onclick: () => renameSpeaker(block.speakerId) }, sp?.name || 'Speaker'),
      el('span', { class: 'time' }, timeOf(block.t0)),
      sp?.isMe ? null : el('button', { class: 'btn btn-small btn-primary find', type: 'button', disabled: state.answering.has(block.id), onclick: () => findAnswer(block.id) }, state.answering.has(block.id) ? 'Answering…' : 'Find the answer'),
    ),
    el('div', { class: 'text' }, block.text),
    answer ? answerNode(answer) : null,
  );
}

function answerNode(answer) {
  const { say, more } = splitAnswer(answer.text || '');
  return el('div', { class: 'answer' },
    answer.status ? el('div', { class: 'state' }, answer.status) : null,
    say ? el('div', { class: 'say', html: renderMarkdown(say) }) : null,
    more ? el('details', {}, el('summary', {}, 'More detail'), el('div', { html: renderMarkdown(more) })) : null,
    answer.sources?.length ? el('div', { class: 'sources' }, `Sources: ${answer.sources.map((x) => x.title).join(' · ')}`) : null,
    answer.error ? el('div', { class: 'err' }, answer.error) : null,
  );
}

function updateBlock(block) {
  const node = document.getElementById(`b-${block.id}`);
  if (node) node.replaceWith(blockNode(block));
  else {
    $('#blocks').append(blockNode(block));
    $('#placeholder').hidden = true;
  }
}

function renderLive() {
  const text = state.interim.map((seg) => seg.text).join(' ').trim();
  $('#live').hidden = !text;
  $('#live').textContent = text;
}

function renderSpeakers() {
  const s = state.session;
  $('#speakers').replaceChildren(
    ...(s.speakers.length ? s.speakers : []).map((sp) =>
      el('li', {},
        el('span', { class: 'swatch', style: `background:${sp.color}` }),
        el('input', { type: 'text', value: sp.name, 'aria-label': 'Nome', onchange: (e) => setSpeaker(sp.id, { name: e.target.value.trim() || sp.name }) }),
        el('label', {}, el('input', { type: 'checkbox', checked: sp.isMe, onchange: (e) => setSpeaker(sp.id, { isMe: e.target.checked }) }), 'This is me'),
      ),
    ),
  );
  if (!s.speakers.length) $('#speakers').append(el('li', { class: 'fine' }, 'They will appear when the conversation starts.'));
}

function setSpeaker(id, changes) {
  const s = state.session;
  if (changes.isMe) for (const sp of s.speakers) sp.isMe = false;
  Object.assign(s.speakers.find((sp) => sp.id === id), changes);
  save();
  renderSpeakers();
  renderBlocks();
}

function renameSpeaker(id) {
  const sp = speaker(id);
  if (!sp) return;
  const name = prompt('Name of this speaker:', sp.name);
  if (name && name.trim()) setSpeaker(id, { name: name.trim() });
}

// ---------------------------------------------------------------------------
// Documents (kept on this device with the session)
// ---------------------------------------------------------------------------
function renderDocs() {
  const docs = state.session.documents;
  $('#docs').replaceChildren(
    ...docs.map((d) =>
      el('li', {},
        el('span', { title: d.name }, d.name),
        el('button', { class: 'btn btn-small btn-ghost danger', type: 'button', onclick: () => removeDoc(d.id) }, 'Remove'),
      ),
    ),
  );
}

function removeDoc(id) {
  state.session.documents = state.session.documents.filter((d) => d.id !== id);
  save();
  renderDocs();
}

const toBase64 = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

$('#fileInput').addEventListener('change', async (e) => {
  const session = state.session;
  for (const file of e.target.files) {
    const form = new FormData();
    form.append('file', file);
    try {
      const res = await fetch('/v1/documents/extract', { method: 'POST', headers: { authorization: `Bearer ${state.token}` }, body: form });
      const doc = await res.json();
      if (!res.ok) throw new Error(doc.error || 'Unreadable document.');
      const entry = { id: crypto.randomUUID(), name: doc.name, kind: doc.kind, text: doc.text || '' };
      // Images and scanned PDFs: the file itself, sent with the questions.
      if (doc.kind === 'image' || doc.kind === 'pdf-scan') Object.assign(entry, { mediaType: doc.mediaType || file.type, data: await toBase64(file) });
      session.documents.push(entry);
      save();
      if (state.session === session) renderDocs();
    } catch (err) {
      toast(`${file.name}: ${err.message}`);
    }
  }
  e.target.value = '';
});

// ---------------------------------------------------------------------------
// Live transcription
// ---------------------------------------------------------------------------
function renderRec() {
  const live = state.rec.state !== 'idle';
  $('#recordBtn').classList.toggle('live', live);
  $('#recordLabel').textContent = state.rec.state === 'connecting' ? 'Starting…' : live ? 'Stop' : 'Start';
  $('#recordBtn').disabled = state.rec.state === 'connecting' || state.rec.state === 'stopping';
  $('#pauseBtn').hidden = !live || state.rec.state === 'connecting';
  $('#pauseBtn').textContent = state.rec.state === 'paused' ? 'Resume' : 'Pause';
  $('#mode').disabled = live;
  $('#recNote').textContent = $('#mode').value === 'headphones' && !live ? 'When it starts, share the call’s tab with its audio.' : '';
}

setInterval(() => {
  if (state.rec.state === 'live' || state.rec.state === 'paused') {
    const s = Math.floor((Date.now() - state.rec.startedAt) / 1000);
    $('#timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  } else $('#timer').textContent = '';
}, 500);

$('#mode').addEventListener('change', renderRec);
$('#recordBtn').addEventListener('click', () => (state.rec.state === 'idle' ? startRecording() : stopRecording(true)));
$('#pauseBtn').addEventListener('click', () => {
  if (!state.ws) return;
  if (state.rec.state === 'paused') {
    state.capture?.resume();
    state.ws.send(JSON.stringify({ type: 'resume' }));
  } else {
    state.capture?.pause();
    state.ws.send(JSON.stringify({ type: 'pause' }));
  }
});

async function startRecording() {
  const session = state.session;
  if (!state.me.access.canRecord) return showPaywall(state.me.access.paywall);
  const mode = $('#mode').value;
  state.rec = { state: 'connecting', startedAt: 0 };
  renderRec();
  const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/v1/live`);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;
  const fail = (message) => {
    toast(message);
    stopRecording(false);
  };
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: state.token }));
  ws.onerror = () => fail('The Interwyse server is not responding.');
  ws.onclose = () => {
    if (state.ws === ws && state.rec.state !== 'idle') fail('Connection lost: the recording has stopped.');
  };
  ws.onmessage = async (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'ready') {
      ws.send(JSON.stringify({ type: 'start', sessionId: session.id, languages: session.languages, speakers: session.speakers, speakerMap: session.speakerMap, mode }));
    } else if (msg.type === 'started') {
      session.speakers = msg.speakers;
      session.speakerMap = msg.speakerMap || session.speakerMap;
      renderSpeakers();
      const capture = new Capture({
        onFrame: (frame) => ws.readyState === 1 && ws.send(frame),
        onLevel: (level) => ($('#meterFill').style.width = `${Math.round(level * 100)}%`),
        onCallEnded: () => toast('Call sharing has ended: only the microphone is heard now.'),
      });
      try {
        await capture.start(mode);
      } catch (err) {
        capture.stop();
        ws.send(JSON.stringify({ type: 'stop' }));
        return fail(err.message);
      }
      state.capture = capture;
      state.rec = { state: 'live', startedAt: Date.now() };
      renderRec();
    } else if (msg.type === 'block') {
      const i = session.blocks.findIndex((b) => b.id === msg.block.id);
      if (i >= 0) session.blocks[i] = msg.block;
      else session.blocks.push(msg.block);
      save();
      if (state.session === session) updateBlock(msg.block);
    } else if (msg.type === 'interim') {
      state.interim = msg.segments;
      if (state.session === session) renderLive();
    } else if (msg.type === 'speakers') {
      // New speakers from the transcription; names given here are kept.
      for (const sp of msg.speakers) if (!session.speakers.some((x) => x.id === sp.id)) session.speakers.push(sp);
      session.speakerMap = msg.speakerMap;
      save();
      if (state.session === session) renderSpeakers();
    } else if (msg.type === 'balance') {
      if (state.me) {
        state.me.balance.left.seconds = msg.left.seconds;
        renderAccount();
      }
    } else if (msg.type === 'paused' || msg.type === 'resumed') {
      state.rec.state = msg.type === 'paused' ? 'paused' : 'live';
      renderRec();
    } else if (msg.type === 'limit') {
      if (msg.paywall) showPaywall(msg.paywall);
      else toast(msg.message);
    } else if (msg.type === 'stopped') {
      finishRecording();
    } else if (msg.type === 'error') {
      if (msg.paywall) showPaywall(msg.paywall);
      fail(msg.message);
    }
  };
}

function stopRecording(graceful) {
  state.capture?.stop();
  state.capture = null;
  if (graceful && state.ws?.readyState === 1) {
    state.ws.send(JSON.stringify({ type: 'stop' }));
    state.rec.state = 'stopping';
    renderRec();
    return;
  }
  finishRecording();
}

function finishRecording() {
  state.capture?.stop();
  state.capture = null;
  const ws = state.ws;
  state.ws = null;
  if (ws && ws.readyState <= 1) ws.close();
  state.rec = { state: 'idle', startedAt: 0 };
  state.interim = [];
  if (state.session) {
    save(true);
    renderLive();
    renderRec();
  }
  loadMe().catch(() => {});
}

// ---------------------------------------------------------------------------
// Find the answer
// ---------------------------------------------------------------------------
async function findAnswer(blockId) {
  const session = state.session;
  const index = session.blocks.findIndex((b) => b.id === blockId);
  const block = session.blocks[index];
  if (!block || state.answering.has(blockId)) return;
  const name = (id) => speaker(id)?.name || 'Speaker';
  const earlier = session.blocks
    .slice(0, index)
    .filter((b) => session.answers[b.id]?.text)
    .map((b) => ({ question: b.text, answer: splitAnswer(session.answers[b.id].text).say }));
  const body = {
    question: block.text,
    speaker: name(block.speakerId),
    transcript: session.blocks.slice(0, index + 1).map((b) => ({ speaker: name(b.speakerId), text: b.text, isMe: Boolean(speaker(b.speakerId)?.isMe) })),
    documents: session.documents.filter((d) => d.kind === 'text').map((d) => ({ name: d.name, text: d.text })),
    files: session.documents.filter((d) => d.data).map((d) => ({ name: d.name, mediaType: d.mediaType, data: d.data })),
    earlier,
    instructions: session.instructions || '',
  };
  const answer = { text: '', status: 'Thinking…', sources: [] };
  session.answers[blockId] = answer;
  state.answering.add(blockId);
  updateBlock(block);
  const redraw = () => state.session === session && updateBlock(block);
  try {
    const res = await fetch('/v1/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.paywall) showPaywall(data.paywall);
      throw new Error(data.error || 'The answer failed.');
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const event = /^event: (.+)$/m.exec(chunk)?.[1];
        const data = JSON.parse(/^data: (.+)$/m.exec(chunk)?.[1] || '{}');
        if (event === 'text') {
          answer.text += data.text;
          answer.status = '';
        } else if (event === 'status') answer.status = data.phase === 'searching' ? 'Searching the web…' : data.phase === 'reading' ? 'Reading the results…' : answer.status;
        else if (event === 'done') {
          answer.text = data.text;
          answer.sources = data.sources;
          answer.status = '';
          if (state.me) state.me.balance.left.answers = data.left.answers;
        } else if (event === 'error') throw new Error(data.message);
        redraw();
      }
    }
  } catch (err) {
    answer.status = '';
    answer.error = err.message;
  } finally {
    state.answering.delete(blockId);
    await save(true); // kept at once: the answer must not be lost
    redraw();
    loadMe().catch(() => {});
  }
}

// Anything not saved yet is saved when the page is hidden or closed.
addEventListener('pagehide', () => saveTimer && save(true));
document.addEventListener('visibilitychange', () => document.hidden && saveTimer && save(true));

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function init() {
  if (!state.token) {
    $('#login').hidden = false;
    return;
  }
  try {
    await enterApp();
  } catch {
    signOut(false);
  }
}
init();
