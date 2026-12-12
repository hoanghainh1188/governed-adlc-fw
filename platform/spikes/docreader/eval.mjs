// X05 spike (design/ADR-M114): score each reader's Markdown output on the question set.
// - extraction: is each evidence string and each table row (`rows`) still present in the reader's text?
// - retrieval: the platform's chunker (chunk.ts of ADR-M89, ported), bge-m3 embeddings from the host's
//   Ollama, cosine similarity, top 5, as X04 does; at chunk sizes 2000 (the platform default) and 500.
// Writes results/eval-<reader>.json: numbers and ranks only, never document text.
// Usage: node eval.mjs [reader …]   (default: every reader with an output in $X05_STATE_DIR/out)
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { chunkMarkdown } from './chunk.mjs';

const STATE = process.env.X05_STATE_DIR ?? join(process.env.TMPDIR ?? '/tmp', 'x05-docreader');
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const { questions: QUESTIONS, rows: ROWS } = JSON.parse(
  readFileSync(new URL('./questions.json', import.meta.url), 'utf8'),
);
const DOCS = ['D01', 'D02', 'D03', 'D04', 'D05', 'D06', 'D07', 'D08'];
const DOC_LANG = (d) => (d === 'D08' ? 'en' : 'ja');
// Whitespace and Markdown escapes (`order\_id`) are ignored: they are not information lost.
const norm = (s) => s.replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1').replace(/\s+/g, '');

// ---- embeddings, cached by text hash in the state directory (outside the repository) ----
const cacheFile = join(STATE, 'embeddings-bge-m3.json');
const cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : {};
const key = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
async function embed(texts) {
  const missing = [...new Set(texts.filter((t) => !cache[key(t)]))];
  for (let i = 0; i < missing.length; i += 16) {
    const batch = missing.slice(i, i + 16);
    const res = await fetch(`${OLLAMA}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'bge-m3', input: batch }),
    });
    if (!res.ok) throw new Error(`embed: ${res.status}`);
    const { embeddings } = await res.json();
    batch.forEach((t, j) => (cache[key(t)] = embeddings[j]));
  }
  return texts.map((t) => cache[key(t)]);
}
const cos = (a, b) => {
  let d = 0,
    x = 0,
    y = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i];
    x += a[i] * a[i];
    y += b[i] * b[i];
  }
  return d / Math.sqrt(x * y);
};

function summarise(rows) {
  const n = rows.length;
  const hit = (k) => rows.filter((r) => r.rank > 0 && r.rank <= k).length;
  return {
    n,
    hit_at_1: hit(1),
    hit_at_5: hit(5),
    mrr: Number((rows.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / (n || 1)).toFixed(3)),
  };
}

async function evaluate(reader) {
  const dir = join(STATE, 'out', reader);
  const text = Object.fromEntries(
    DOCS.map((d) => {
      const f = join(dir, `${d}.md`);
      return [d, existsSync(f) ? readFileSync(f, 'utf8') : ''];
    }),
  );
  // extraction
  const found = QUESTIONS.map((q) =>
    q.docs.some((d) => q.evidence.some((e) => norm(text[d]).includes(norm(e)))),
  );
  const rowsKept = ROWS.map(({ doc, cells }) =>
    text[doc].split('\n').some((line) => cells.every((c) => norm(line).includes(norm(c)))),
  );
  const result = {
    reader,
    characters: Object.fromEntries(DOCS.map((d) => [d, text[d].length])),
    extraction: {
      evidence_found: found.filter(Boolean).length,
      evidence_total: found.length,
      evidence_missing: QUESTIONS.filter((_, i) => !found[i]).map((q) => q.id),
      rows_kept: rowsKept.filter(Boolean).length,
      rows_total: ROWS.length,
      rows_broken: ROWS.filter((_, i) => !rowsKept[i]).map((r) => `${r.doc}:${r.cells[0]}`),
    },
    retrieval: {},
  };
  const qv = await embed(QUESTIONS.map((q) => q.q));
  for (const size of [2000, 500]) {
    const chunks = DOCS.flatMap((d) =>
      chunkMarkdown(text[d], size).map((t) => ({ doc: d, text: t })),
    );
    const vecs = await embed(chunks.map((c) => c.text));
    const rows = QUESTIONS.map((q, i) => {
      const top = chunks
        .map((c, j) => ({ ...c, score: cos(qv[i], vecs[j]) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);
      const rank =
        top.findIndex(
          (c) => q.docs.includes(c.doc) && q.evidence.some((e) => norm(c.text).includes(norm(e))),
        ) + 1;
      return { id: q.id, lang: q.lang, cross: q.docs.every((d) => DOC_LANG(d) !== q.lang), rank };
    });
    result.retrieval[`chunks_${size}`] = {
      chunks: chunks.length,
      all: summarise(rows),
      ja: summarise(rows.filter((r) => r.lang === 'ja')),
      en: summarise(rows.filter((r) => r.lang === 'en')),
      cross_lingual: summarise(rows.filter((r) => r.cross)),
      ranks: Object.fromEntries(rows.map((r) => [r.id, r.rank])),
    };
  }
  return result;
}

const readers = process.argv.slice(2).length
  ? process.argv.slice(2)
  : readdirSync(join(STATE, 'out')).sort();
mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
for (const reader of readers) {
  const r = await evaluate(reader);
  writeFileSync(
    new URL(`./results/eval-${reader}.json`, import.meta.url),
    JSON.stringify(r, null, 2) + '\n',
  );
  const a = r.retrieval.chunks_2000.all;
  const b = r.retrieval.chunks_500.all;
  console.log(
    `${reader.padEnd(11)} evidence ${r.extraction.evidence_found}/${r.extraction.evidence_total}` +
      `  rows ${r.extraction.rows_kept}/${r.extraction.rows_total}` +
      `  2000: hit@1 ${a.hit_at_1} hit@5 ${a.hit_at_5} mrr ${a.mrr}` +
      `  500: hit@1 ${b.hit_at_1} hit@5 ${b.hit_at_5} mrr ${b.mrr}`,
  );
}
writeFileSync(cacheFile, JSON.stringify(cache));
