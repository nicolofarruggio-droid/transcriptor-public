// Local stand-ins for the two external services, used by the offline demo
// (`npm run demo`). They speak the real wire protocols, so the server runs its
// real code paths (the Soniox adapter, the transcript assembler, the official
// Anthropic SDK, prompt building, citations) with no account and no network:
//   - a Soniox-compatible WebSocket server that replays the scripted meeting
//     (demo/meeting.js) as the browser streams audio to it;
//   - an Anthropic Messages API stand-in that answers from the same script:
//     question extraction, «Find the answer» (streamed, with citations and a
//     web search), the live briefing, the summary and the assistant chat.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { MEETING, bestMatch, briefingAt, lastLineIn, lineWords, questionIn, replayTimeline } from './meeting.js';

const listen = (server, port = 0) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });

/** Soniox-style tokens for some words: spaces are separate tokens, as Soniox sends them. */
function sonioxTokens(words, speaker, startMs, endMs, isFinal) {
  const step = words.length ? (endMs - startMs) / words.length : 0;
  const tokens = [];
  words.forEach((word, i) => {
    const t = Math.round(startMs + i * step);
    if (i > 0) tokens.push({ text: ' ', start_ms: t, end_ms: t, confidence: 0.99, is_final: isFinal, speaker, language: 'en' });
    tokens.push({ text: word, start_ms: t, end_ms: Math.round(t + step * 0.9), confidence: 0.97, is_final: isFinal, speaker, language: 'en' });
  });
  return tokens;
}

/**
 * The speech-to-text stand-in. The meeting advances with the audio received
 * (`speed` × real time), so pausing the recording pauses the meeting. A stream
 * reopened during the same recording (after a long pause or a dropped
 * connection) continues where the previous one stopped; a new recording
 * replays the meeting from the start.
 */
export async function startSpeechToText({ speed = 1, sampleRate = 16000 } = {}) {
  const timeline = replayTimeline();
  const replay = { next: 0, audioMs: 0 }; // shared by the streams of one recording
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    let configured = false;
    let rate = sampleRate;
    const offsetMs = replay.audioMs; // this stream's audio clock starts at zero
    const send = (msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const text = data.toString();
        if (text === '') {
          // End of stream: the recording stopped. The next one starts over.
          send({ tokens: [], final_audio_proc_ms: replay.audioMs - offsetMs, total_audio_proc_ms: replay.audioMs - offsetMs, finished: true });
          Object.assign(replay, { next: 0, audioMs: 0 });
          ws.close();
          return;
        }
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (!configured) {
          configured = true;
          rate = Number(msg.sample_rate) || sampleRate;
        } else if (msg.type === 'finalize') send({ tokens: [{ text: '<fin>', is_final: true }] });
        return;
      }
      replay.audioMs += (data.length / 2 / rate) * 1000 * speed;
      while (replay.next < timeline.length && timeline[replay.next].atMs <= replay.audioMs) {
        const event = timeline[replay.next];
        const { speaker } = MEETING.lines[event.line];
        const startMs = Math.max(0, event.startMs - offsetMs);
        const endMs = Math.max(startMs, event.endMs - offsetMs);
        send({
          tokens: sonioxTokens(lineWords(event.line, event.words), speaker, startMs, endMs, event.final),
          final_audio_proc_ms: endMs,
          total_audio_proc_ms: endMs,
        });
        replay.next += 1;
      }
    });
  });
  const port = await listen(server);
  return {
    url: `ws://127.0.0.1:${port}`,
    replay,
    close: () => new Promise((resolve) => {
      for (const ws of wss.clients) ws.terminate();
      server.close(() => resolve());
    }),
  };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** The text of a system prompt or message content: a string, or the text of its text blocks. */
const textOf = (value) =>
  typeof value === 'string' ? value : Array.isArray(value) ? value.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
