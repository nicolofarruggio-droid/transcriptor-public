# Transcriptor

**A real-time meeting assistant: live transcription with speaker labels, sourced answers from your documents while the call is still going, and the minutes written when it ends.**

[![tests](https://github.com/nicolofarruggio-droid/transcriptor-public/actions/workflows/tests.yml/badge.svg)](https://github.com/nicolofarruggio-droid/transcriptor-public/actions/workflows/tests.yml)
[![pages](https://github.com/nicolofarruggio-droid/transcriptor-public/actions/workflows/pages.yml/badge.svg)](https://nicolofarruggio-droid.github.io/transcriptor-public/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white)
![JavaScript](https://img.shields.io/badge/language-JavaScript%20(ES%20modules)-f7df1e?logo=javascript&logoColor=black)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/nicolofarruggio-droid/transcriptor-public)

<p align="center">
  <a href="https://nicolofarruggio-droid.github.io/transcriptor-public/"><img src="docs/screenshots/demo.gif" width="860" alt="Transcriptor replaying a scripted sales call: the transcript appears live with speaker names, a question is answered from the attached documents and the live briefing updates on the right"></a>
  <br>
  <sub>The offline demo: a fictitious pilot-scoping call between Northwind Energy and Brightline Analytics, transcribed live and answered from the attached proposal.</sub>
</p>

**[▶ Try the live demo in your browser](https://nicolofarruggio-droid.github.io/transcriptor-public/)**: no install, no microphone, no API keys.

Author: **Nicolò Farruggio** ([LinkedIn](https://www.linkedin.com/in/nicol%C3%B2-giuseppe-farruggio)) · Built by directing AI coding agents (Claude Code).

## Contents

- [Try it in 2 minutes](#try-it-in-2-minutes)
- [The problem](#the-problem)
- [Features](#features)
- [How it works](#how-it-works)
- [Tech stack](#tech-stack)
- [Run it for real](#run-it-for-real)
- [Privacy](#privacy)
- [Testing](#testing)
- [Interwyse: from tool to product](#interwyse-from-tool-to-product)
- [Architecture in detail](#architecture-in-detail)
- [Design decisions](#design-decisions)
- [Known limitations and roadmap](#known-limitations-and-roadmap)
- [Project structure](#project-structure)
- [Author](#author)

## Try it in 2 minutes

Three ways, none of which needs an API key or a microphone. Each one replays the same scripted, fictitious English meeting: press **Start**, watch the transcript appear with speaker names, click **Find the answer** on a question, ask the **Assistant** to "Draw the pilot timeline", then press **Stop** and open the **Summary** tab.

| | How | What runs |
|---|---|---|
| **1. In the browser** | Open the **[live demo](https://nicolofarruggio-droid.github.io/transcriptor-public/)** | The real UI, with a small in-browser backend instead of the server (GitHub Pages). |
| **2. In a Codespace** | Click [![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/nicolofarruggio-droid/transcriptor-public) | The real Node server: the dev container installs the dependencies, starts `npm run demo` and opens port 3000. |
| **3. On your machine** | See below | The real Node server, locally. |

```bash
git clone https://github.com/nicolofarruggio-droid/transcriptor-public.git
cd transcriptor-public
npm ci
npm run demo            # then open http://localhost:3000 and press Start
```

Requirements: [Node.js](https://nodejs.org) 22.13 or later and Chrome or Edge. `npm run demo -- --speed 2` replays the meeting twice as fast; `--port 3100` picks another port.

In demo mode the server runs its real code (the Soniox adapter, the transcript assembler, the official Anthropic SDK, prompt building, citations, storage) against two local stand-ins in [`demo/providers.js`](demo/providers.js) that speak the Soniox WebSocket protocol and the Anthropic Messages API, and answer from the script in [`demo/meeting.js`](demo/meeting.js). The browser sends a generated audio signal instead of opening the microphone.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/live-transcript.png" alt="An answer to the client's question, with extra context, a timeline diagram and the two source documents"></td>
    <td width="50%"><img src="docs/screenshots/find-the-answer.png" alt="An answer about data protection that cites the proposal and an EU web page found by web search"></td>
  </tr>
  <tr>
    <td><sub><b>Find the answer</b>: a reply to say now, extra context, a diagram and the documents it comes from. The live briefing is on the right.</sub></td>
    <td><sub>Answers can combine the session documents and a web search, and list every source.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/summary.png" alt="The meeting summary with decisions, next steps and open questions, next to personal notes"></td>
    <td><img src="docs/screenshots/assistant-chat.png" alt="The assistant chat drawing the pilot timeline as a diagram"></td>
  </tr>
  <tr>
    <td><sub><b>Summary</b> written when the recording stops, next to private notes.</sub></td>
    <td><sub>The <b>Assistant</b> knows the transcript and the documents, and can draw.</sub></td>
  </tr>
</table>

## The problem

In a client call or a project review you have to listen, take notes and answer precise questions at the same time: a figure from last quarter's report, a clause in a contract, a detail in a slide deck. Searching for it while someone is waiting breaks the conversation, and writing the minutes afterwards takes another half hour.

Transcriptor keeps a speaker-labelled transcript of the conversation, gives a **sourced** answer to a question on request (from the documents attached to that meeting, the conversation so far and, optionally, the web), keeps a live briefing of what is being discussed, and drafts the minutes when the recording stops. It runs on your own computer: a Node.js server bound to `localhost` and a browser UI.

## Features

- **Live transcription**: interim text appears as soon as it is recognised and is replaced by the final text. Languages are chosen per session (Italian, English, French, Spanish, German; one or several).
- **Speaker labels**: each turn is a block with the speaker's name and colour. Speakers can be renamed, merged and marked as "me"; any block can be reassigned to another speaker.
- **Find the answer** (a button on each block): a fast model first extracts the last question asked in that block; the user confirms or edits it; then a larger model streams an answer grounded in the session's documents, the transcript and, if enabled, web search. The answer has a short reply plus an expandable section with facts, figures, likely follow-up questions and **sources** (document quotes and web pages). Facts the model cannot know are left as highlighted `[placeholders]` instead of being invented. "Continue" produces the next step after the other person has replied.
- **Documents per session**: PDF (including scanned PDFs), Word, Excel, PowerPoint, images (screenshots, whiteboard photos, charts), plain text, Markdown, HTML, CSV, JSON, XML, YAML, SRT/VTT.
- **Live context**: while recording, a fast model maintains a briefing (topic, summary, key points, open questions, participants' roles), updated incrementally.
- **Meeting summary** when recording stops: topics, main points, decisions, next steps and open questions. It can be edited or replaced, with private notes next to it.
- **Assistant chat** under the transcript for questions about the conversation ("which figures did they mention?"), with diagrams (Mermaid and sanitised SVG).
- **Simultaneous translation** in a second column, and an always-on-top **subtitles window** (Document Picture-in-Picture) with optional translation.
- **Session management**: nested folders, sorting, full-text search over transcripts, summaries, notes and document names; export to Markdown or plain text.
- **Two modes per session**:
  - *Full*: cloud speech-to-text (Soniox or Deepgram, multi-language, speaker diarization) plus the Claude features. Requires API keys; usage is billed by the providers.
  - *Transcription only*: no API keys and no cost. Uses the browser's built-in speech recognition, with experimental speaker recognition by voice computed locally.
- **Audio setups**: in person (microphone), a call on speakers (microphone without echo cancellation), or a call on headphones (microphone mixed with the call tab's audio, or with system audio on Windows).
- **claude.ai version** ([`claude-ai/transcriptor.html`](claude-ai/transcriptor.html)): a single-file build that runs as a Claude artifact, using Claude's dictation and the user's Claude plan, with no API keys.
- **Offline demo** (`npm run demo`) and a **static browser demo** (GitHub Pages), both replaying a scripted meeting.
- **Interwyse, the product version** ([`interwyse/`](interwyse/README.md)): a multi-user server with passwordless sign-in (email code, Google, Apple), a free trial limited to one per device, subscriptions and packs metered on the server, Stripe payments, linked accounts and its own web client, plus a phone prototype that runs inside claude.ai ([`claude-ai/interwyse.html`](claude-ai/interwyse.html)).

The user interface is in English. Suggested replies are written in the language of the conversation.

## How it works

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
  STT <--> P["Soniox / Deepgram<br/>(demo: demo/providers.js)"]
  AI <--> C["Anthropic API<br/>(demo: demo/providers.js)"]
```

1. The browser captures the microphone (and the call tab's audio, for calls on headphones), converts it to 16 kHz PCM in an AudioWorklet and streams it over a WebSocket to the local server.
2. The server streams the audio to the speech-to-text provider and turns the returned tokens into **speaker blocks**, pushed back to the browser as they change.
3. While recording, a fast Claude model keeps the **live briefing** up to date from the new part of the transcript only.
4. **Find the answer** runs in two steps: the fast model extracts the question, the user confirms it, then a larger model streams an answer with citations from the session documents (sent in full when they fit, or as BM25-selected excerpts) and, optionally, web search.
5. When the recording stops, the fast model writes the **summary**. Everything is stored as JSON files in `data/`.

The two demos replace only the external services: `npm run demo` swaps Soniox and the Anthropic API for local stand-ins at the network boundary, and the GitHub Pages build swaps the whole server for [`demo/browser-backend.js`](demo/browser-backend.js), which reuses the server's own transcript assembler and export code in the browser.

## Tech stack

| Area | Technology |
|---|---|
| Server | Node.js 22+ (ES modules), Express 5, `ws` (WebSocket), Server-Sent Events for streamed answers |
| AI | Anthropic Claude through the official `@anthropic-ai/sdk`: streaming, structured outputs (JSON schema), document citations, prompt caching, server-side web search; Claude Opus 5.5 for answers and chat, Claude Haiku 5.5 for the continuous tasks |
| Speech-to-text | Soniox and Deepgram real-time WebSocket APIs behind one adapter interface; the browser's Web Speech API in *Transcription only* mode |
| Speaker recognition | NVIDIA TitaNet speaker embeddings through `sherpa-onnx-node`, computed locally |
| Documents | `pdf-parse`, `mammoth` (Word), `jszip` + `@xmldom/xmldom` (Excel, PowerPoint), BM25 retrieval written from scratch |
| Browser | Plain JavaScript ES modules with no framework and no build step, Web Audio API + AudioWorklet, Document Picture-in-Picture, Mermaid and DOMPurify for diagrams |
| Quality | `node:test` unit and integration tests, Playwright end-to-end tests in Chromium, ESLint, GitHub Actions (Node 22 and 24) |
| Delivery | `npm run demo` (local stand-ins), GitHub Pages static demo, dev container for GitHub Codespaces |

## Run it for real

With your own API keys, Transcriptor transcribes real calls. Keys are needed only for *Full* mode: Soniox or Deepgram for transcription, Anthropic for the AI features. *Transcription only* mode works without any key.

```bash
npm ci
cp .env.example .env     # optional: fill in the keys, or enter them later in the app's settings
npm start                # then open http://localhost:3000
```

Browsers allow microphone access only from `localhost` or HTTPS. On macOS, [`Start Transcriptor.command`](Start%20Transcriptor.command) is a double-click launcher: it runs `npm install`, starts the server and opens the browser. It never updates or resets the checkout; run `git pull` to update.

### Configuration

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
| `ALLOWED_HOSTS` | none | extra host names accepted in the `Host` header (comma-separated), e.g. behind a reverse proxy; GitHub Codespaces is recognised automatically |
| `DATA_DIR` | `./data` | where sessions are stored (relative to the project folder) |
| `SONIOX_MODEL` / `DEEPGRAM_MODEL` | `stt-rt-v6` / `nova-3` | speech-to-text models |
| `PAUSE_SPLIT_MS` | `5000` | silence (ms) after which the same speaker starts a new block |
| `CONTEXT_INTERVAL_MS` | `15000` | minimum time between two automatic updates of the live context |
| `FULL_DOCS_CHAR_LIMIT` | `600000` | above this many characters of documents, only the relevant excerpts are sent |
| `MAX_UPLOAD_MB` | `25` | maximum size of one uploaded file |
| `VOICE_MATCH` | `0.5` | *Transcription only*: cosine similarity from which two phrases count as the same voice |

Overrides used by the tests, the demo and for development (not in `.env.example`): `SONIOX_WS_URL`, `DEEPGRAM_WS_URL` and `ANTHROPIC_BASE_URL` (read by the Anthropic SDK) point the clients at local stand-ins; `TRANSCRIPTOR_DEMO=1` turns on the demo banner and the generated audio (set by `npm run demo`); `VOICE_MODEL_URL` and `VOICE_MODEL_FILE` change where the voice model is downloaded from or read from; `RECAP_DELAY_MS` (default 2000) and `TRANSLATE_DELAY_MS` (default 120) shorten the delays before the summary and the translation requests.

## Privacy

What the code does with audio and data:

- **Full mode**: the browser captures audio (16 kHz PCM) and sends it over a WebSocket to the local Node server, which streams it to the selected speech-to-text provider (Soniox or Deepgram). The server does not write audio to disk.
- **Transcription only mode**: speech is recognised by the browser's built-in speech service, so audio goes to the browser vendor (Chrome sends it to Google, Edge to Microsoft, Safari to Apple). For speaker recognition the browser also sends audio to the local server, which keeps it in memory for about 90 seconds and stores only numeric voice embeddings ("voiceprints"), not audio, in the session. The embedding model (~40 MB) is downloaded once from the sherpa-onnx GitHub releases. Find the answer, live context and the automatic summary are disabled server-side in this mode; nothing goes to Soniox or Deepgram, and text goes to Anthropic only if you explicitly use translation or the assistant chat (both require an Anthropic key).
- **Claude API**: transcript text, the live context, your session instructions and the session's documents are sent to Anthropic only when you request an answer, use the assistant chat, or while live context, translation or the automatic summary are enabled. Web search, when enabled, runs as Anthropic's server-side tool.
- **Storage**: sessions, transcripts, answers, summaries, notes and uploaded documents are stored locally in `data/` (deleting a session deletes its folder). API keys entered in the UI are saved in `data/settings.json` with owner-only permissions. `data/` and `.env` are git-ignored.
- **The demos** send nothing anywhere: `npm run demo` talks only to stand-ins on `127.0.0.1` and keeps its data in `data-demo/`; the GitHub Pages demo runs entirely in the browser and keeps the replayed meeting in the browser's local storage (add `?reset` to the address to start over). The meeting, the companies and the people in it are fictitious.
- **Network exposure**: the server listens on `127.0.0.1` by default and rejects cross-origin requests (see [Security model](#security-model)).
- Tell the other participants before transcribing a conversation: in many countries and companies their consent is required.

## Testing

```bash
npm run lint       # ESLint (eslint.config.js): recommended rules, per-runtime globals
npm test           # unit and integration tests (node:test), including the offline demo
npm run test:e2e   # end-to-end tests in Chromium (Playwright), including both demos
cd interwyse && npm ci && npm test   # Interwyse: accounts, billing, live channel, web app
```

For local end-to-end runs, install the browser once with `npx playwright install chromium`. No API keys or network access are needed for any of the tests.

- **Unit and integration tests** (`test/unit/`, Node's built-in test runner): transcript assembly, both STT adapters, BM25 retrieval, document extraction (generated PDF, XLSX and PPTX files and a DOCX fixture), the Markdown renderer, browser speech handling, voice matching, and the HTTP and WebSocket API against a real server instance. External services are replaced at the network boundary by local stand-ins (`test/helpers/mocks.js`): WebSocket servers that speak the Soniox and Deepgram protocols, and an HTTP server that answers like the Anthropic Messages API, including streaming. The real `ws` clients and the real Anthropic SDK are exercised. The demo tests start `npm run demo` as a child process and drive the whole meeting over HTTP and WebSocket, and check that the GitHub Pages build contains every module it imports.
- **End-to-end tests** (`test/e2e/`): the Playwright library driven from `node:test`, with Chromium's fake microphone and the real server. They cover a full session (recording, speakers, Find the answer, export), pause and resume, translation, subtitles, the assistant chat, diagrams, *Transcription only* (scripted browser speech recognition, headphone mixing, voices), folders and drag and drop, the claude.ai version and the Interwyse phone prototype against a stand-in for the artifact runtime, and both demos from Start to the summary.
- **Interwyse** (`interwyse/test/`): 46 tests against a real in-memory PostgreSQL (PGlite) with local stand-ins for Soniox, Anthropic, Stripe, Google, Apple and DeviceCheck: sign-in, the trial and the one-trial-per-device rule, plan and pack accounting (including concurrent use and repeated webhooks), linked accounts, the live channel and the web app in Chromium.
- **CI** (GitHub Actions, [`.github/workflows/tests.yml`](.github/workflows/tests.yml)): on every push and pull request, lint and unit tests on Node 22 and 24, the end-to-end suite on Node 22 with Chromium, and the Interwyse suite. [`.github/workflows/pages.yml`](.github/workflows/pages.yml) builds and publishes the static demo.
- **Screenshots**: `npm run screenshots` regenerates the images and the GIF in `docs/screenshots/` from the demo, with Playwright (needs `ffmpeg` for the GIF).

## Interwyse: from tool to product

[`interwyse/`](interwyse/README.md) is the step from a personal tool to a product people pay for. The same live transcription and *Find the answer* run behind a multi-user server, and everything a public app needs around them is built and tested:

- **Accounts without passwords**: a 6-digit code by email, Sign in with Google and Sign in with Apple (ID tokens verified against the providers' public keys), several devices per account.
- **A business model in code**: a 14-day free trial without a card, a monthly plan, extra packs of hours and answers valid for 12 months, and an optional simultaneous translation that counts double. Usage is metered on the server in transactions, in a fixed order (trial, then the month's plan, then the pack that expires first), and a test recomputes the worst-case gross margin of every product whenever a price changes.
- **Abuse resistance**: one free trial per device (a keyed hash of the device identifier, plus Apple DeviceCheck on Apple devices), rate-limited codes, idempotent payment webhooks.
- **Payments and teams**: Stripe Checkout, the customer portal and verified webhooks; linked accounts that share the owner's balance while keeping their sessions private.
- **The client**: a web app that keeps sessions on the device, and a phone prototype for claude.ai ([`claude-ai/interwyse.html`](claude-ai/interwyse.html)) to try the flows (sign-in, a sample interview, dictation, answers, plans and simulated in-app purchases).

```bash
cd interwyse && npm ci
AUTH_SECRET=a-long-random-local-secret DEV_SHOW_CODES=1 HOST=127.0.0.1 npm start   # http://localhost:8080
```

Without Soniox and Anthropic keys you can sign in, create sessions and see the trial and the paywall; recording and answers need the keys. On macOS, [`Start Interwyse.command`](Start%20Interwyse.command) does the same with a double click and reuses the keys saved in Transcriptor.

## Architecture in detail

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
- **Host-header allow-list**: while bound to loopback, requests whose `Host` header is not `localhost`, `127.0.0.1`, `[::1]`, a name listed in `ALLOWED_HOSTS` or the GitHub Codespaces forwarded address of the port are rejected, which blocks DNS-rebinding attacks.
- **Origin check**: a request other than `GET`/`HEAD`, or a WebSocket upgrade, whose `Origin` header matches neither its `Host` nor an allowed host name is rejected, which blocks other websites from driving the local API (CSRF, cross-site WebSocket hijacking).
- **Secrets**: API keys are never returned to the browser; `/api/config` reports only whether each key is configured.
- **Untrusted model output**: the Markdown renderer escapes HTML before applying its small Markdown subset; Mermaid runs with `securityLevel: 'strict'`; SVG drawings written by the model are sanitised with DOMPurify (no scripts, links, `<use>`, `<image>` or `foreignObject`). Elsewhere, user and model text is inserted as text nodes, never as HTML.
- **Input limits**: uploads are capped per file (`MAX_UPLOAD_MB`) and at 10 files per request, JSON bodies at 5 MB, WebSocket messages at 1 MiB; IDs and stored file names are validated against strict patterns before they are used in paths.

Setting `HOST` to a non-loopback address disables the Host-header check and exposes the API, without authentication, to the network.

### Frontend

The browser code is plain JavaScript, served as ES modules with no build step, framework or bundler. The libraries it needs at runtime (Mermaid, DOMPurify) are served from `node_modules` and loaded on first use.

- `app.js` is a single module of about 3,450 lines. It holds one `state` object, a `dom` map of element references and an `el()` helper that builds elements with text nodes, plus banner-delimited sections: helpers; state; config, settings and banners; sessions sidebar (folders, sorting, search); new session; real-time channel (WebSocket); subtitles; transcript rendering; Find the answer; speakers; context, documents and options panels; transcript and summary views; side panels; *Transcription only* controls; recording; start-up; assistant chat.
- The other modules have one job each: `audio.js` (capture and mixing), `pcm-worklet.js` (PCM conversion), `browser-stt.js` (Web Speech API), `markdown.js` (safe Markdown rendering, also imported by the server), `diagrams.js` (Mermaid and SVG drawings), `subtitles.js` (Picture-in-Picture window).

`claude-ai/transcriptor.html` is a separate single-file version for claude.ai: it uses the artifact runtime for dictation, Claude calls and storage instead of the Node server.

### The demos

- **`npm run demo`** ([`demo/server.js`](demo/server.js)) starts two stand-ins on random local ports, seeds a fresh data folder with one session (named speakers, the user's notes, two documents), points `SONIOX_WS_URL` and `ANTHROPIC_BASE_URL` at the stand-ins and starts the unchanged server. The speech-to-text stand-in replays the scripted lines as Soniox tokens, paced by the audio it receives, so pausing the recording pauses the meeting. The Anthropic stand-in recognises each kind of request by its prompt (question extraction, Find the answer, live briefing, summary, chat) and answers from the script, streamed word by word with document and web citations, so the server's SSE streaming, citation handling and storage all run for real. The data folder is recreated at every start, and only if it is empty or was created by the demo.
- **GitHub Pages** ([`scripts/build-pages.js`](scripts/build-pages.js)) copies `public/` unchanged and adds [`demo/browser-backend.js`](demo/browser-backend.js), loaded before `app.js`. It answers the app's `fetch('/api/…')` calls and stands in for its WebSocket, using the server's own `TranscriptAssembler` and Markdown export in the browser, and keeps the session in `localStorage`. Every path in the UI is relative, so the site works under `/transcriptor-public/`.

## Design decisions

- **Local server instead of a hosted service.** Keys, transcripts and documents are stored only on the user's machine (what is sent to the external APIs is listed under [Privacy](#privacy)), and there are no accounts to manage. The cost is that the security model rests on the loopback binding and the Host/Origin checks described above.
- **No build step.** The browser code is served as written, so there is no toolchain to install or keep up to date. The cost is visible in `public/app.js` (see [Known limitations and roadmap](#known-limitations-and-roadmap)).
- **One adapter interface for speech-to-text.** The transcript logic depends only on provider-neutral tokens, so it is tested without a provider, and adding a provider means writing one adapter. Soniox is preferred when both keys are set because it supports strict multi-language hints together with diarization.
- **Full documents when they fit, BM25 when they do not.** Sending whole documents gives the model complete context and a cacheable prefix. For larger sets, BM25 needs no embedding model or vector store, is deterministic and runs offline; it matches words, not meanings.
- **Two-step Find the answer.** A fast model extracts the question in about a second and the user confirms it, so the larger model is called once, for the right question.
- **Two model tiers.** Continuous tasks (live context, translation, summary, question extraction) run on the fast model; answers and the chat on the larger one. Each is configurable.
- **Placeholders instead of guesses.** The prompts ask the model to leave facts it cannot know as `[placeholders]`, which the UI highlights, so missing information is visible in a suggested reply instead of being filled in.
- **JSON files instead of a database.** One user's sessions do not need a database server or a migration story; the data folder can be inspected, backed up or deleted with ordinary tools.
- **Mocks at the network boundary.** The tests replace the external services, not the modules that call them, so request formats, streaming and error handling are tested through the same code paths as in production.
- **Demos that run the real code.** Both demos replace only what costs money or needs hardware (the providers, the microphone), so what a visitor sees is the same code path a real call takes, and the demos are tested like the rest of the app.

## Known limitations and roadmap

- **`public/app.js` is one ~3,450-line module.** It is organised in sections (see [Frontend](#frontend)) but they share one state object and are not separately testable; it is covered by the end-to-end tests. *Next step:* split it into ES modules along those sections.
- **No authentication and a single user.** The server is meant for `localhost`; with a non-loopback `HOST` anyone who can reach the port can use the API.
- **No Content-Security-Policy header.** Untrusted model output is contained by escaping and sanitisation instead (see [Security model](#security-model)). *Next step:* add a strict CSP now that the UI has no inline scripts.
- **Lexical retrieval only.** BM25 does not match synonyms or paraphrases, and its stop-word lists cover only the five supported languages. *Next step:* optional embeddings for large document sets.
- **Five languages**: Italian, English, French, Spanish and German.
- ***Transcription only* depends on the browser.** Recognition quality and language support are the browser vendor's; the Web Speech API recognises one language at a time; voice-based speaker recognition is experimental and needs `sherpa-onnx-node`, which is not available on every platform.
- **Call audio on headphones** requires tab-audio capture (Chrome or Edge); system audio is available only on Windows.
- **Mocked providers in CI.** The tests check the request and response formats the adapters expect, so a breaking change in a provider's API would not fail CI. *Next step:* a scheduled contract test against the real APIs with a small budget.
- **The demos are scripted.** They replay one meeting; a question that is not in the script gets a generic reply, and live translation is not part of the static demo.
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
claude-ai/         single-file versions that run as claude.ai artifacts: Transcriptor and the Interwyse phone prototype
interwyse/         Interwyse, the product version: multi-user server (accounts, trial, plans, Stripe, teams), web app, tests
demo/              offline demo: the scripted meeting, the provider stand-ins, the in-browser backend
scripts/           GitHub Pages build and README screenshots
docs/screenshots/  images and GIF used in this README
test/
  unit/            unit and integration tests (node:test)
  e2e/             end-to-end tests (Playwright + Chromium, driven from node:test)
  helpers/         local stand-ins for Soniox, Deepgram, the Anthropic API and the claude.ai runtime
.devcontainer/     GitHub Codespaces / Dev Containers setup (starts the demo)
.github/workflows/ CI (lint, unit and end-to-end tests) and the GitHub Pages deployment
Start Transcriptor.command   macOS double-click launcher (Start Interwyse.command for Interwyse)
```

## Author

**Nicolò Farruggio**: [LinkedIn](https://www.linkedin.com/in/nicol%C3%B2-giuseppe-farruggio)

The code was written by AI coding agents (Claude Code) under the author's direction. The unit, integration and end-to-end tests described in [Testing](#testing) run in CI on every push and pull request.

## License

MIT, see [LICENSE](LICENSE).
