#!/usr/bin/env node
// Builds the static demo for GitHub Pages: the unchanged browser UI (public/)
// plus the in-browser backend of demo/browser-backend.js, which stands in for
// the Node server and replays the scripted meeting of demo/meeting.js.
//
//   npm run build:pages            -> _site/
//   node scripts/build-pages.js <dir>
//
// Every path in the output is relative, so the site works from any URL
// (https://<user>.github.io/<repo>/, a local static server, a subfolder).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @returns {string} the output folder */
export function buildPages(outDir = path.join(ROOT, '_site')) {
  const out = path.resolve(outDir);
  fs.rmSync(out, { recursive: true, force: true });
  const copy = (from, to) => {
    fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, from), path.join(out, to));
  };

  // The UI, as the Node server serves it (public/ at the root).
  for (const file of fs.readdirSync(path.join(ROOT, 'public'))) {
    if (file !== 'index.html') copy(`public/${file}`, file);
  }
  // The modules the in-browser backend shares with the server, at the same
  // relative paths as in the repository (server/format.js imports ../public/markdown.js).
  for (const file of ['speakers.js', 'transcript.js', 'format.js']) copy(`server/${file}`, `server/${file}`);
  copy('public/markdown.js', 'public/markdown.js');
  for (const file of ['meeting.js', 'browser-backend.js']) copy(`demo/${file}`, `demo/${file}`);
  // Libraries for the diagrams in the answers (public/diagrams.js loads them from vendor/).
  copy('node_modules/mermaid/dist/mermaid.min.js', 'vendor/mermaid.min.js');
  copy('node_modules/dompurify/dist/purify.min.js', 'vendor/purify.min.js');

  // The page: the backend module runs before app.js (module scripts run in document order).
  let html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const app = '<script type="module" src="app.js"></script>';
  if (!html.includes(app)) throw new Error('public/index.html: the app.js script tag was not found');
  html = html
    .replace(app, `<script type="module" src="demo/browser-backend.js"></script>\n  ${app}`)
    .replace(/<title>[^<]*<\/title>/, '<title>Transcriptor: live demo</title>')
    .replace(
      /<meta name="description" content="[^"]*">/,
      '<meta name="description" content="Transcriptor, a real-time meeting assistant: live transcription with speaker labels, answers from your documents and meeting summaries. Browser demo replaying a scripted meeting.">',
    );
  fs.writeFileSync(path.join(out, 'index.html'), html);
  fs.writeFileSync(path.join(out, '.nojekyll'), ''); // serve the files as they are
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const out = buildPages(process.argv[2]);
  console.log(`Static demo written to ${path.relative(process.cwd(), out) || '.'}/ (open it through a web server, e.g. npx serve ${path.relative(process.cwd(), out)})`);
}
