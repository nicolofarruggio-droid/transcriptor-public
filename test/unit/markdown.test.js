import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../../public/markdown.js';

test('escapes HTML so answers cannot inject markup', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> **ok**');
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; <strong>ok<\/strong>/);
});

test('renders paragraphs, lists, bold, code and safe links only', () => {
  const html = renderMarkdown('Hello **world** and `code`\n\n- one\n- two\n\n1. first\n2. second\n\n[site](https://example.com) [x](javascript:alert(1))');
  assert.match(html, /<p>Hello <strong>world<\/strong> and <code>code<\/code><\/p>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">site<\/a>/);
  assert.doesNotMatch(html, /href="javascript/);
});

test('highlights [placeholders] to fill in', () => {
  assert.match(renderMarkdown('I worked on [your project].'), /<mark class="placeholder">\[your project\]<\/mark>/);
});

test('mermaid and svg blocks become diagrams for the page to draw; others stay code', () => {
  const html = renderMarkdown('Diagram:\n```mermaid\nflowchart TD\n  A["Café <b>"] --> B\n```\n```js\nlet x = 1;\n```');
  assert.match(html, /<div class="diagram" data-kind="mermaid" data-source="flowchart TD&#10; {2}A\[&quot;Café &lt;b&gt;&quot;\] --&gt; B">/);
  assert.match(html, /<pre><code>let x = 1;<\/code><\/pre>/);
  assert.doesNotMatch(html, /<b>/);
  const svg = renderMarkdown('```svg\n<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>\n```');
  assert.match(svg, /data-kind="svg"/);
  assert.doesNotMatch(svg, /<script|<svg/, 'escaped until the page sanitizes it');
  // An unlabelled block that is an <svg> is a drawing too.
  assert.match(renderMarkdown('```\n<svg viewBox="0 0 1 1"></svg>\n```'), /data-kind="svg"/);
});

test('a diagram still being written shows a note, not half a drawing', () => {
  const html = renderMarkdown('Here:\n```mermaid\nflowchart TD\n  A --> ');
  assert.match(html, /diagram-pending">Drawing…/);
  assert.doesNotMatch(html, /flowchart/);
});
