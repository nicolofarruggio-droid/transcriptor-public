// When the documents of a session are too large to send in full, pick the
// excerpts most relevant to the question with BM25 keyword ranking.

const STOPWORDS = new Set(
  `
a ad al alla alle anche che chi ci come con da dal dalla dei del della delle di e ed gli ha hai ho i il in io la le lo ma mi ne nei nel nella non o per piu più quando quello questa questo se si sono su sua suo tu tra un una uno
the a an and are as at be but by can could did do does for from had has have he her his how i if in into is it its me my no not of on or our she so that the their them then there they this to was we were what when where which who why will with would you your
au aux avec ce ces dans de des du elle en est et il ils je la le les leur lui ma mais me mes moi mon ne nos notre nous on ou par pas pour qu que qui sa se ses son sur ta te tes toi ton tu un une vos votre vous
al algo como con de del el ella ellos en es esta este hay la las le les lo los me mi mis muy no nos o para pero por que se si sin su sus te tu un una uno y ya
aber als am an auch auf aus bei bin bis das dass dem den der des die du ein eine einem einen einer es für hat ich ihr im in ist ja kann mit nach nicht noch nur oder sich sie sind so über um und uns von vor war was wie wir zu zum zur
`
    .split(/\s+/)
    .filter(Boolean),
);

export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Splits text into ~`size` character chunks, preferring paragraph/sentence boundaries. */
export function chunkText(text, size = 1200, overlap = 150) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const window = text.slice(start + Math.floor(size * 0.5), end);
      const breakAt = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf('\n'));
      if (breakAt > 0) end = start + Math.floor(size * 0.5) + breakAt + 1;
    }
    chunks.push({ start, end, text: text.slice(start, end) });
    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

/**
 * Selects the most relevant excerpts across documents.
 * @param {{id:string, name:string, text:string}[]} docs
 * @param {string} query
 * @param {number} budgetChars  maximum characters to return
 * @returns {{id:string, name:string, text:string}[]} one entry per document that has excerpts
 */
export function selectExcerpts(docs, query, budgetChars) {
  const all = [];
  for (const doc of docs) {
    for (const chunk of chunkText(doc.text)) all.push({ doc, chunk, terms: tokenize(chunk.text) });
  }
  if (!all.length) return [];

  const queryTerms = [...new Set(tokenize(query))];
  const df = new Map();
  for (const item of all) {
    for (const term of new Set(item.terms)) df.set(term, (df.get(term) || 0) + 1);
  }
  const avgLen = all.reduce((n, item) => n + item.terms.length, 0) / all.length || 1;
  const k1 = 1.2;
  const b = 0.75;
  for (const item of all) {
    const tf = new Map();
    for (const term of item.terms) tf.set(term, (tf.get(term) || 0) + 1);
    let score = 0;
    for (const term of queryTerms) {
      const f = tf.get(term);
      if (!f) continue;
      const n = df.get(term) || 0;
      const idf = Math.log(1 + (all.length - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * item.terms.length) / avgLen)));
    }
    // Slight preference for the start of each document (titles, summaries, profile).
    item.score = score + (item.chunk.start === 0 ? 0.5 : 0);
  }

  const ranked = [...all].sort((x, y) => y.score - x.score);
  const chosen = [];
  let used = 0;
  for (const item of ranked) {
    if (used + item.chunk.text.length > budgetChars) continue;
    chosen.push(item);
    used += item.chunk.text.length;
    if (used >= budgetChars * 0.95) break;
  }

  const byDoc = new Map();
  for (const item of chosen) {
    if (!byDoc.has(item.doc.id)) byDoc.set(item.doc.id, { doc: item.doc, chunks: [] });
    byDoc.get(item.doc.id).chunks.push(item.chunk);
  }
  const out = [];
  for (const doc of docs) {
    const entry = byDoc.get(doc.id);
    if (!entry) continue;
    const chunks = entry.chunks.sort((x, y) => x.start - y.start);
    const merged = [];
    for (const chunk of chunks) {
      const last = merged[merged.length - 1];
      if (last && chunk.start <= last.end) {
        last.end = Math.max(last.end, chunk.end);
      } else merged.push({ start: chunk.start, end: chunk.end });
    }
    const text = merged.map((r) => doc.text.slice(r.start, r.end).trim()).join('\n[…]\n');
    out.push({ id: doc.id, name: doc.name, text });
  }
  return out;
}
