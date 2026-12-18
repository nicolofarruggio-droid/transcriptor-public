import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../../public/markdown.js';

test('escapes HTML so answers cannot inject markup', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> **ok**');
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; <strong>ok<\/strong>/);
});

test('renders paragraphs, lists, bold, code and safe links only', () => {
  const html = renderMarkdown('Ciao **mondo** e `codice`\n\n- uno\n- due\n\n1. primo\n2. secondo\n\n[sito](https://example.com) [x](javascript:alert(1))');
  assert.match(html, /<p>Ciao <strong>mondo<\/strong> e <code>codice<\/code><\/p>/);
  assert.match(html, /<ul><li>uno<\/li><li>due<\/li><\/ul>/);
  assert.match(html, /<ol><li>primo<\/li><li>secondo<\/li><\/ol>/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">sito<\/a>/);
  assert.doesNotMatch(html, /href="javascript/);
});

test('highlights [placeholders] to fill in', () => {
  assert.match(renderMarkdown('Ho lavorato su [il tuo progetto].'), /<mark class="placeholder">\[il tuo progetto\]<\/mark>/);
});

test('mermaid and svg blocks become diagrams for the page to draw; others stay code', () => {
  const html = renderMarkdown('Schema:\n```mermaid\nflowchart TD\n  A["Sì <b>"] --> B\n```\n```js\nlet x = 1;\n```');
  assert.match(html, /<div class="diagram" data-kind="mermaid" data-source="flowchart TD&#10; {2}A\[&quot;Sì &lt;b&gt;&quot;\] --&gt; B">/);
  assert.match(html, /<pre><code>let x = 1;<\/code><\/pre>/);
  assert.doesNotMatch(html, /<b>/);
  const svg = renderMarkdown('```svg\n<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>\n```');
  assert.match(svg, /data-kind="svg"/);
  assert.doesNotMatch(svg, /<script|<svg/, 'escaped until the page sanitizes it');
  // An unlabelled block that is an <svg> is a drawing too.
  assert.match(renderMarkdown('```\n<svg viewBox="0 0 1 1"></svg>\n```'), /data-kind="svg"/);
});

test('a diagram still being written shows a note, not half a drawing', () => {
  const html = renderMarkdown('Ecco:\n```mermaid\nflowchart TD\n  A --> ');
  assert.match(html, /diagram-pending">Drawing…/);
  assert.doesNotMatch(html, /flowchart/);
});
