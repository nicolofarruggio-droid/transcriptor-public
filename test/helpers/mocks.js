// Local stand-ins for Soniox, Deepgram and the Anthropic API, used by tests.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/**
 * A scripted conversation. Each step is emitted after `afterMs` of audio has
 * been received; `final` tokens are finalized, `interim` ones are provisional.
 */
export const DIALOGUE = [
  { afterMs: 300, speaker: '1', interim: 'Buongiorno, grazie' },
  { afterMs: 600, speaker: '1', final: 'Buongiorno, grazie per essere qui.' },
  { afterMs: 900, speaker: '2', final: 'Grazie a voi per l’invito.' },
  { afterMs: 1200, speaker: '1', interim: 'Mi può parlare' },
  { afterMs: 1500, speaker: '1', final: 'Mi può parlare della sua esperienza con Python?' },
];

function sonioxTokens(text, speaker, startMs, isFinal) {
  // Soniox sends spaces as separate tokens.
  const words = text.split(' ');
  const tokens = [];
  let t = startMs;
  words.forEach((word, i) => {
    if (i > 0) tokens.push({ text: ' ', start_ms: t, end_ms: t, confidence: 0.99, is_final: isFinal, speaker, language: 'it' });
    tokens.push({ text: word, start_ms: t, end_ms: t + 180, confidence: 0.97, is_final: isFinal, speaker, language: 'it' });
    t += 200;
  });
  return { tokens, end: t };
}

export async function startSonioxMock({ dialogue = DIALOGUE, sampleRate = 16000, rejectStrict = false } = {}) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const sessions = [];
  const mock = { dialogue }; // a test may script the next connection differently
  wss.on('connection', (ws, req) => {
    const record = { headers: req.headers, config: null, audioBytes: 0, controls: [], closed: false };
    sessions.push(record);
    const script = mock.dialogue; // read per connection: a test may swap it in between
    let step = 0;
    let clock = 0;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const text = data.toString();
        if (text === '') {
          ws.send(JSON.stringify({ tokens: [], final_audio_proc_ms: clock, total_audio_proc_ms: clock, finished: true }));
          ws.close();
          return;
        }
        const msg = JSON.parse(text);
        if (!record.config) {
          record.config = msg;
          if (rejectStrict && msg.language_hints_strict) {
            ws.send(JSON.stringify({
              tokens: [],
              error_code: 400,
              error_type: 'invalid_request',
              error_message: 'language_hints_strict is not supported for this model',
            }));
            ws.close();
            return;
          }
        } else record.controls.push(msg);
        if (msg.type === 'finalize') ws.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
        return;
      }
      record.audioBytes += data.length;
      const audioMs = (record.audioBytes / 2 / sampleRate) * 1000;
      while (step < script.length && audioMs >= script[step].afterMs) {
        const s = script[step];
        const { tokens, end } = sonioxTokens(s.final || s.interim, s.speaker, clock, Boolean(s.final));
        if (s.final) clock = end + 400;
        ws.send(JSON.stringify({ tokens, final_audio_proc_ms: clock, total_audio_proc_ms: clock }));
        step += 1;
      }
    });
    ws.on('close', () => {
      record.closed = true;
    });
  });
  const port = await listen(server);
  return {
    url: `ws://127.0.0.1:${port}`,
    sessions,
    mock,
    close: () => new Promise((resolve) => {
      for (const ws of wss.clients) ws.terminate();
      server.close(() => resolve());
    }),
  };
}

export async function startDeepgramMock({ dialogue = DIALOGUE, sampleRate = 16000 } = {}) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const sessions = [];
  wss.on('connection', (ws, req) => {
    const record = { headers: req.headers, url: req.url, audioBytes: 0, controls: [] };
    sessions.push(record);
    let step = 0;
    let clock = 0;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const msg = JSON.parse(data.toString());
        record.controls.push(msg);
        if (msg.type === 'CloseStream') ws.close(1000);
        return;
      }
      record.audioBytes += data.length;
      const audioMs = (record.audioBytes / 2 / sampleRate) * 1000;
      while (step < dialogue.length && audioMs >= dialogue[step].afterMs) {
        const s = dialogue[step];
        const words = (s.final || s.interim).split(' ').map((w, i) => ({
          word: w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, ''),
          punctuated_word: w,
          start: (clock + i * 200) / 1000,
          end: (clock + i * 200 + 180) / 1000,
          confidence: 0.98,
          speaker: Number(s.speaker) - 1,
          language: 'it',
        }));
        if (s.final) clock += words.length * 200 + 400;
        ws.send(JSON.stringify({
          type: 'Results',
          is_final: Boolean(s.final),
          speech_final: Boolean(s.final),
          channel: { alternatives: [{ transcript: s.final || s.interim, words, languages: ['it'] }] },
        }));
        step += 1;
      }
    });
  });
  const port = await listen(server);
  return {
    url: `ws://127.0.0.1:${port}/v1/listen`,
    sessions,
    close: () => new Promise((resolve) => {
      for (const ws of wss.clients) ws.terminate();
      server.close(() => resolve());
    }),
  };
}

