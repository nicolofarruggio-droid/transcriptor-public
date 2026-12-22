// Documents attached to a session (CV, job description, notes, spreadsheets,
// slides, screenshots, ...): their text, or for images and scanned PDFs the
// file itself, which Claude reads directly.
import path from 'node:path';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import { MAX_IMAGE_BYTES, MAX_IMAGE_SIDE, imageInfo } from './image.js';
import { pptxToText, xlsxToText } from './office.js';

export class UnsupportedDocumentError extends Error {}

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.yaml', '.yml', '.xml', '.srt', '.vtt',
]);

const IMAGE_FILE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

export const ACCEPTED_EXTENSIONS = ['.pdf', '.docx', '.xlsx', '.pptx', '.html', '.htm', ...IMAGE_FILE_EXTENSIONS, ...TEXT_EXTENSIONS];

// Formats that cannot be read, with what to do instead.
const CONVERT = {
  '.doc': 'This is the old Word format: open it and save it as .docx (File → Save As) or export it to PDF.',
  '.xls': 'This is the old Excel format: open it and save it as .xlsx (File → Save As) or export it to PDF.',
  '.ppt': 'This is the old PowerPoint format: open it and save it as .pptx (File → Save As) or export it to PDF.',
  '.pages': 'Export it from Pages to Word (.docx) or PDF.',
  '.numbers': 'Export it from Numbers to Excel (.xlsx) or PDF.',
  '.key': 'Export it from Keynote to PowerPoint (.pptx) or PDF.',
  '.odt': 'Save it as .docx or export it to PDF.',
  '.ods': 'Save it as .xlsx or export it to PDF.',
  '.odp': 'Save it as .pptx or export it to PDF.',
  '.heic': 'HEIC photos are not supported: export them to JPG or PNG (on a Mac: Preview → File → Export).',
  '.heif': 'HEIF photos are not supported: export them to JPG or PNG (on a Mac: Preview → File → Export).',
};

/**
 * @returns {Promise<{text:string, kind:'text'|'pdf-scan'|'image', pages?:number, sheets?:number,
 *   mediaType?:string, width?:number, height?:number}>}
 *   kind 'pdf-scan': the PDF has no selectable text (scanned); the original file
 *   must be kept and sent to Claude as a PDF so it can read the page images.
 *   kind 'image': the file must be kept and sent to Claude as an image.
 */
export async function extractDocument(buffer, filename, mimetype = '') {
  const ext = path.extname(filename || '').toLowerCase();

  if (CONVERT[ext]) throw new UnsupportedDocumentError(`The ${ext} format is not supported. ${CONVERT[ext]}`);

  if (IMAGE_FILE_EXTENSIONS.includes(ext) || mimetype.startsWith('image/')) {
    const info = imageInfo(buffer);
    if (!info) throw new UnsupportedDocumentError('Unreadable image: use a PNG, JPG, WebP or GIF file.');
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new UnsupportedDocumentError('Image too large (max 5 MB): shrink it or take a screenshot of it.');
    }
    if (info.width > MAX_IMAGE_SIDE || info.height > MAX_IMAGE_SIDE) {
      throw new UnsupportedDocumentError(`Image too large (max ${MAX_IMAGE_SIDE} pixels per side): shrink it.`);
    }
    return { text: '', kind: 'image', ...info };
  }

  if (ext === '.xlsx' || mimetype.includes('spreadsheetml')) {
    const { text, sheets } = await officeText(xlsxToText, buffer);
    return { text: clean(text), kind: 'text', sheets };
  }

  if (ext === '.pptx' || mimetype.includes('presentationml')) {
    const { text, slides } = await officeText(pptxToText, buffer);
    return { text: clean(text), kind: 'text', pages: slides };
  }

  if (ext === '.pdf' || mimetype === 'application/pdf') {
    const parser = new PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      const pages = result.pages || [];
      const text = pages
        .map((p) => `[Page ${p.num}]\n${clean(p.text)}`)
        .join('\n\n');
      const letters = pages.reduce((n, p) => n + (p.text.match(/\p{L}/gu)?.length || 0), 0);
      if (pages.length && letters / pages.length < 40) {
        return { text: '', kind: 'pdf-scan', pages: pages.length };
      }
      return { text: clean(text), kind: 'text', pages: pages.length };
    } finally {
      await parser.destroy().catch(() => {});
    }
  }

  if (ext === '.docx' || mimetype.includes('wordprocessingml')) {
    const { value } = await mammoth.extractRawText({ buffer });
    return { text: clean(value), kind: 'text' };
  }

  if (ext === '.html' || ext === '.htm' || mimetype === 'text/html') {
    return { text: clean(htmlToText(buffer.toString('utf8'))), kind: 'text' };
  }

  if (TEXT_EXTENSIONS.has(ext) || mimetype.startsWith('text/')) {
    return { text: clean(buffer.toString('utf8')), kind: 'text' };
  }

  throw new UnsupportedDocumentError(
    `Unsupported format (${ext || mimetype || 'unknown'}). Use PDF, Word, Excel, PowerPoint, PNG or JPG images, TXT, MD, HTML or CSV, or paste the text.`,
  );
}

async function officeText(read, buffer) {
  try {
    return await read(buffer);
  } catch (err) {
    throw new UnsupportedDocumentError(`Cannot read the file: ${err.message}.`);
  }
}

export function clean(text) {
  return String(text || '')
    .replaceAll('\u0000', '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]{2,}/g, ' ');
}
