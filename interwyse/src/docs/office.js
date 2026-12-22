// Text of Excel (.xlsx) and PowerPoint (.pptx) files. Both are ZIP archives of
// XML parts: sheets become tab-separated rows, slides become their text plus
// the speaker notes, in presentation order.
import path from 'node:path';
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';

const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MAX_CHARS = 2_000_000;

// Built-in Excel number formats that show dates or times.
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

function parseXml(text) {
  const silent = () => {};
  return new DOMParser({ errorHandler: { warning: silent, error: silent, fatalError: silent } }).parseFromString(text || '<x/>', 'text/xml');
}

/** Elements with this local name, whatever their namespace prefix. */
const byTag = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));

async function openZip(buffer) {
  try {
    const zip = await JSZip.loadAsync(buffer);
    return (name) => zip.file(name)?.async('string') ?? Promise.resolve(null);
  } catch {
    throw new Error('the file is damaged or is not an Office file');
  }
}

/** id -> {target, type} for a .rels part; targets resolved against `baseDir` (e.g. "xl/"). */
function relationships(xml, baseDir) {
  const rels = new Map();
  for (const rel of byTag(parseXml(xml), 'Relationship')) {
    const target = rel.getAttribute('Target') || '';
    const resolved = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(baseDir, target));
    rels.set(rel.getAttribute('Id'), { target: resolved, type: rel.getAttribute('Type') || '' });
  }
  return rels;
}

const relsPathOf = (part) => path.posix.join(path.posix.dirname(part), '_rels', `${path.posix.basename(part)}.rels`);

function capped(lines) {
  let total = 0;
  const out = [];
  for (const line of lines) {
    total += line.length + 1;
    if (total > MAX_CHARS) {
      out.push('[… the rest of the file was omitted because it is too long]');
      break;
    }
    out.push(line);
  }
  return out.join('\n');
}

// ---- Excel ------------------------------------------------------------------