export const RECAP_TEXT = 'Call con Acme sul progetto Python.\n\n## Punti principali\n- Il cliente chiede dell’esperienza con Python.\n- Il fornitore ringrazia per l’invito.';

// With mock.scenario = 'diagrams': a reasoning tree, a bar chart, a mind map
// and a small drawing, as Claude writes them when asked for a picture.
export const DIAGRAM_TEXT = `Ecco come ragionerei sulla domanda, con i dati della sessione.

\`\`\`mermaid
flowchart TD
  Q("Perché dovremmo scegliervi?") --> A["Esperienza<br>5 anni di Python in Acme, API e pipeline dati"]
  Q --> B["Risultati<br>Tempi di risposta -40% nel 2025"]
  Q --> C["Motivazione<br>Il prodotto Acme e la crescita del progetto"]
  A --> A1("Possibile domanda: un progetto concreto?")
  A1 --> A2["Risposta: la migrazione a FastAPI, 3 mesi, team di 4 persone"]
  B --> B1("Possibile domanda: come l'ha misurato?")
  B1 --> B2["Risposta: monitoraggio con Grafana, media su 6 mesi"]
  C --> C1("Domanda da fare: obiettivi a 6 mesi?")
  classDef question fill:#fff4e0,stroke:#f59e0b
  class Q,A1,B1,C1 question
\`\`\`

Le ore dedicate ai progetti principali:

\`\`\`mermaid
xychart-beta
  title "Ore per progetto"
  x-axis ["API", "Pipeline", "Dashboard", "Mentoring"]
  y-axis "Ore" 0 --> 500
  bar [420, 310, 180, 90]
\`\`\`

\`\`\`mermaid
mindmap
  root((Call Acme))
    Competenze
      Python
      FastAPI
      SQL
    Domande da fare
      Team
      Obiettivi a 6 mesi
    Punti di forza
      Risultati misurabili
\`\`\`

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120"><rect x="10" y="20" width="90" height="70" rx="10" fill="#dbeafe" stroke="#2563eb"/><text x="55" y="60" text-anchor="middle" font-size="14">Fornitore</text><path d="M100 55 H210" stroke="#2563eb" stroke-width="3" marker-end="url(#a)"/><defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10z" fill="#2563eb"/></marker></defs><rect x="215" y="20" width="95" height="70" rx="10" fill="#dcfce7" stroke="#16a34a"/><text x="262" y="60" text-anchor="middle" font-size="14">Progetto</text><script>alert(1)</script></svg>
\`\`\``;

const ANSWER_PARTS = [
  'Ho **cinque anni** di esperienza con Python, ',
  'soprattutto su API e pipeline di dati, come nel progetto [il tuo esempio].\n\n',
  '===CON',
  'TEXT===\n- Framework: FastAPI, Django\n',
  '- Possibile domanda: un progetto concreto?',
]; // the separator arrives split across two deltas, as it can in a real stream

/**
 * Anthropic Messages API stand-in: streams an answer with a web search and citations.
 * Set `mock.scenario` to 'pause_turn' (first streamed turn pauses), 'refusal',
 * or 'no_web_search' (requests with tools are rejected).
 */