const tagged = (text, tag) => new RegExp(`<${tag}[^>]*>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text)?.[1] || '';

function message(model, text, usage = { input_tokens: 400, output_tokens: 120 }) {
  return {
    id: `msg_demo_${Date.now().toString(36)}`,
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
}

/**
 * The Anthropic Messages API stand-in. Replies are picked from the script by
 * what the server asks (the system prompt says which feature is calling) and
 * by the question or the transcript in the request.
 * @param {{delayMs?:number}} [opts] delayMs: pause between streamed pieces (0 in tests)
 */
export async function startClaude({ delayMs = 45 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      handle(req, res, raw).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } }));
      });
    });
  });

  async function handle(req, res, raw) {
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      // answered as a bad request below
    }
    requests.push({ url: req.url, body });
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
      json(404, { type: 'error', error: { type: 'not_found_error', message: 'Not available in the offline demo.' } });
      return;
    }
    const system = textOf(body.system);
    const content = textOf(body.messages?.[0]?.content);

    if (/last question or request/i.test(system)) {
      // «Find the answer», first step: the question in the clicked passage.
      json(200, message(body.model, JSON.stringify(questionIn(tagged(content, 'selected_passage')))));
      return;
    }
    if (system.includes('simultaneous interpreter')) {
      json(400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Simultaneous translation is not part of the offline demo: run Transcriptor with an Anthropic API key to try it.' },
      });
      return;
    }
    if (!body.stream && body.output_config?.format) {
      // The live briefing (structured output).
      const briefing = briefingAt(lastLineIn(content)) || MEETING.context[0].briefing;
      json(200, message(body.model, JSON.stringify(briefing)));
      return;
    }
    if (!body.stream) {
      // The meeting summary.
      json(200, message(body.model, MEETING.recap));
      return;
    }

    const isChat = /assistant inside the user's transcription app/.test(system);
    let reply;
    if (isChat) {
      const question = tagged(content, 'question');
      reply = { text: bestMatch(MEETING.chat, question)?.text || MEETING.chatFallback, cites: [] };
    } else if (content.includes('<your_previous_steps>')) {
      reply = { text: MEETING.followUp, cites: [] };
    } else {
      const question = tagged(content, 'question_to_answer') || tagged(content, 'selected_passage');
      reply = bestMatch(MEETING.answers, question) || { text: MEETING.fallbackAnswer, cites: [] };
    }
    await streamReply(res, body, reply);
  }

  async function streamReply(res, body, reply) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    send('message_start', {
      message: { id: 'msg_demo', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1800, output_tokens: 1 } },
    });
    let index = 0;
    const searching = reply.search && (body.tools || []).some((t) => String(t.type).startsWith('web_search'));
    if (searching) {
      await pause(delayMs * 8);
      send('content_block_start', { index, content_block: { type: 'server_tool_use', id: 'srvtoolu_demo', name: 'web_search', input: {} } });
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ query: reply.search.query }) } });
      send('content_block_stop', { index });
      index += 1;
      await pause(delayMs * 12);
      send('content_block_start', {
        index,
        content_block: {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_demo',
          content: reply.search.results.map((r) => ({ type: 'web_search_result', url: r.url, title: r.title, encrypted_content: 'demo', page_age: null })),
        },
      });
      send('content_block_stop', { index });
      index += 1;
    }
    await pause(delayMs * 6);
    // The reply, a few words at a time.
    send('content_block_start', { index, content_block: { type: 'text', text: '' } });
    for (const piece of reply.text.match(/\S+\s*/g) || []) {
      send('content_block_delta', { index, delta: { type: 'text_delta', text: piece } });
      if (delayMs) await pause(delayMs / 3);
    }
    send('content_block_stop', { index });
    index += 1;
    // The sources: citations of the session's documents (and of the web search).
    const docs = (body.messages?.[0]?.content || []).filter?.((c) => c.type === 'document') || [];
    const citations = [];
    for (const cite of reply.cites || []) {
      const at = docs.findIndex((d) => d.title === cite.doc);
      if (at < 0) continue;
      const data = docs[at].source?.data || '';
      const start = Math.max(0, data.indexOf(cite.quote));
      citations.push({ type: 'char_location', cited_text: cite.quote, document_index: at, document_title: cite.doc, start_char_index: start, end_char_index: start + cite.quote.length });
    }
    if (searching) {
      for (const r of reply.search.results) citations.push({ type: 'web_search_result_location', url: r.url, title: r.title, encrypted_index: 'demo', cited_text: r.title });
    }
    if (citations.length) {
      send('content_block_start', { index, content_block: { type: 'text', text: '', citations: [] } });
      for (const citation of citations) send('content_block_delta', { index, delta: { type: 'citations_delta', citation } });
      send('content_block_delta', { index, delta: { type: 'text_delta', text: ' ' } });
      send('content_block_stop', { index });
    }
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 420 } });
    send('message_stop', {});
    res.end();
  }

  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