function columnIndex(ref) {
  const letters = /^[A-Z]+/i.exec(ref || '')?.[0]?.toUpperCase() || '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function excelDate(serial, date1904) {
  const ms = Math.round((serial + (date1904 ? 1462 : 0) - 25569) * 86400 * 1000);
  const iso = new Date(ms).toISOString();
  return Math.abs(serial % 1) > 1e-9 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

/** Style index -> whether the cell shows a date. */
function dateStyles(stylesXml) {
  const doc = parseXml(stylesXml);
  const custom = new Map(byTag(doc, 'numFmt').map((f) => [Number(f.getAttribute('numFmtId')), f.getAttribute('formatCode') || '']));
  const isDateFormat = (id) => {
    if (DATE_FORMAT_IDS.has(id)) return true;
    const code = custom.get(id);
    return Boolean(code) && /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  };
  const cellXfs = byTag(doc, 'cellXfs')[0];
  return cellXfs ? byTag(cellXfs, 'xf').map((xf) => isDateFormat(Number(xf.getAttribute('numFmtId')))) : [];
}

function cellValue(cell, shared, dates, date1904) {
  const type = cell.getAttribute('t');
  const v = byTag(cell, 'v')[0]?.textContent ?? '';
  if (type === 's') return shared[Number(v)] ?? '';
  if (type === 'inlineStr') return byTag(cell, 't').map((t) => t.textContent).join('');
  if (type === 'b') return v === '1' ? 'TRUE' : 'FALSE';
  if (type === 'str' || type === 'e' || type === 'd') return v;
  if (v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  if (dates[Number(cell.getAttribute('s') || 0)]) return excelDate(n, date1904);
  return String(Number(n.toPrecision(15)));
}

/** @returns {Promise<{text:string, sheets:number}>} */
export async function xlsxToText(buffer) {
  const read = await openZip(buffer);
  const workbookXml = await read('xl/workbook.xml');
  if (!workbookXml) throw new Error('not an Excel file (.xlsx)');
  const workbook = parseXml(workbookXml);
  const date1904 = ['1', 'true'].includes(byTag(workbook, 'workbookPr')[0]?.getAttribute('date1904'));
  const rels = relationships(await read('xl/_rels/workbook.xml.rels'), 'xl/');
  const shared = byTag(parseXml(await read('xl/sharedStrings.xml')), 'si').map((si) =>
    byTag(si, 't').filter((t) => t.parentNode?.localName !== 'rPh').map((t) => t.textContent).join(''),
  );
  const dates = dateStyles(await read('xl/styles.xml'));

  const lines = [];
  let sheets = 0;
  for (const sheet of byTag(workbook, 'sheet')) {
    if (['hidden', 'veryHidden'].includes(sheet.getAttribute('state'))) continue;
    const target = rels.get(sheet.getAttributeNS(R_NS, 'id') || sheet.getAttribute('r:id'))?.target;
    const xml = target && (await read(target));
    if (!xml) continue;
    sheets += 1;
    lines.push(`## Sheet «${sheet.getAttribute('name') || sheets}»`);
    let rows = 0;
    for (const row of byTag(parseXml(xml), 'row')) {
      const values = [];
      let next = 0;
      for (const cell of byTag(row, 'c')) {
        const ref = cell.getAttribute('r');
        const col = ref ? columnIndex(ref) : next;
        next = col + 1;
        values[col] = cellValue(cell, shared, dates, date1904).replace(/[\t\r\n]+/g, ' ').trim();
      }
      const filled = Array.from(values, (v) => v ?? '');
      while (filled.length && !filled[filled.length - 1]) filled.pop();
      if (!filled.length) continue;
      lines.push(filled.join('\t'));
      rows += 1;
    }
    if (!rows) lines.push('(empty sheet)');
    lines.push('');
  }
  return { text: capped(lines), sheets };
}

// ---- PowerPoint -------------------------------------------------------------

/** Text of a DrawingML paragraph (<a:p>), keeping line breaks. */
function paragraphText(p) {
  let text = '';
  const walk = (node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      if (child.localName === 't') text += child.textContent;
      else if (child.localName === 'br') text += '\n';
      else walk(child);
    }
  };
  walk(p);
  return text.trim();
}

function paragraphs(doc, { skipSlideNumbers = false } = {}) {
  return byTag(doc, 'p')
    .filter((p) => !(skipSlideNumbers && byTag(p, 'fld').some((f) => f.getAttribute('type') === 'slidenum')))
    .map(paragraphText)
    .filter((t) => t && !(skipSlideNumbers && /^\d+$/.test(t)));
}

/** @returns {Promise<{text:string, slides:number}>} */
export async function pptxToText(buffer) {
  const read = await openZip(buffer);
  const presentationXml = await read('ppt/presentation.xml');
  if (!presentationXml) throw new Error('not a PowerPoint file (.pptx)');
  const rels = relationships(await read('ppt/_rels/presentation.xml.rels'), 'ppt/');
  // Presentation order, not file order.
  const slideParts = byTag(parseXml(presentationXml), 'sldId')
    .map((s) => rels.get(s.getAttributeNS(R_NS, 'id') || s.getAttribute('r:id'))?.target)
    .filter(Boolean);

  const lines = [];
  for (const [i, part] of slideParts.entries()) {
    const xml = await read(part);
    if (!xml) continue;
    const slide = parseXml(xml);
    const hidden = slide.documentElement?.getAttribute('show') === '0';
    lines.push(`## Slide ${i + 1}${hidden ? ' (hidden)' : ''}`);
    const body = paragraphs(slide);
    lines.push(...(body.length ? body : ['(no text: only images or charts)']));
    const notesPart = [...relationships(await read(relsPathOf(part)), path.posix.dirname(part)).values()]
      .find((r) => r.type.endsWith('/notesSlide'))?.target;
    const notes = notesPart ? paragraphs(parseXml(await read(notesPart)), { skipSlideNumbers: true }) : [];
    if (notes.length) lines.push('Speaker notes:', ...notes);
    lines.push('');
  }
  return { text: capped(lines), slides: slideParts.length };
}
