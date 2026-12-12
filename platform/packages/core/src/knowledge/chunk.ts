// Chunks of a Markdown document (task X04 PR 3a, X15; design/ADR-M89 §2.3): split at headings, then
// at paragraphs, to at most `maxChars` characters. A longer paragraph is split at line ends, so a
// table row (one line) stays whole while it fits; only a line longer than the limit is cut.
// Characters are code points (`charCount`), so a cut never splits a surrogate pair.
// A chunk's key is the SHA-256 of its model and text, so the same text is embedded once per
// project and model.
import { createHash } from 'node:crypto';

import { charCount } from '@sdlc/contracts';

const HEADING = /^#{1,6}\s/;

/** The sections of a document: each starts at a heading (the first may have none). */
function sections(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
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

/** Collects text pieces into chunks of at most `maxChars` code points, joined by a separator. */
class Packer {
  private buffer = '';
  private length = 0;

  constructor(
    private readonly chunks: string[],
    private readonly maxChars: number,
    private readonly separator: string,
  ) {}

  /** Adds a piece of at most `maxChars` code points; starts a new chunk when it does not fit. */
  add(piece: string, pieceLength: number): void {
    const sepLength = this.separator.length;
    if (this.buffer !== '' && this.length + sepLength + pieceLength > this.maxChars) this.flush();
    if (this.buffer === '') {
      this.buffer = piece;
      this.length = pieceLength;
    } else {
      this.buffer = `${this.buffer}${this.separator}${piece}`;
      this.length += sepLength + pieceLength;
    }
  }

  flush(): void {
    const text = this.buffer.trim();
    if (text !== '') this.chunks.push(text);
    this.buffer = '';
    this.length = 0;
  }
}

/** Cuts one line longer than `maxChars` into pieces of `maxChars` code points. */
function cutLine(chunks: string[], line: string, maxChars: number): void {
  const points = Array.from(line);
  for (let i = 0; i < points.length; i += maxChars) {
    const piece = points
      .slice(i, i + maxChars)
      .join('')
      .trim();
    if (piece !== '') chunks.push(piece);
  }
}

/** A paragraph longer than `maxChars`: whole lines packed together; a too-long line is cut. */
function splitLongParagraph(chunks: string[], paragraph: string, maxChars: number): void {
  const lines = new Packer(chunks, maxChars, '\n');
  for (const line of paragraph.split('\n')) {
    const length = charCount(line);
    if (length > maxChars) {
      lines.flush();
      cutLine(chunks, line, maxChars);
    } else {
      lines.add(line, length);
    }
  }
  lines.flush();
}

/** Splits a Markdown text into chunks of at most `maxChars` characters (code points), in order. */
export function chunkMarkdown(text: string, maxChars: number): string[] {
  const chunks: string[] = [];
  for (const section of sections(text)) {
    const paragraphs = new Packer(chunks, maxChars, '\n\n');
    for (const paragraph of section.split(/\n\s*\n/)) {
      const part = paragraph.trim();
      if (part === '') continue;
      const length = charCount(part);
      if (length > maxChars) {
        paragraphs.flush();
        splitLongParagraph(chunks, part, maxChars);
        continue;
      }
      paragraphs.add(part, length);
    }
    paragraphs.flush();
  }
  return chunks;
}

/** The key of a chunk: SHA-256 (hex) of the model, a newline and the text. */
export function chunkKey(model: string, text: string): string {
  return createHash('sha256').update(`${model}\n${text}`, 'utf8').digest('hex');
}

/** Markdown files the index reads (ADR-M89 §2.3). */
export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}
