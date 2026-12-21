// Transcriptor server: REST API, real-time WebSocket channel and static UI.
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import { ROOT, LANGUAGE_CODES, config, getKeys, publicConfig, saveSettings } from './config.js';
import { MODES, SessionStore, createSpeaker, newId, storedFile } from './store.js';
import { SessionHub } from './live.js';
import { ContextTracker } from './ai/context.js';
import { RecapWriter } from './ai/recap.js';
import { Translator } from './ai/translate.js';
import { findAnswer } from './ai/answer.js';
import { askAssistant } from './ai/chat.js';
import { findQuestion } from './ai/question.js';
import { UnsupportedDocumentError, extractDocument } from './docs/extract.js';
import { IMAGE_EXTENSIONS } from './docs/image.js';
import { exportMarkdown, exportText } from './format.js';
import { mergeVoiceprints } from './voices.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** @param {{voiceEngine?: Function}} [options] voiceEngine replaces the voice recognition (tests) */
export async function createServer(options = {}) {
  const store = new SessionStore(config.dataDir);
  await store.init();

  let tracker;
  let recapper;
  let translator;
  const hub = new SessionHub({
    store,
    options: { pauseSplitMs: config.pauseSplitMs },
    onTranscriptChange: (session, opts) => {
      tracker.notify(session, opts);
      if (opts?.final) recapper.afterRecording(session); // a recording has just stopped
    },
    onBlockChange: (session, block) => translator.notify(session, block),
    onInterimChange: (session, segments) => translator.notifyInterim(session, segments),
    ...(options.voiceEngine ? { voiceEngine: options.voiceEngine } : {}),
  });
  const broadcast = (id, msg) => hub.broadcast(id, msg);
  tracker = new ContextTracker({ store, broadcast });
  recapper = new RecapWriter({ store, broadcast });
  translator = new Translator({ store, broadcast, pendingText: (sessionId, blockId) => hub.interimFor(sessionId, blockId) });
  const activeAnswers = new Map(); // blockId -> AbortController
  const activeChats = new Map(); // sessionId -> AbortController of the assistant's answer

  const app = express();
  app.disable('x-powered-by');
  app.use(guardLocalRequests);
  app.use(express.json({ limit: '5mb' }));
  app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));
  // Diagrams and drawings in the answers, served locally (works offline).
  app.get('/vendor/mermaid.min.js', (_req, res) => res.sendFile(path.join(ROOT, 'node_modules/mermaid/dist/mermaid.min.js')));
  app.get('/vendor/purify.min.js', (_req, res) => res.sendFile(path.join(ROOT, 'node_modules/dompurify/dist/purify.min.js')));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.maxUploadBytes, files: 10 },
    defParamCharset: 'utf8', // browsers send UTF-8 file names
  });

  async function loadSession(req) {
    const session = await store.get(req.params.id);
    if (!session) throw new HttpError(404, 'Session not found.');
    return session;
  }

  function validFolder(id) {
    if (id === null || id === '') return null;
    if (!store.folderExists(id)) throw new HttpError(400, 'Folder not found.');
    return id;
  }

  // ---- configuration --------------------------------------------------------
  app.get('/api/config', (_req, res) => {
    res.json(publicConfig());
  });

  app.put('/api/settings', (req, res) => {
    const body = req.body || {};
    const patch = {};
    for (const key of ['anthropicApiKey', 'sonioxApiKey', 'deepgramApiKey']) {
      if (typeof body[key] === 'string') patch[key] = body[key].trim();
    }
    if (body.sttProvider !== undefined) {
      if (!['', 'soniox', 'deepgram'].includes(body.sttProvider)) throw new HttpError(400, 'Invalid service.');
      patch.sttProvider = body.sttProvider;
    }
    saveSettings(patch);
    res.json(publicConfig());
  });

  // ---- sessions -----------------------------------------------------------
  // ?q=text searches titles, transcripts, answers, briefings and document names.
  app.get('/api/sessions', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    const list = q ? await store.search(q) : store.list();
    res.json(list.map((s) => ({ ...s, recording: hub.isRecording(s.id) })));
  });

  app.post('/api/sessions', async (req, res) => {
    const body = req.body || {};
    const languages = validLanguages(body.languages);
    const settings = validSettings(body.settings || {});
    const mode = validMode(body.mode ?? 'full');
    const folderId = validFolder(body.folderId ?? null);
    const session = await store.create({ title: cleanText(body.title, 120), languages, settings, mode, folderId });
    res.status(201).json(session);
  });

  app.get('/api/sessions/:id', async (req, res) => {
    const session = await loadSession(req);
    const { voiceprints, ...shown } = session; // voices stay on this computer's server
    res.json({ ...shown, recording: hub.isRecording(session.id), recapWriting: recapper.isWriting(session.id) });
  });

  app.patch('/api/sessions/:id', async (req, res) => {
    const session = await loadSession(req);
    const body = req.body || {};
    const speakerCount = session.speakers.length;
    // Everything is checked first, so a refused request changes nothing.
    const recording = hub.isRecording(session.id);
    const languages = body.languages === undefined ? undefined : validLanguages(body.languages);
    if (languages && recording) throw new HttpError(409, 'Stop recording before changing the languages.');
    const settings = body.settings === undefined ? undefined : validSettings(body.settings);
    const folderId = body.folderId === undefined ? undefined : validFolder(body.folderId);
    const mode = body.mode === undefined ? undefined : validMode(body.mode);
    if (mode && mode !== session.mode && recording) throw new HttpError(409, 'Stop recording before changing the mode.');
    if (body.currentSpeakerId !== undefined && !session.speakers.some((s) => s.id === body.currentSpeakerId)) {
      throw new HttpError(400, 'Invalid speaker.');
    }

    if (body.title !== undefined) session.title = cleanText(body.title, 120) || session.title;
    if (languages) session.languages = languages;
    const translationStarts = settings?.translateTo && settings.translateTo !== session.settings.translateTo;
    if (settings) session.settings = { ...session.settings, ...settings };
    // Turned on (or another language): the last few blocks are translated too.
    if (translationStarts) for (const b of session.blocks.filter((x) => x.text?.trim()).slice(-5)) translator.notify(session, b);
    if (folderId !== undefined) session.folderId = folderId;
    if (body.currentSpeakerId !== undefined) session.currentSpeakerId = body.currentSpeakerId;
    if (mode) {
      session.mode = mode;
      if (mode === 'transcription') {
        // Without voice recognition the user picks who is speaking: make sure there is someone to pick.
        if (!session.speakers.length) {
          createSpeaker(session, 'Speaker 1');
          createSpeaker(session, 'Me').isMe = true;
        }
        if (!session.speakers.some((s) => s.id === session.currentSpeakerId)) {
          session.currentSpeakerId = (session.speakers.find((s) => !s.isMe) || session.speakers[0]).id;
        }
      }
    }
    // Moving a session or choosing who speaks does not count as editing it.
    const bump = Object.keys(body).some((key) => !['folderId', 'currentSpeakerId'].includes(key));
    await store.touch(session, { immediate: true, bump });
    if (session.speakers.length !== speakerCount) hub.broadcast(session.id, { type: 'speakers', speakers: session.speakers });
    hub.broadcast(session.id, {
      type: 'session',
      title: session.title,
      languages: session.languages,
      settings: session.settings,
      mode: session.mode,
      folderId: session.folderId,
      currentSpeakerId: session.currentSpeakerId || null,
    });
    res.json({ ...session, recording: hub.isRecording(session.id) });
  });

  app.delete('/api/sessions/:id', async (req, res) => {
    const session = await loadSession(req);
    await hub.recorders.get(session.id)?.stop();
    tracker.forget(session.id);
    recapper.forget(session.id);
    await store.delete(session.id);
    res.json({ ok: true });
  });

  app.get('/api/sessions/:id/export.md', async (req, res) => {
    const session = await loadSession(req);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentName(session, 'md'));
    res.send(exportMarkdown(session));
  });

  // Plain text: only what was said, without the answers.
  app.get('/api/sessions/:id/export.txt', async (req, res) => {
    const session = await loadSession(req);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentName(session, 'txt'));
    res.send(exportText(session));
  });

  // ---- summary and personal notes ------------------------------------------
  // {text}: the summary, written or pasted by the user (empty removes it).
  // {notes}: the user's personal notes, never touched by the AI.
  app.put('/api/sessions/:id/recap', async (req, res) => {
    const session = await loadSession(req);
    const body = req.body || {};
    if (body.text === undefined && body.notes === undefined) throw new HttpError(400, 'Nothing to save.');
    if (body.text !== undefined) {
      const text = cleanText(body.text, 200_000, true);
      session.recap = text ? { text, source: 'manual', updatedAt: Date.now() } : null;
      session.recapError = null;
    }
    if (body.notes !== undefined) {
      const notes = cleanText(body.notes, 200_000, true);
      session.recapNotes = notes ? { text: notes, updatedAt: Date.now() } : null;
    }
    await store.touch(session, { immediate: true });
    hub.broadcast(session.id, {
      type: 'recap',
      recap: session.recap,
      notes: session.recapNotes,
      writing: recapper.isWriting(session.id),
      error: session.recapError,
    });
    res.json({ recap: session.recap, notes: session.recapNotes });
  });

  // Written by Claude Haiku 5.5 now (complete mode).
  app.post('/api/sessions/:id/recap/generate', async (req, res) => {
    const session = await loadSession(req);
    if (session.mode === 'transcription') throw new HttpError(400, TRANSCRIPTION_ONLY);
    if (!publicConfig().ai.configured) throw new HttpError(400, 'An Anthropic API key is needed to write the summary.');
    if (!session.blocks.some((b) => b.text?.trim())) throw new HttpError(400, 'The transcript is still empty.');
    const { recap, error } = await recapper.write(session, { force: true });
    if (error) throw new HttpError(502, error.message);
    res.json({ recap });
  });

  // ---- folders --------------------------------------------------------------
  app.get('/api/folders', (_req, res) => {
    res.json(store.listFolders());
  });

  // {name, parentId}: parentId puts the new folder inside another one.
  app.post('/api/folders', async (req, res) => {
    const name = cleanText(req.body?.name, 80);
    if (!name) throw new HttpError(400, 'Give the folder a name.');
    const parentId = validFolder(req.body?.parentId ?? null);
    res.status(201).json(await store.createFolder(name, parentId));
  });

  // Renames ({name}) and/or moves ({parentId}, null = top level) a folder.
  app.patch('/api/folders/:folderId', async (req, res) => {
    const id = req.params.folderId;
    if (!store.folderExists(id)) throw new HttpError(404, 'Folder not found.');
    const body = req.body || {};
    const patch = {};
    if (body.name !== undefined) {
      patch.name = cleanText(body.name, 80);
      if (!patch.name) throw new HttpError(400, 'Give the folder a name.');
    }
    if (body.parentId !== undefined) {
      const parentId = validFolder(body.parentId);
      if (parentId && store.isInside(parentId, id)) {
        throw new HttpError(400, 'A folder cannot go inside itself or one of its subfolders.');
      }
      patch.parentId = parentId;
    }
    if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change.');
    res.json(await store.updateFolder(id, patch));
  });

  // The sessions and subfolders of a deleted folder move up one level.
  app.delete('/api/folders/:folderId', async (req, res) => {
    const result = await store.deleteFolder(req.params.folderId);
    if (!result) throw new HttpError(404, 'Folder not found.');
    res.json({ ok: true, ...result });
  });

  // ---- speakers -------------------------------------------------------------
  app.post('/api/sessions/:id/speakers', async (req, res) => {
    const session = await loadSession(req);
    const speaker = createSpeaker(session, cleanText(req.body?.name, 60) || undefined);
    store.touch(session);
    hub.broadcast(session.id, { type: 'speakers', speakers: session.speakers });
    res.status(201).json({ speaker, speakers: session.speakers });
  });

  app.patch('/api/sessions/:id/speakers/:speakerId', async (req, res) => {
    const session = await loadSession(req);
    const speaker = session.speakers.find((s) => s.id === req.params.speakerId);
    if (!speaker) throw new HttpError(404, 'Speaker not found.');
    const body = req.body || {};
    if (body.name !== undefined) speaker.name = cleanText(body.name, 60) || speaker.name;
    if (body.color !== undefined && /^#[0-9a-f]{6}$/i.test(body.color)) speaker.color = body.color;
    if (body.isMe !== undefined) {
      if (body.isMe) for (const s of session.speakers) s.isMe = false;
      speaker.isMe = Boolean(body.isMe);
    }
    store.touch(session);
    hub.broadcast(session.id, { type: 'speakers', speakers: session.speakers });
    res.json({ speakers: session.speakers });
  });

  // Merges a speaker into another one: all their blocks change owner.
  app.post('/api/sessions/:id/speakers/:speakerId/merge', async (req, res) => {
    const session = await loadSession(req);
    const from = session.speakers.find((s) => s.id === req.params.speakerId);
    const into = session.speakers.find((s) => s.id === req.body?.into);
    if (!from || !into || from.id === into.id) throw new HttpError(400, 'Invalid speakers.');
    for (const block of session.blocks) if (block.speakerId === from.id) block.speakerId = into.id;
    for (const [label, id] of Object.entries(session.speakerMap)) if (id === from.id) session.speakerMap[label] = into.id;
    if (session.currentSpeakerId === from.id) session.currentSpeakerId = into.id;
    mergeVoiceprints(session, from.id, into.id);
    if (from.isMe) into.isMe = true;
    session.speakers = session.speakers.filter((s) => s.id !== from.id);
    store.touch(session);
    hub.broadcast(session.id, { type: 'speakers', speakers: session.speakers });
    hub.broadcast(session.id, { type: 'reassign', from: from.id, to: into.id });
    res.json({ speakers: session.speakers });
  });

  // ---- blocks ----------------------------------------------------------------
  app.patch('/api/sessions/:id/blocks/:blockId', async (req, res) => {
    const session = await loadSession(req);
    const block = session.blocks.find((b) => b.id === req.params.blockId);
    if (!block) throw new HttpError(404, 'Block not found.');
    const body = req.body || {};
    if (body.speakerId !== undefined) {
      if (!session.speakers.some((s) => s.id === body.speakerId)) throw new HttpError(400, 'Invalid speaker.');
      if (block.speakerId !== body.speakerId) {
        block.speakerId = body.speakerId;
        hub.closeOpenBlock(session.id);
        hub.voiceCorrection(session.id, block.id, body.speakerId);
      }
    }
    if (typeof body.text === 'string') {
      block.text = cleanText(body.text, 20_000, true);
      block.edited = true;
      hub.closeOpenBlock(session.id);
      translator.notify(session, block);
    }
    store.touch(session);
    hub.broadcast(session.id, { type: 'block', block });
    res.json({ block });
  });

  // ---- Find the answer (Server-Sent Events) ------------------------------
  /**
   * The assistant chat under the transcript: a question about the conversation
   * and the session's documents, answered by Claude Opus 5.5 (streamed as
   * server-sent events: status, delta, notice, done). Kept with the session.
   */
  app.post('/api/sessions/:id/chat', async (req, res) => {
    const session = await loadSession(req);
    const followUp = req.body?.followUp === true;
    const question = String(req.body?.question || '').trim();
    if (!question && !followUp) throw new HttpError(400, 'Write a question.');
    if (followUp && !(session.chat || []).some((m) => m.role === 'assistant' && m.text)) throw new HttpError(400, 'Ask the assistant a question first.');
    if (!publicConfig().ai.configured) throw new HttpError(400, 'The assistant needs an Anthropic API key: add it in Settings.');
    if (activeChats.has(session.id)) throw new HttpError(409, 'The assistant is already replying: wait until it finishes.');
    const controller = new AbortController();
    activeChats.set(session.id, controller);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const emit = (event, data) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => !res.writableEnded && res.write(': ping\n\n'), 15_000);
    res.on('close', () => {
      clearInterval(heartbeat);
      if (!res.writableFinished) controller.abort();
    });
    const liveText = String(req.body?.liveText || '').slice(0, 4000);
    const promise = askAssistant({ session, question, followUp, liveText, store, signal: controller.signal, emit });
    // The question appears at once in the other windows of this session.
    hub.broadcast(session.id, { type: 'chat', chat: session.chat });
    const reply = await promise.finally(() => activeChats.delete(session.id));
    emit('done', { message: reply });
    clearInterval(heartbeat);
    res.end();
    hub.broadcast(session.id, { type: 'chat', chat: session.chat });
  });

  /** Clears the assistant chat of a session. */
  app.delete('/api/sessions/:id/chat', async (req, res) => {
    const session = await loadSession(req);
    if (activeChats.has(session.id)) throw new HttpError(409, 'The assistant is replying: wait until it finishes.');
    session.chat = [];
    store.touch(session);
    hub.broadcast(session.id, { type: 'chat', chat: session.chat });
    res.status(204).end();
  });

  /** Find the answer, first step: the last question addressed to the user, up to this block. */
  app.post('/api/sessions/:id/blocks/:blockId/question', async (req, res) => {
    const session = await loadSession(req);
    const block = session.blocks.find((b) => b.id === req.params.blockId);
    if (!block) throw new HttpError(404, 'Block not found.');
    if (session.mode === 'transcription') throw new HttpError(400, TRANSCRIPTION_ONLY);
    if (!publicConfig().ai.configured) throw new HttpError(400, '«Find the answer» needs an Anthropic API key: add it in Settings.');
    try {
      res.json(await findQuestion({ session, block, pendingText: hub.interimFor(session.id, block.id) }));
    } catch (err) {
      // The passage itself, so the user can still correct it and go on.
      res.json({ question: `${block.text}${hub.interimFor(session.id, block.id)}`.trim(), found: false, error: err.message });
    }
  });

  app.post('/api/sessions/:id/blocks/:blockId/answer', async (req, res) => {
    const session = await loadSession(req);
    const block = session.blocks.find((b) => b.id === req.params.blockId);
    if (!block) throw new HttpError(404, 'Block not found.');
    if (session.mode === 'transcription') throw new HttpError(400, TRANSCRIPTION_ONLY);
    if (!`${block.text}${hub.interimFor(session.id, block.id)}`.trim()) throw new HttpError(400, 'The block is empty.');

    activeAnswers.get(block.id)?.abort();
    const controller = new AbortController();
    activeAnswers.set(block.id, controller);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const emit = (event, data) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => !res.writableEnded && res.write(': ping\n\n'), 15_000);
    res.on('close', () => {
      clearInterval(heartbeat);
      if (!res.writableFinished) controller.abort();
    });

    hub.broadcast(session.id, { type: 'answer', blockId: block.id, answer: { status: 'streaming', text: '', sources: [] } });
    const answer = await findAnswer({
      session,
      block,
      pendingText: hub.interimFor(session.id, block.id),
      question: typeof req.body?.question === 'string' ? req.body.question : '',
      // «Continue»: the next step, after the other person replied (the words being said too).
      followUp: req.body?.followUp === true,
      liveText: String(req.body?.liveText || '').slice(0, 4000),
      store,
      signal: controller.signal,
      emit,
    });
    if (activeAnswers.get(block.id) === controller) activeAnswers.delete(block.id);
    emit('done', { answer });
    clearInterval(heartbeat);
    res.end();
    hub.broadcast(session.id, { type: 'answer', blockId: block.id, answer });
  });

  app.delete('/api/sessions/:id/blocks/:blockId/answer', async (req, res) => {
    const session = await loadSession(req);
    activeAnswers.get(req.params.blockId)?.abort();
    delete session.answers[req.params.blockId];
    store.touch(session);
    hub.broadcast(session.id, { type: 'answer', blockId: req.params.blockId, answer: null });
    res.json({ ok: true });
  });

  // ---- context ----------------------------------------------------------------
  app.post('/api/sessions/:id/context/refresh', async (req, res) => {
    const session = await loadSession(req);
    if (session.mode === 'transcription') throw new HttpError(400, TRANSCRIPTION_ONLY);
    if (!session.blocks.some((b) => b.text?.trim())) throw new HttpError(400, 'The transcript is still empty.');
    const context = await tracker.update(session, { rebuild: true });
    res.json({ context });
  });

  // ---- documents --------------------------------------------------------------
  app.post('/api/sessions/:id/documents', upload.array('files', 10), async (req, res) => {
    const session = await loadSession(req);
    const added = [];
    const errors = [];

    for (const file of req.files || []) {
      const name = file.originalname;
      try {
        const result = await extractDocument(file.buffer, name, file.mimetype);
        const doc = {
          id: newId('d'),
          name: cleanText(name, 200),
          kind: result.kind,
          size: file.size,
          chars: result.text.length,
          pages: result.pages ?? null,
          sheets: result.sheets ?? null,
          createdAt: Date.now(),
        };
        if (result.kind === 'image') Object.assign(doc, { mediaType: result.mediaType, width: result.width, height: result.height });
        if (result.kind === 'pdf-scan' || result.kind === 'image') {
          // Claude reads these files themselves: keep the original.
          doc.file = `${doc.id}${result.kind === 'image' ? IMAGE_EXTENSIONS[result.mediaType] : '.pdf'}`;
          await fs.mkdir(store.docsDir(session.id), { recursive: true });
          await fs.writeFile(path.join(store.docsDir(session.id), doc.file), file.buffer);
        } else {
          if (!result.text.trim()) throw new UnsupportedDocumentError('The file contains no readable text.');
          await store.writeDocText(session.id, doc.id, result.text);
        }
        session.documents.push(doc);
        added.push(doc);
      } catch (err) {
        errors.push({
          name,
          error: err instanceof UnsupportedDocumentError ? err.message : `Cannot read the file: ${err.message}`,
        });
      }
    }

    if (req.is('application/json') && typeof req.body?.text === 'string') {
      const text = cleanText(req.body.text, 2_000_000, true);
      if (!text) throw new HttpError(400, 'The text is empty.');
      const doc = {
        id: newId('d'),
        name: cleanText(req.body.title, 200) || `Note ${session.documents.length + 1}`,
        kind: 'note',
        size: Buffer.byteLength(text),
        chars: text.length,
        pages: null,
        createdAt: Date.now(),
      };
      await store.writeDocText(session.id, doc.id, text);
      session.documents.push(doc);
      added.push(doc);
    }

    if (!added.length && !errors.length) throw new HttpError(400, 'No file or text received.');
    await store.touch(session, { immediate: true });
    hub.broadcast(session.id, { type: 'documents', documents: session.documents });
    res.status(added.length ? 201 : 422).json({ added, errors, documents: session.documents });
  });

  app.get('/api/sessions/:id/documents/:docId', async (req, res) => {
    const session = await loadSession(req);
    const doc = session.documents.find((d) => d.id === req.params.docId);
    if (!doc) throw new HttpError(404, 'Document not found.');
    const text = doc.kind === 'pdf-scan' ? '' : await store.readDocText(session.id, doc.id);
    res.json({ ...doc, text: text.slice(0, 200_000), truncated: text.length > 200_000 });
  });

  // The original file of an image or a scanned PDF (for the preview).
  app.get('/api/sessions/:id/documents/:docId/file', async (req, res) => {
    const session = await loadSession(req);
    const doc = session.documents.find((d) => d.id === req.params.docId);
    const file = doc && ['image', 'pdf-scan'].includes(doc.kind) ? storedFile(doc) : null;
    if (!file) throw new HttpError(404, 'File not found.');
    res.setHeader('Content-Type', doc.mediaType || 'application/pdf');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(path.join(store.docsDir(session.id), file));
  });

  app.delete('/api/sessions/:id/documents/:docId', async (req, res) => {
    const session = await loadSession(req);
    const doc = session.documents.find((d) => d.id === req.params.docId);
    if (!doc) throw new HttpError(404, 'Document not found.');
    session.documents = session.documents.filter((d) => d.id !== doc.id);
    await store.deleteDocText(session.id, doc.id);
    const file = doc.kind === 'image' || doc.kind === 'pdf-scan' ? storedFile(doc) : null;
    if (file) await fs.rm(path.join(store.docsDir(session.id), file), { force: true });
    await store.touch(session, { immediate: true });
    hub.broadcast(session.id, { type: 'documents', documents: session.documents });
    res.json({ documents: session.documents });
  });

  // ---- errors -----------------------------------------------------------------
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Resource not found.')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    let status = err.status || err.statusCode || 500;
    let message = err.message || 'Internal error.';
    if (err instanceof multer.MulterError) {
      status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      message =
        err.code === 'LIMIT_FILE_SIZE'
          ? `File too large (max ${Math.round(config.maxUploadBytes / 1024 / 1024)} MB).`
          : `Upload failed: ${err.message}`;
    } else if (err.type === 'entity.too.large') {
      message = 'Text too long.';
    }
    if (status >= 500) console.error(err);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(status).json({ error: message });
  });

  // ---- real-time channel ------------------------------------------------------
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', async (req, socket, head) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const match = url.pathname.match(/^\/ws\/sessions\/([^/]+)$/);
      if (!match || !isAllowedHost(req) || !isSameOrigin(req)) throw new Error('forbidden');
      const session = await store.get(decodeURIComponent(match[1]));
      if (!session) throw new Error('not found');
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.isAlive = true;
        ws.on('pong', () => {
          ws.isAlive = true;
        });
        hub.attach(ws, session);
      });
    } catch {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);
  pinger.unref();

  async function close() {
    clearInterval(pinger);
    await hub.stopAll();
    store.flushAll();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { app, server, store, hub, tracker, recapper, translator, close };
}

