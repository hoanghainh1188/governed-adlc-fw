// X05 spike: the platform's chunker (platform/packages/core/src/knowledge/chunk.ts, ADR-M89 §2.3), ported as is.
const HEADING = /^#{1,6}\s/;
function sections(text) {
  const out = [];
  let current = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (HEADING.test(line) && current.some((l) => l.trim() !== '')) {
      out.push(current.join('\n'));
      current = [];
    }
    current.push(line);
  }
  if (current.some((l) => l.trim() !== '')) out.push(current.join('\n'));
  return out;
}
export function chunkMarkdown(text, maxChars) {
  const chunks = [];
  for (const section of sections(text)) {
    let buffer = '';
    const flush = () => {
      if (buffer.trim() !== '') chunks.push(buffer.trim());
      buffer = '';
    };
    for (const paragraph of section.split(/\n\s*\n/)) {
      const part = paragraph.trim();
      if (part === '') continue;
      if (part.length > maxChars) {
        flush();
        for (let i = 0; i < part.length; i += maxChars) chunks.push(part.slice(i, i + maxChars));
        continue;
      }
      if (buffer.length + part.length + 2 > maxChars) flush();
      buffer = buffer === '' ? part : `${buffer}\n\n${part}`;
    }
    flush();
  }
  return chunks;
}
