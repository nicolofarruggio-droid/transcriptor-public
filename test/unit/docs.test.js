import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chunkText, selectExcerpts, tokenize } from '../../server/docs/retrieve.js';
import JSZip from 'jszip';
import { UnsupportedDocumentError, extractDocument, htmlToText } from '../../server/docs/extract.js';
import { imageInfo } from '../../server/docs/image.js';
import { makePdf } from '../helpers/tiny-pdf.js';

test('tokenize lowercases, strips accents and stopwords', () => {
  assert.deepEqual(tokenize("Perché l'esperienza è importante? The Python experience"), [
    'perche', 'esperienza', 'importante', 'python', 'experience',
  ]);
});

test('chunkText covers the whole text with overlapping chunks', () => {
  const text = Array.from({ length: 60 }, (_, i) => `Frase numero ${i} del documento.`).join(' ');
  const chunks = chunkText(text, 300, 50);
  assert.ok(chunks.length > 3);
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks.at(-1).end, text.length);
  for (let i = 1; i < chunks.length; i += 1) assert.ok(chunks[i].start < chunks[i - 1].end);
});

test('selectExcerpts keeps the passages that match the question', () => {
  const filler = 'Testo generico senza informazioni utili per la domanda. '.repeat(40);
  const docs = [
    { id: 'a', name: 'Proposta.pdf', text: `${filler}Ho guidato la migrazione a Kubernetes nel 2023 riducendo i costi del 30%. ${filler}` },
    { id: 'b', name: 'Note.txt', text: filler },
  ];
  const out = selectExcerpts(docs, 'Come avete gestito la migrazione Kubernetes?', 1500);
  const proposal = out.find((d) => d.id === 'a');
  assert.ok(proposal, 'proposal excerpt missing');
  assert.match(proposal.text, /migrazione a Kubernetes/);
  assert.ok(out.reduce((n, d) => n + d.text.length, 0) <= 1500 + 50);
});

test('extracts text from txt, html, docx and pdf', async () => {
  const txt = await extractDocument(Buffer.from('Riga 1\r\n\r\n\r\n\r\nRiga 2'), 'note.txt', 'text/plain');
  assert.equal(txt.text, 'Riga 1\n\nRiga 2');

  const html = await extractDocument(
    Buffer.from('<html><style>x{}</style><body><h1>Titolo</h1><p>Uno &amp; due</p><script>alert(1)</script></body></html>'),
    'page.html',
  );
  assert.match(html.text, /Titolo\s+Uno & due/);
  assert.doesNotMatch(html.text, /alert/);

  const docx = await extractDocument(fs.readFileSync(new URL('../fixtures/sample.docx', import.meta.url)), 'agenda.docx');
  assert.match(docx.text, /Agenda: Revisione del progetto/);
  assert.match(docx.text, /prossimi passi/);

  const pdf = await extractDocument(makePdf('Proposta: cinque anni di esperienza con Python e cloud computing.'), 'proposta.pdf', 'application/pdf');
  assert.equal(pdf.kind, 'text');
  assert.match(pdf.text, /\[Page 1\]\nProposta: cinque anni/);
});

test('a PDF without selectable text is flagged as a scan', async () => {
  const result = await extractDocument(makePdf(''), 'scan.pdf', 'application/pdf');
  assert.equal(result.kind, 'pdf-scan');
  assert.equal(result.pages, 1);
});

test('unsupported formats are rejected with a clear error', async () => {
  await assert.rejects(extractDocument(Buffer.from([1, 2, 3]), 'image.png', 'image/png'), /Unreadable image/);
  await assert.rejects(extractDocument(Buffer.from('x'), 'vecchio.xls'), /old Excel format.*\.xlsx/);
  await assert.rejects(extractDocument(Buffer.from('x'), 'vecchio.ppt'), /old PowerPoint format.*\.pptx/);
  await assert.rejects(extractDocument(Buffer.from('x'), 'foto.HEIC'), /HEIC/);
  await assert.rejects(extractDocument(Buffer.from('x'), 'deck.key'), /Keynote/);
  await assert.rejects(extractDocument(Buffer.from('x'), 'archivio.zip'), UnsupportedDocumentError);
  await assert.rejects(extractDocument(Buffer.from('non sono uno zip'), 'conti.xlsx'), /Cannot read the file/);
});

/** A PNG made of its signature and header chunk: enough to be recognized. */
function pngHeader(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(13);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), length, Buffer.from('IHDR'), ihdr, Buffer.alloc(4)]);
}