// ---- validation helpers ----------------------------------------------------------
function cleanText(value, max, multiline = false) {
  if (typeof value !== 'string') return '';
  let text = value.replaceAll('\u0000', '');
  if (!multiline) text = text.replace(/\s+/g, ' ');
  return text.trim().slice(0, max);
}

const TRANSCRIPTION_ONLY = 'This session is transcription only: AI features are turned off. You can turn them on in Options.';

/** Content-Disposition for a download named after the session. */
function attachmentName(session, ext) {
  const name = `${session.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'transcript'}.${ext}`;
  return `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function validMode(value) {
  if (!MODES.includes(value)) throw new HttpError(400, 'Invalid mode.');
  return value;
}

function validLanguages(value) {
  const list = Array.isArray(value) ? [...new Set(value.map((v) => String(v).toLowerCase()))] : [];
  const valid = list.filter((code) => LANGUAGE_CODES.includes(code));
  if (!valid.length || valid.length !== list.length) {
    throw new HttpError(400, `Choose at least one language among: ${LANGUAGE_CODES.join(', ')}.`);
  }
  return valid;
}

function validSettings(input) {
  const out = {};
  if (input.webSearch !== undefined) out.webSearch = Boolean(input.webSearch);
  if (input.autoContext !== undefined) out.autoContext = Boolean(input.autoContext);
  if (input.autoRecap !== undefined) out.autoRecap = Boolean(input.autoRecap);
  if (input.voiceId !== undefined) out.voiceId = Boolean(input.voiceId);
  if (input.translateTo !== undefined) {
    // null or '' = simultaneous translation off
    if (input.translateTo && !LANGUAGE_CODES.includes(input.translateTo)) throw new HttpError(400, 'Invalid translation language.');
    out.translateTo = input.translateTo || null;
  }
  if (input.answerLanguage !== undefined) {
    if (input.answerLanguage !== 'auto' && !LANGUAGE_CODES.includes(input.answerLanguage)) {
      throw new HttpError(400, 'Invalid answer language.');
    }
    out.answerLanguage = input.answerLanguage;
  }
  if (input.answerMode !== undefined) {
    if (!['fast', 'balanced', 'deep'].includes(input.answerMode)) throw new HttpError(400, 'Invalid mode.');
    out.answerMode = input.answerMode;
  }
  if (input.instructions !== undefined) out.instructions = cleanText(String(input.instructions), 20_000, true);
  if (input.keyterms !== undefined) {
    const raw = Array.isArray(input.keyterms) ? input.keyterms : String(input.keyterms).split(/[,;\n]/);
    out.keyterms = [...new Set(raw.map((t) => cleanText(String(t), 60)).filter(Boolean))].slice(0, 100);
  }
  return out;
}

// Requests must come from this app: blocks other websites from driving the
// local server (cross-site requests and DNS rebinding).
function isAllowedHost(req) {
  if (!LOOPBACK_HOSTS.has(config.host)) return true; // explicitly exposed (e.g. HOST=0.0.0.0)
  const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return LOOPBACK_HOSTS.has(host) || config.allowedHosts.includes(host);
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    // A forwarding proxy (e.g. GitHub Codespaces) may rewrite the Host header.
    return url.host === req.headers.host || config.allowedHosts.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function guardLocalRequests(req, res, next) {
  if (!isAllowedHost(req)) return res.status(403).json({ error: 'Host not allowed.' });
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOrigin(req)) {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }
  return next();
}

// ---- entry point -------------------------------------------------------------------
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, close } = await createServer();
  server.listen(config.port, config.host, () => {
    const cfg = publicConfig();
    const keys = getKeys();
    const url = `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`;
    console.log(`\nTranscriptor listening on ${url}`);
    console.log(`  Transcription: ${cfg.stt.provider ? `${cfg.stt.provider}${cfg.stt.configured ? '' : ' (key missing)'}` : 'not configured'}`);
    console.log(`  AI: ${keys.anthropic || keys.anthropicFromEnv ? config.answerModel : 'Anthropic key missing'}`);
    console.log('  API keys can also be entered from the interface (Settings).\n');
  });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log('\nShutting down…');
    await close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
