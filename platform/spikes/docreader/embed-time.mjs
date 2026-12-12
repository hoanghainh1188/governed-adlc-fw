// X05 spike: time to embed the large files (D90–D92) after a reader, with the platform's chunker at 2000
// characters and bge-m3 on the host's Ollama (CPU or Apple GPU; not the target server). Batches of 32, as
// the platform's default `knowledge.embed_batch`. Writes results/embed-time-<reader>.json (counts and seconds).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { chunkMarkdown } from './chunk.mjs';

const STATE = process.env.X05_STATE_DIR ?? join(process.env.TMPDIR ?? '/tmp', 'x05-docreader');
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const reader = process.argv[2] ?? 'docreader-trixie';
const out = {};
for (const d of ['D90', 'D91', 'D92']) {
  const chunks = chunkMarkdown(readFileSync(join(STATE, 'out', reader, `${d}.md`), 'utf8'), 2000);
  const t0 = performance.now();
  for (let i = 0; i < chunks.length; i += 32) {
    const res = await fetch(`${OLLAMA}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'bge-m3', input: chunks.slice(i, i + 32) }),
    });
    if (!res.ok) throw new Error(`embed: ${res.status}`);
    await res.json();
  }
  out[d] = { chunks: chunks.length, seconds: Number(((performance.now() - t0) / 1000).toFixed(1)) };
  console.log(d, JSON.stringify(out[d]));
}
writeFileSync(
  new URL(`./results/embed-time-${reader}.json`, import.meta.url),
  JSON.stringify(out, null, 2) + '\n',
);
