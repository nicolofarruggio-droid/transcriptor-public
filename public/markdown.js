// Minimal, safe Markdown renderer for AI answers: the text is HTML-escaped
// first, then a small subset of Markdown is turned into tags.

// An answer is the suggested reply, a line "===CONTEXT===", then more context.
// While it streams, a separator still being written is kept out of view.
const SPLIT_LINE = /(?:^|\n)[ \t]*={3,}[ \t]*\p{L}[\p{L} ]{0,24}={3,}[ \t]*(?:\n|$)/u;
const PARTIAL_SPLIT = /(?:^|\n)[ \t]*=+[ \t]*[\p{L} ]{0,24}=*[ \t]*$/u;

export function splitAnswer(text = '') {
  const m = SPLIT_LINE.exec(text);
  if (m) return { say: text.slice(0, m.index).trim(), more: text.slice(m.index + m[0].length).trim() };
  const tail = PARTIAL_SPLIT.exec(text);
  return { say: (tail ? text.slice(0, tail.index) : text).trim(), more: '' };
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function inlineMarkup(text, placeholders) {
  const codes = [];
  let out = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = out
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  // [your example] placeholders the user has to fill in (not links)
  if (placeholders) out = out.replace(/\[([^\]\n]{2,80})\](?![(<])/g, '<mark class="placeholder">[$1]</mark>');
  // eslint-disable-next-line no-control-regex -- NUL characters delimit the inline-code placeholders set above
  return out.replace(/\u0000(\d+)\u0000/g, (_m, i) => `<code>${codes[Number(i)]}</code>`);
}

// Diagrams (```mermaid) and drawings (```svg) become placeholders that the page
// draws (public/diagrams.js); the source, already escaped, waits in an
// attribute. One still being written shows a note instead of half a drawing.
const DIAGRAM_LANGS = { mermaid: 'mermaid', svg: 'svg' };

function codeBlock(lines, lang, closed) {
  const kind = DIAGRAM_LANGS[lang] || (lang === '' && /^\s*&lt;svg[\s&]/.test(lines[0] || '') ? 'svg' : null);
  const source = lines.join('\n');
  if (!kind) return `<pre><code>${source}</code></pre>`;
  if (!closed) return '<div class="diagram diagram-pending">Drawing…</div>';
  return `<div class="diagram" data-kind="${kind}" data-source="${source.replace(/\n/g, '&#10;')}"><pre><code>${source}</code></pre></div>`;
}

/** `placeholders`: highlight [bracketed] parts the user has to fill in (answers). */
export function renderMarkdown(source, { placeholders = true } = {}) {
  const inline = (text) => inlineMarkup(text, placeholders);
  const lines = escapeHtml(String(source || '')).split('\n');
  const html = [];
  let list = null; // 'ul' | 'ol'
  let para = [];
  let inCode = false;
  let code = [];
  let lang = '';

  const flushPara = () => {
    if (para.length) html.push(`<p>${inline(para.join('<br>'))}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) html.push(`</${list}>`);
    list = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const fence = line.trim().match(/^```\s*([\w-]*)/);
    if (fence) {
      if (inCode) {
        html.push(codeBlock(code, lang, true));
        code = [];
        inCode = false;
      } else {
        flushPara();
        closeList();
        inCode = true;
        lang = fence[1].toLowerCase();
      }
      continue;
    }
    if (inCode) {
      code.push(raw);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushPara();
      closeList();
      const level = Math.min(4, heading[1].length + 2);
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushPara();
      const type = bullet ? 'ul' : 'ol';
      if (list !== type) {
        closeList();
        html.push(`<${type}>`);
        list = type;
      }
      html.push(`<li>${inline((bullet || numbered)[1])}</li>`);
      continue;
    }
    const quote = line.match(/^&gt;\s?(.*)$/);
    if (quote) {
      flushPara();
      closeList();
      html.push(`<blockquote>${inline(quote[1])}</blockquote>`);
      continue;
    }
    closeList();
    para.push(line.trim());
  }
  if (inCode) html.push(codeBlock(code, lang, false));
  flushPara();
  closeList();
  return html.join('');
}