export async function startAnthropicMock() {
  const requests = [];
  const mock = { scenario: 'normal' };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url, headers: req.headers, body });
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
        return;
      }
      const system = typeof body.system === 'string' ? body.system : '';
      if (/last question or request/i.test(system)) {
        // Find the answer, first step: the last question of the selected passage (or its last sentence).
        const passage = /<selected_passage>\n([\s\S]*?)\n<\/selected_passage>/.exec(body.messages?.[0]?.content || '')?.[1] || '';
        const said = passage.replace(/^(\[[^\]]*\]\s*)?[^:]+:\s*/, '');
        const sentences = said.match(/[^.?!]+[.?!]?/g)?.map((x) => x.trim()).filter(Boolean) || [];
        const last = sentences.filter((x) => x.endsWith('?')).at(-1) || sentences.at(-1) || '';
        const question = mock.scenario === 'question_error' ? '' : `${last} (domanda trovata)`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_q', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: JSON.stringify({ question, found: true }) }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 200, output_tokens: 20 },
        }));
        return;
      }
      if (system.includes('simultaneous interpreter')) {
        // Translation: the passage, marked as translated.
        const passage = /<passage[^>]*>\n([\s\S]*)\n<\/passage>/.exec(body.messages?.[0]?.content || '')?.[1] || '';
        // Scenarios reproduce real mistakes: the passage sent back untranslated (once),
        // or a speaker label put in front.
        let translation = `EN: ${passage}`;
        if (mock.scenario === 'translate_echo_once') {
          translation = passage;
          mock.scenario = 'normal';
        } else if (mock.scenario === 'translate_repunctuated_once') {
          // Same language, just tidied up (capitals and commas): not a translation.
          translation = `${passage[0].toUpperCase()}${passage.slice(1).replace(/ (e|poi|quindi) /g, ', $1 ')}.`;
          mock.scenario = 'normal';
        } else if (mock.scenario === 'translate_label') {
          translation = `Interlocuteur 1 : EN: ${passage}`;
        }
        const json = JSON.stringify({ translation });
        if (body.stream) {
          // Written a piece at a time, as a real stream.
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          send('message_start', {
            type: 'message_start',
            message: { id: 'msg_tr', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } },
          });
          send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          const size = Math.ceil(json.length / 3);
          for (let i = 0; i < json.length; i += size) {
            send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: json.slice(i, i + size) } });
            await new Promise((r) => setTimeout(r, 15));
          }
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
          send('message_stop', { type: 'message_stop' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_tr', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: json }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 40, output_tokens: 20 },
        }));
        return;
      }
      if (!body.stream && !body.output_config?.format) {
        // Conversation summary (plain Markdown)
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_recap', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: mock.scenario === 'recap_error' ? '' : RECAP_TEXT }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 300, output_tokens: 80 },
        }));
        return;
      }
      if (!body.stream) {
        // Context tracker (structured output)
        const briefing = {
          topic: 'Esperienza con Python',
          summary: 'Call di lavoro: il cliente chiede al fornitore della sua esperienza.',
          key_points: ['Progetto Python'],
          open_questions: ['Esperienza con Python'],
          participants: [{ name: 'Speaker 1', role: 'cliente' }],
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_ctx', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: JSON.stringify(briefing) }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 50, output_tokens: 40 },
        }));
        return;
      }

      if (mock.scenario === 'no_web_search' && body.tools?.length) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Web search is not enabled for this organization.' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      send('message_start', {
        type: 'message_start',
        message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 1 } },
      });
      const finish = (stopReason) => {
        send('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } });
        send('message_stop', { type: 'message_stop' });
        res.end();
      };
      const isContinuation = body.messages?.some((m) => m.role === 'assistant');
      if (mock.scenario === 'refusal') {
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial ' } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        finish('refusal');
        return;
      }
      if (mock.scenario === 'pause_turn' && !isContinuation) {
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_p', name: 'web_search', input: {} } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query": "first search"}' } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        finish('pause_turn');
        return;
      }
      let index = 0;
      const hasSearch = (body.tools || []).some((t) => t.type?.startsWith('web_search'));
      if (hasSearch) {
        send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } });
        send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"query": "python esperienza progetto"}' } });
        send('content_block_stop', { type: 'content_block_stop', index });
        index += 1;
        send('content_block_start', {
          type: 'content_block_start', index,
          content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://example.com/python', title: 'Python guide', encrypted_content: 'x', page_age: null }] },
        });
        send('content_block_stop', { type: 'content_block_stop', index });
        index += 1;
        await pause(30);
      }
      send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      const isChat = /assistant inside the user's transcription app/.test(JSON.stringify(body.system || ''));
      const parts = mock.scenario !== 'diagrams'
        ? ANSWER_PARTS
        : (isChat ? DIAGRAM_TEXT : `Le porto tre motivi concreti: esperienza, risultati e motivazione.\n===CONTEXT===\n${DIAGRAM_TEXT}`).match(/[\s\S]{1,60}/g);
      for (const part of parts) {
        send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: part } });
        await pause(40);
      }
      send('content_block_stop', { type: 'content_block_stop', index });
      index += 1;
      // A cited sentence (document and web citations)
      const docTitle = body.messages?.[0]?.content?.find?.((c) => c.type === 'document')?.title;
      send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '', citations: [] } });
      if (docTitle) {
        send('content_block_delta', {
          type: 'content_block_delta', index,
          delta: { type: 'citations_delta', citation: { type: 'char_location', cited_text: '5 anni di esperienza in Python', document_index: 0, document_title: docTitle, start_char_index: 0, end_char_index: 30 } },
        });
      }
      if (hasSearch) {
        send('content_block_delta', {
          type: 'content_block_delta', index,
          delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://example.com/python', title: 'Python guide', encrypted_index: 'x', cited_text: 'Python' } },
        });
      }
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: ' (dalla proposta).' } });
      send('content_block_stop', { type: 'content_block_stop', index });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 60 } });
      send('message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    mock,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