test('images are recognized by their bytes, with their size', async () => {
  const png = await extractDocument(pngHeader(1200, 800), 'lavagna.png', 'image/png');
  assert.deepEqual(png, { text: '', kind: 'image', mediaType: 'image/png', width: 1200, height: 800 });

  // A JPEG named .png is still a JPEG.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageInfo(jpeg), { mediaType: 'image/jpeg', width: 800, height: 600 });
  assert.equal((await extractDocument(jpeg, 'foto.png', 'image/png')).mediaType, 'image/jpeg');

  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x40, 0x01, 0xf0, 0x00])]);
  assert.deepEqual(imageInfo(gif), { mediaType: 'image/gif', width: 320, height: 240 });

  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'latin1');
  webp.write('WEBPVP8X', 8, 'latin1');
  webp.writeUIntLE(1023, 24, 3);
  webp.writeUIntLE(767, 27, 3);
  assert.deepEqual(imageInfo(webp), { mediaType: 'image/webp', width: 1024, height: 768 });

  await assert.rejects(extractDocument(pngHeader(9000, 100), 'panorama.png'), /max 8000 pixels/);
  await assert.rejects(extractDocument(Buffer.concat([pngHeader(100, 100), Buffer.alloc(5 * 1024 * 1024)]), 'enorme.png'), /max 5 MB/);
  await assert.rejects(extractDocument(pngHeader(0, 0), 'vuota.png'), /Unreadable/);
});

async function zipOf(files) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('Excel: visible sheets as rows of cells, with text, numbers, dates and gaps', async () => {
  const serial = Date.UTC(2026, 10, 10) / 86_400_000 + 25569; // 10 November 2026
  const xlsx = await zipOf({
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <workbookPr/><sheets>
        <sheet name="Budget" sheetId="1" r:id="rId1"/>
        <sheet name="Segreto" sheetId="2" state="hidden" r:id="rId2"/>
        <sheet name="Note" sheetId="3" r:id="rId3"/>
      </sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/>
      <Relationship Id="rId3" Type="worksheet" Target="/xl/worksheets/sheet3.xml"/>
    </Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Voce</t></si><si><t>Importo</t></si><si><r><t>Data </t></r><r><t>firma</t></r></si></sst>`,
    'xl/styles.xml': `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;€&quot; #,##0.00"/></numFmts>
      <cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>Consulenza</t></is></c><c r="B2" s="2"><v>1234.5</v></c><c r="C2" s="1"><v>${serial}</v></c></row>
      <row r="3"><c r="A3" t="str"><f>A2</f><v>Totale</v></c><c r="C3" t="b"><v>1</v></c></row>
      <row r="4"></row>
      <row r="5"><c r="B5"><v>0.30000000000000004</v></c></row>
    </sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row><c t="inlineStr"><is><t>password</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet3.xml': '<worksheet><sheetData/></worksheet>',
  });
  const result = await extractDocument(xlsx, 'Budget 2026.xlsx');
  assert.equal(result.kind, 'text');
  assert.equal(result.sheets, 2);
  assert.equal(result.text, [
    '## Sheet «Budget»',
    'Voce\tImporto\tData firma',
    'Consulenza\t1234.5\t2026-11-10',
    'Totale\t\tTRUE',
    '\t0.3',
    '',
    '## Sheet «Note»',
    '(empty sheet)',
  ].join('\n'));
  assert.doesNotMatch(result.text, /password/, 'hidden sheets are left out');
});

test('PowerPoint: slides in presentation order, with line breaks and speaker notes', async () => {
  const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const pptx = await zipOf({
    'ppt/presentation.xml': `<p:presentation ${P} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId2" Type="slide" Target="slides/slide1.xml"/>
      <Relationship Id="rId3" Type="slide" Target="slides/slide2.xml"/>
    </Relationships>`,
    'ppt/slides/slide2.xml': `<p:sld ${P}><p:cSld><p:spTree><p:sp><p:txBody>
      <a:p><a:r><a:t>Piano 2027</a:t></a:r></a:p>
      <a:p><a:r><a:t>Crescita </a:t></a:r><a:r><a:t>del 20%</a:t></a:r><a:br/><a:r><a:t>in Europa</a:t></a:r></a:p>
    </p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    'ppt/slides/_rels/slide2.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
    </Relationships>`,
    'ppt/notesSlides/notesSlide1.xml': `<p:notes ${P}><p:cSld><p:spTree>
      <p:sp><p:txBody><a:p><a:r><a:t>Citare il caso Acme.</a:t></a:r></a:p></p:txBody></p:sp>
      <p:sp><p:txBody><a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p></p:txBody></p:sp>
    </p:spTree></p:cSld></p:notes>`,
    'ppt/slides/slide1.xml': `<p:sld ${P} show="0"><p:cSld><p:spTree/></p:cSld></p:sld>`,
  });
  const result = await extractDocument(pptx, 'Strategia.pptx');
  assert.equal(result.pages, 2);
  assert.equal(result.text, [
    '## Slide 1',
    'Piano 2027',
    'Crescita del 20%\nin Europa',
    'Speaker notes:',
    'Citare il caso Acme.',
    '',
    '## Slide 2 (hidden)',
    '(no text: only images or charts)',
  ].join('\n'));
});

test('htmlToText turns list items into dashes', () => {
  assert.match(htmlToText('<ul><li>Uno</li><li>Due</li></ul>'), /- Uno\s*\n\s*- Due/);
});
