# Transcriptor

[![tests](https://github.com/nicolofarruggio-droid/transcriptor-public/actions/workflows/tests.yml/badge.svg)](https://github.com/nicolofarruggio-droid/transcriptor-public/actions/workflows/tests.yml)

A meeting assistant that runs on your own computer: a Node.js server bound to `localhost` and a browser UI. It transcribes a call live with speaker labels, answers questions that come up during the call from the documents attached to the meeting, and writes the meeting summary when the recording stops.

Author: Nicolò Farruggio

> Built by directing AI coding agents (Claude Code).

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [Setup](#setup)
- [Configuration](#configuration)
- [Privacy](#privacy)
- [Testing](#testing)
- [Design decisions](#design-decisions)
- [Known limitations](#known-limitations)
- [Project structure](#project-structure)
- [How it was built](#how-it-was-built)

## What it does

In a client call or a project review you have to listen, take notes and answer precise questions at the same time: a figure from last quarter's report, a clause in a contract, a detail in a slide deck. Transcriptor keeps a speaker-labelled transcript of the conversation, gives a sourced answer to a question on request (from the documents attached to that meeting, the conversation so far and, optionally, the web), and drafts the minutes at the end.

- **Live transcription**: interim text is shown as soon as it is recognised and replaced by the final text. Languages are chosen per session (Italian, English, French, Spanish, German; one or several).
- **Speaker labels**: each turn is a block with the speaker's name and colour. Speakers can be renamed, merged and marked as "me"; any block can be reassigned to another speaker.
- **Find the answer** (a button on each block): a fast model first extracts the last question asked in that block; the user confirms or edits it; then a larger model streams an answer grounded in the session's documents, the transcript and, if enabled, web search. The answer has a short reply plus an expandable section with facts, figures, likely follow-up questions and **sources** (document quotes and web pages). Facts the model cannot know are left as highlighted `[placeholders]` instead of being invented. "Continue" produces the next step after the other person has replied.
- **Documents per session**: PDF (including scanned PDFs), Word, Excel, PowerPoint, images (screenshots, whiteboard photos, charts), plain text, Markdown, HTML, CSV, JSON, XML, YAML, SRT/VTT.
- **Live context**: while recording, a fast model maintains a briefing (topic, summary, key points, open questions, participants' roles), updated incrementally.
- **Meeting summary** when recording stops: topics, main points, decisions, next steps and open questions. It can be edited or replaced, with private notes next to it.
- **Assistant chat** under the transcript for questions about the conversation ("which figures did they mention?").
- **Simultaneous translation** in a second column, and an always-on-top **subtitles window** (Document Picture-in-Picture) with optional translation.
- **Session management**: nested folders, sorting, full-text search over transcripts, summaries, notes and document names; export to Markdown or plain text.
- **Two modes per session**:
  - *Full*: cloud speech-to-text (Soniox or Deepgram, multi-language, speaker diarization) plus the Claude features. Requires API keys; usage is billed by the providers.
  - *Transcription only*: no API keys and no cost. Uses the browser's built-in speech recognition, with experimental speaker recognition by voice computed locally.
- **Audio setups**: in person (microphone), a call on speakers (microphone without echo cancellation), or a call on headphones (microphone mixed with the call tab's audio, or with system audio on Windows).
- **claude.ai version** (`claude-ai/transcriptor.html`): a single-file build that runs as a Claude artifact, using Claude's dictation and the user's Claude plan, with no API keys.

The user interface is in English. Suggested replies are written in the language of the conversation.

## Architecture

```mermaid
flowchart LR
  subgraph B["Browser: public/ (ES modules, no build step)"]
    CAP["audio.js + pcm-worklet.js<br/>mic + call audio → 16 kHz PCM"]
    UI["app.js<br/>UI and state"]
    WSA["browser-stt.js<br/>Web Speech API"]
  end
  subgraph S["Node server: server/ (127.0.0.1)"]
    LIVE["live.js<br/>WebSocket /ws/sessions/:id"]
    STT["stt/<br/>Soniox | Deepgram adapters"]
    ASM["transcript.js<br/>tokens → speaker blocks"]
    AI["ai/<br/>answer, chat, context,<br/>summary, translation"]
    DOCS["docs/<br/>text extraction, BM25"]
    VOI["voices.js<br/>speaker embeddings"]
    DATA[("data/<br/>JSON + document text")]
  end
  CAP -- "PCM s16le" --> LIVE
  WSA -- "recognised text<br/>(Transcription only)" --> LIVE
  LIVE --> STT
  STT -- "tokens" --> ASM
  ASM -- "blocks, interim text" --> UI
  LIVE --> VOI
  UI -- "REST, SSE" --> AI
  DOCS --> AI
  ASM --> DATA
  STT <--> P["Soniox / Deepgram"]
  AI <--> C["Anthropic API"]
```

### Audio path

The browser captures the microphone with `getUserMedia` and, for calls on headphones, the call tab's audio with `getDisplayMedia`; the two are mixed in a Web Audio graph. An AudioWorklet (`pcm-worklet.js`) downmixes and resamples to 16 kHz, converts to 16-bit little-endian PCM and posts ~100 ms chunks, which go to the server over one WebSocket per open session (`/ws/sessions/:id`). The same socket carries control messages (start, pause, resume, stop) and, from the server, transcript blocks, interim text, speaker changes, context updates and errors.

On the server, `live.js` forwards audio to the speech-to-text provider. If the provider connection drops, audio is buffered (up to 30 s) while the server reconnects with backoff (0.5 s to 8 s, five attempts); fatal errors such as an invalid key are not retried. While no audio is flowing (for example during a pause) keep-alive messages hold the provider connection open; after a pause longer than two minutes the stream is closed and reopened on resume, because providers bill open streams.

### Speech-to-text adapters

`stt/soniox.js` and `stt/deepgram.js` implement one interface (`stt/base.js`): an `EventEmitter` with `final`, `interim`, `error` and `close` events and provider-neutral tokens `{ text, startMs, endMs, speaker, lang }`. `stt/index.js` creates the client for the configured provider. Provider-specific behaviour stays inside each adapter: Soniox receives the session languages as strict language hints, with diarization and language identification; Deepgram uses `language=<code>` for one language and `language=multi` with per-language hints for several. Domain terms entered in the session options are passed as Soniox context terms or Deepgram key terms.

### Transcript

`transcript.js` (`TranscriptAssembler`) turns tokens into blocks: a block is one speaker's turn and ends when another speaker talks or after `PAUSE_SPLIT_MS` of silence (default 5 s). Interim tokens are kept apart from final ones and are replaced on every update. Provider speaker labels are mapped to session speakers through a per-session map, so renames and merges also apply to that speaker's later turns.

In *Transcription only* mode the browser recognises the speech (Web Speech API) and sends the text; the server only assembles blocks. For speaker recognition the browser also streams audio: `voices.js` computes a speaker embedding for each phrase (NVIDIA TitaNet small via `sherpa-onnx-node`, an optional dependency) and assigns it to the speaker with the highest cosine similarity above `VOICE_MATCH`, or to a new speaker.

### Documents and retrieval

`docs/extract.js` extracts text from PDF (`pdf-parse`), Word (`mammoth`), Excel and PowerPoint (`jszip` + `@xmldom/xmldom`), HTML and text formats. Images and scanned PDFs without a text layer are kept as files and sent to Claude as image or PDF blocks.

If a session's documents total at most `FULL_DOCS_CHAR_LIMIT` characters (600,000 by default; 160,000 when the answer model is a Haiku model), they are sent in full. Larger sets go through `docs/retrieve.js`: the text is split into ~1,200-character chunks with 150 characters of overlap, ranked with BM25 (k1 = 1.2, b = 0.75, stop words for the five supported languages) against a query built from the question and the recent conversation (for Find the answer: the question, the two preceding turns and the meeting topic), and the best chunks are selected up to a character budget; adjacent chunks are merged back in document order.

### LLM calls

All Claude calls go through the official SDK (`@anthropic-ai/sdk`), server-side only.

- **Find the answer** (`ai/question.js`, `ai/answer.js`): two steps. The fast model (`CONTEXT_MODEL`) extracts the question with a JSON-schema structured output; after the user confirms it, `ANSWER_MODEL` streams the answer. Documents are sent as `document` blocks with citations enabled, and the citations become the answer's sources. Web search is Anthropic's server-side tool; if the API key has no access to it, the request is retried without it. The answer mode (fast, balanced, deep) sets the effort level and the number of web searches.
- **Prompt caching**: the stable part of the request comes first and carries the cache breakpoints (the system prompt, then the documents when they are sent in full), and the transcript and question come last, so repeated questions in the same session reuse the cached prefix.
- **Streaming**: answers and chat replies are streamed to the browser as Server-Sent Events over the `POST` response; the browser can cancel a running answer.
- **Background tasks** on the fast model: the live context is updated incrementally (previous briefing plus only the new transcript, at most every 15 s), translation streams partial JSON so the translated text appears word by word, and the summary is written when recording stops. Results are pushed to the browser over the session WebSocket.
- **Assistant chat** (`ai/chat.js`) uses `CHAT_MODEL` and the same document blocks as Find the answer.

### Storage

`store.js` keeps one folder per session under `data/sessions/<id>/`: `session.json` (transcript, speakers, answers, settings, context, summary) and `docs/` (extracted text and the original images or scanned PDFs). Folders are in `data/folders.json`; API keys entered in the UI in `data/settings.json`, written with owner-only permissions (`0600`).

### Security model

The server is for one user on one machine and has no authentication. Its protections are:

- **Loopback binding**: it listens on `127.0.0.1` by default (`HOST`).
- **Host-header allow-list**: while bound to loopback, requests whose `Host` header is not `localhost`, `127.0.0.1` or `[::1]` are rejected, which blocks DNS-rebinding attacks.
- **Origin check**: a request other than `GET`/`HEAD`, or a WebSocket upgrade, whose `Origin` header does not match its `Host` is rejected, which blocks other websites from driving the local API (CSRF, cross-site WebSocket hijacking).
- **Secrets**: API keys are never returned to the browser; `/api/config` reports only whether each key is configured.
- **Untrusted model output**: the Markdown renderer escapes HTML before applying its small Markdown subset; Mermaid runs with `securityLevel: 'strict'`; SVG drawings written by the model are sanitised with DOMPurify (no scripts, links, `<use>`, `<image>` or `foreignObject`). Elsewhere, user and model text is inserted as text nodes, never as HTML.
- **Input limits**: uploads are capped per file (`MAX_UPLOAD_MB`) and at 10 files per request, JSON bodies at 5 MB, WebSocket messages at 1 MiB; IDs and stored file names are validated against strict patterns before they are used in paths.

Setting `HOST` to a non-loopback address disables the Host-header check and exposes the API, without authentication, to the network.

### Frontend

The browser code is plain JavaScript, served as ES modules with no build step, framework or bundler. The libraries it needs at runtime (Mermaid, DOMPurify) are served from `node_modules` and loaded on first use.

- `app.js` is a single module of about 3,450 lines. It holds one `state` object, a `dom` map of element references and an `el()` helper that builds elements with text nodes, plus banner-delimited sections: helpers; state; config, settings and banners; sessions sidebar (folders, sorting, search); new session; real-time channel (WebSocket); subtitles; transcript rendering; Find the answer; speakers; context, documents and options panels; transcript and summary views; side panels; *Transcription only* controls; recording; start-up; assistant chat.
- The other modules have one job each: `audio.js` (capture and mixing), `pcm-worklet.js` (PCM conversion), `browser-stt.js` (Web Speech API), `markdown.js` (safe Markdown rendering, also imported by the server), `diagrams.js` (Mermaid and SVG drawings), `subtitles.js` (Picture-in-Picture window).

`claude-ai/transcriptor.html` is a separate single-file version for claude.ai: it uses the artifact runtime for dictation, Claude calls and storage instead of the Node server.

## Setup

Requirements: [Node.js](https://nodejs.org) 22.13 or later, Chrome or Edge (recommended). API keys are needed only for *Full* mode: Soniox or Deepgram for transcription, Anthropic for the AI features.

```bash
npm install
cp .env.example .env     # optional: fill in the keys you need, or enter them later in the app's settings
npm start
```

Open <http://localhost:3000>. *Transcription only* mode works without keys. Browsers allow microphone access only from `localhost` or HTTPS.

On macOS, `Start Transcriptor.command` is a double-click launcher: it runs `npm install`, starts the server and opens the browser. It never updates or resets the checkout; run `git pull` to update.

## Configuration

Settings are read from environment variables, optionally from a `.env` file in the project folder (see [`.env.example`](.env.example); variables already set in the environment take precedence). Defaults are in [`server/config.js`](server/config.js). API keys and the provider can also be set in the app's settings; environment variables take precedence over those.

| Variable | Default | Purpose |
|---|---|---|
| `SONIOX_API_KEY` / `DEEPGRAM_API_KEY` | none | speech-to-text provider key (one is enough) |
| `STT_PROVIDER` | choice saved in the app, else the first provider with a key | `soniox` or `deepgram` |
| `ANTHROPIC_API_KEY` | none | Claude API key |
| `ANSWER_MODEL` | `claude-opus-5-5` | model for Find the answer |
| `CHAT_MODEL` | `claude-opus-5-5` | model for the assistant chat |
| `CONTEXT_MODEL` | `claude-haiku-5-5` | fast model for question extraction, live context, translation and summary |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | server address; a non-loopback `HOST` exposes the API to the network |
| `DATA_DIR` | `./data` | where sessions are stored (relative to the project folder) |
| `SONIOX_MODEL` / `DEEPGRAM_MODEL` | `stt-rt-v6` / `nova-3` | speech-to-text models |
| `PAUSE_SPLIT_MS` | `5000` | silence (ms) after which the same speaker starts a new block |
| `FULL_DOCS_CHAR_LIMIT` | `600000` | above this many characters of documents, only the relevant excerpts are sent |
| `MAX_UPLOAD_MB` | `25` | maximum size of one uploaded file |
| `VOICE_MATCH` | `0.5` | *Transcription only*: cosine similarity from which two phrases count as the same voice |

Overrides used by the tests and for development (not in `.env.example`): `SONIOX_WS_URL`, `DEEPGRAM_WS_URL` and `ANTHROPIC_BASE_URL` (read by the Anthropic SDK) point the clients at local mocks; `VOICE_MODEL_URL` and `VOICE_MODEL_FILE` change where the voice model is downloaded from or read from; `RECAP_DELAY_MS` (default 2000) and `TRANSLATE_DELAY_MS` (default 120) shorten the delays before the summary and the translation requests.

## Privacy

What the code does with audio and data:

- **Full mode**: the browser captures audio (16 kHz PCM) and sends it over a WebSocket to the local Node server, which streams it to the selected speech-to-text provider (Soniox or Deepgram). The server does not write audio to disk.
- **Transcription only mode**: speech is recognised by the browser's built-in speech service, so audio goes to the browser vendor (Chrome sends it to Google, Edge to Microsoft, Safari to Apple). For speaker recognition the browser also sends audio to the local server, which keeps it in memory for about 90 seconds and stores only numeric voice embeddings ("voiceprints"), not audio, in the session. The embedding model (~40 MB) is downloaded once from the sherpa-onnx GitHub releases. Find the answer, live context and the automatic summary are disabled server-side in this mode; nothing goes to Soniox or Deepgram, and text goes to Anthropic only if you explicitly use translation or the assistant chat (both require an Anthropic key).
- **Claude API**: transcript text, the live context, your session instructions and the session's documents are sent to Anthropic only when you request an answer, use the assistant chat, or while live context, translation or the automatic summary are enabled. Web search, when enabled, runs as Anthropic's server-side tool.
- **Storage**: sessions, transcripts, answers, summaries, notes and uploaded documents are stored locally in `data/` (deleting a session deletes its folder). API keys entered in the UI are saved in `data/settings.json` with owner-only permissions. `data/` and `.env` are git-ignored.
- **Network exposure**: the server listens on `127.0.0.1` by default and rejects cross-origin requests (see [Security model](#security-model)).
- Tell the other participants before transcribing a conversation: in many countries and companies their consent is required.

## Testing

```bash
npm run lint       # ESLint (eslint.config.js): recommended rules, per-runtime globals
npm test           # unit and integration tests (node:test)
npm run test:e2e   # end-to-end tests in Chromium (Playwright)
```

For local end-to-end runs, install the browser once with `npx playwright install chromium`. No API keys or network access are needed for any of the tests.

- **Unit and integration tests** (`test/unit/`, Node's built-in test runner): transcript assembly, both STT adapters, BM25 retrieval, document extraction (generated PDF, XLSX and PPTX files and a DOCX fixture), the Markdown renderer, browser speech handling, voice matching, and the HTTP and WebSocket API against a real server instance. External services are replaced at the network boundary by local stand-ins (`test/helpers/mocks.js`): WebSocket servers that speak the Soniox and Deepgram protocols, and an HTTP server that answers like the Anthropic Messages API, including streaming. The real `ws` clients and the real Anthropic SDK are exercised.
- **End-to-end tests** (`test/e2e/`): the Playwright library driven from `node:test`, with Chromium's fake microphone and the real server. They cover a full session (recording, speakers, Find the answer, export), pause and resume, translation, subtitles, the assistant chat, diagrams, *Transcription only* (scripted browser speech recognition, headphone mixing, voices), folders and drag and drop, and the claude.ai version against a stand-in for the artifact runtime.
- **CI** (GitHub Actions, [`.github/workflows/tests.yml`](.github/workflows/tests.yml)): on every push and pull request, lint and unit tests on Node 22 and 24, and the end-to-end suite on Node 22 with Chromium.

## Design decisions

- **Local server instead of a hosted service.** Keys, transcripts and documents are stored only on the user's machine (what is sent to the external APIs is listed under [Privacy](#privacy)), and there are no accounts to manage. The cost is that the security model rests on the loopback binding and the Host/Origin checks described above.
- **No build step.** The browser code is served as written, so there is no toolchain to install or keep up to date. The cost is visible in `public/app.js` (see [Known limitations](#known-limitations)).
- **One adapter interface for speech-to-text.** The transcript logic depends only on provider-neutral tokens, so it is tested without a provider, and adding a provider means writing one adapter. Soniox is preferred when both keys are set because it supports strict multi-language hints together with diarization.
- **Full documents when they fit, BM25 when they do not.** Sending whole documents gives the model complete context and a cacheable prefix. For larger sets, BM25 needs no embedding model or vector store, is deterministic and runs offline; it matches words, not meanings.
- **Two-step Find the answer.** A fast model extracts the question in about a second and the user confirms it, so the larger model is called once, for the right question.
- **Two model tiers.** Continuous tasks (live context, translation, summary, question extraction) run on the fast model; answers and the chat on the larger one. Each is configurable.
- **Placeholders instead of guesses.** The prompts ask the model to leave facts it cannot know as `[placeholders]`, which the UI highlights, so missing information is visible in a suggested reply instead of being filled in.
- **JSON files instead of a database.** One user's sessions do not need a database server or a migration story; the data folder can be inspected, backed up or deleted with ordinary tools.
- **Mocks at the network boundary.** The tests replace the external services, not the modules that call them, so request formats, streaming and error handling are tested through the same code paths as in production.

## Known limitations

- **`public/app.js` is one ~3,450-line module.** It is organised in sections (see [Frontend](#frontend)) but they share one state object and are not separately testable; it is covered by the end-to-end tests. Splitting it into ES modules along those sections would make it easier to review and test.
- **No authentication and a single user.** The server is meant for `localhost`; with a non-loopback `HOST` anyone who can reach the port can use the API.
- **No Content-Security-Policy header.** Untrusted model output is contained by escaping and sanitisation instead (see [Security model](#security-model)).
- **Lexical retrieval only.** BM25 does not match synonyms or paraphrases, and its stop-word lists cover only the five supported languages.
- **Five languages**: Italian, English, French, Spanish and German.
- ***Transcription only* depends on the browser.** Recognition quality and language support are the browser vendor's; the Web Speech API recognises one language at a time; voice-based speaker recognition is experimental and needs `sherpa-onnx-node`, which is not available on every platform.
- **Call audio on headphones** requires tab-audio capture (Chrome or Edge); system audio is available only on Windows.
- **Mocked providers in CI.** The tests check the request and response formats the adapters expect, so a breaking change in a provider's API would not fail CI.
- **Static analysis is limited to ESLint's recommended rules.** There is no type checking (the JSDoc annotations are not checked by TypeScript), and the inline script of `claude-ai/transcriptor.html` is not linted; that file is covered by its end-to-end test.
- **`claude-ai/transcriptor.html` is a separate build** that reimplements part of the UI, so changes to shared behaviour have to be made in both places.

## Project structure

```
server/            Node server: REST API, WebSocket, live sessions, storage
  ai/              question extraction, answers, live context, summary, chat, translation, prompts
  docs/            PDF/Office/image extraction and excerpt selection (BM25)
  stt/             Soniox and Deepgram streaming clients (same interface)
  voices.js        local speaker recognition for "Transcription only"
public/            browser UI (ES modules, no build step), audio capture, browser speech recognition, subtitles
claude-ai/         single-file version that runs as a claude.ai artifact
test/
  unit/            unit and integration tests (node:test)
  e2e/             end-to-end tests (Playwright + Chromium, driven from node:test)
  helpers/         local stand-ins for Soniox, Deepgram, the Anthropic API and the claude.ai runtime
.github/workflows/ continuous integration (lint, unit and end-to-end tests)
eslint.config.js   lint configuration
```

## How it was built

The code was written by AI coding agents (Claude Code) under the author's direction. The unit, integration and end-to-end tests described in [Testing](#testing) run in CI on every push and pull request.

## License

MIT, see [LICENSE](LICENSE).
