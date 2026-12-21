// Draws the diagrams and drawings in the AI's answers and chat replies.
// renderMarkdown() leaves <div class="diagram" data-kind data-source> where the
// AI wrote a ```mermaid block (reasoning trees, mind maps, charts, timelines…)
// or an ```svg block (a simple drawing). The libraries are served by this app
// (vendor/…), loaded the first time one is needed, so it works offline.
//
// Answers are redrawn on every streamed word: what is drawn is kept by source,
// so a finished diagram is put back at once instead of flickering.

const drawn = new Map(); // kind + source -> {svg} | {error}
const pending = new Map(); // kind + source -> Promise
let counter = 0;

/**
 * The libraries are in `vendor/` next to the page: the Node server maps it to
 * node_modules, the static demo (GitHub Pages) ships a copy.
 */
function vendorUrl(file) {
  return new URL(`vendor/${file}`, document.baseURI).href;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Cannot load ${src}`));
    document.head.append(script);
  });
}

let mermaidReady = null;
function loadMermaid() {
  mermaidReady ||= loadScript(vendorUrl('mermaid.min.js')).then(() => {
    const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict', // no scripts or clicks inside the diagrams
      // The app's colours (indigo accent), light or dark.
      theme: 'base',
      fontFamily: 'inherit',
      themeVariables: dark
        ? {
          darkMode: true, fontSize: '16px', background: '#161920',
          primaryColor: '#262b4a', primaryTextColor: '#e7e9ee', primaryBorderColor: '#818cf8',
          secondaryColor: '#1f3a33', tertiaryColor: '#3a2f1f', lineColor: '#94a3b8', textColor: '#e7e9ee',
          xyChart: { plotColorPalette: '#818cf8, #34d399, #fbbf24, #f472b6', backgroundColor: '#161920' },
        }
        : {
          fontSize: '16px', background: '#ffffff',
          primaryColor: '#eef0ff', primaryTextColor: '#1f2330', primaryBorderColor: '#6366f1',
          secondaryColor: '#e7f7ef', tertiaryColor: '#fff4e0', lineColor: '#64748b', textColor: '#1f2330',
          xyChart: { plotColorPalette: '#6366f1, #10b981, #f59e0b, #ec4899' },
        },
      flowchart: { htmlLabels: false, curve: 'basis', useMaxWidth: true, padding: 14, wrappingWidth: 300, nodeSpacing: 40, rankSpacing: 50 },
      mindmap: { useMaxWidth: true },
      xyChart: { width: 720, height: 340, useMaxWidth: true },
      pie: { useMaxWidth: true },
    });
    return window.mermaid;
  });
  return mermaidReady;
}

let purifyReady = null;
function loadPurify() {
  purifyReady ||= loadScript(vendorUrl('purify.min.js')).then(() => window.DOMPurify);
  return purifyReady;
}

async function draw(kind, source) {
  if (kind === 'mermaid') {
    const mermaid = await loadMermaid();
    counter += 1;
    const { svg } = await mermaid.render(`diagram-${Date.now()}-${counter}`, source);
    return svg;
  }
  // A drawing written by the AI: only shapes and text are kept (no scripts,
  // no links, no external images).
  const purify = await loadPurify();
  const clean = purify.sanitize(source, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['image', 'use', 'a', 'foreignObject'] });
  if (!/^\s*<svg[\s>]/i.test(clean)) throw new Error('Invalid drawing');
  return clean;
}

function show(node, result, source) {
  if (result.svg) {
    node.innerHTML = result.svg;
    node.classList.add('diagram-ready');
    node.title = 'Click to enlarge';
    node.onclick = () => openLarge(result.svg);
  } else {
    node.classList.add('diagram-error');
    const note = document.createElement('div');
    note.className = 'diagram-note';
    note.textContent = 'Could not draw this diagram: here is how it was written.';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = source;
    pre.append(code);
    node.replaceChildren(note, pre);
  }
}

/** Draws every diagram placeholder inside `root`. */
export function enhanceDiagrams(root) {
  if (!root) return;
  for (const node of root.querySelectorAll('.diagram[data-source]:not(.diagram-ready):not(.diagram-error)')) {
    const { kind, source } = node.dataset;
    const key = `${kind}\n${source}`;
    const done = drawn.get(key);
    if (done) {
      show(node, done, source);
      continue;
    }
    node.classList.add('diagram-loading');
    let job = pending.get(key);
    if (!job) {
      job = draw(kind, source)
        .then((svg) => ({ svg }))
        .catch((err) => ({ error: err?.message || String(err) }))
        .then((result) => {
          drawn.set(key, result);
          pending.delete(key);
          return result;
        });
      pending.set(key, job);
    }
    job.then((result) => {
      if (node.isConnected) {
        node.classList.remove('diagram-loading');
        show(node, result, source);
      }
    });
  }
}

function openLarge(svg) {
  const overlay = document.createElement('div');
  overlay.className = 'diagram-overlay';
  overlay.innerHTML = `<div class="diagram-large">${svg}</div>`;
  // As large as the screen allows, the whole drawing in view.
  const drawing = overlay.querySelector('svg');
  const box = drawing?.viewBox?.baseVal;
  if (box?.width && box?.height) {
    const width = Math.min(window.innerWidth * 0.9 - 40, (window.innerHeight * 0.9 - 40) * (box.width / box.height), box.width * 2);
    drawing.style.width = `${Math.round(width)}px`;
    drawing.style.maxWidth = 'none';
  }
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => e.key === 'Escape' && close();
  overlay.onclick = close;
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
}
