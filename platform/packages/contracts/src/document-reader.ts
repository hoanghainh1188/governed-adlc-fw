// The document reader of the index of a project's documents (task X05 PR 2, design/ADR-M114 §2,
// QUESTIONS #763, #768–#770): turns one Word, Excel, PowerPoint or PDF file into Markdown text,
// which the X04 indexer then chunks and embeds unchanged (ADR-M89 §2.3). Only the worker calls it.
// Codes, counts and the reader's version travel; a text never leaves the call except as its result.

/** The file kinds the reader converts, by file name extension (lower case). */
export const CONVERTED_FORMATS = ['docx', 'xlsx', 'pptx', 'pdf'] as const;
export type ConvertedFormat = (typeof CONVERTED_FORMATS)[number];

/** The format of a repository path, or undefined when the reader does not convert that kind. */
export function convertedFormatOf(path: string): ConvertedFormat | undefined {
  const dot = path.lastIndexOf('.');
  if (dot < 0 || dot < path.lastIndexOf('/')) return undefined;
  const ext = path.slice(dot + 1).toLowerCase();
  return (CONVERTED_FORMATS as readonly string[]).includes(ext)
    ? (ext as ConvertedFormat)
    : undefined;
}

/**
 * Characters of a text as the reader counts them: Unicode code points, as Python's `len`. Not
 * `text.length`, which counts UTF-16 units: a character outside the Basic Multilingual Plane (for
 * example 𠮷, or an emoji) is one code point but two UTF-16 units.
 */
export function charCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    // A high surrogate followed by a low surrogate is one code point.
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/** Limits of one conversion (configuration `knowledge.converted.*`, QUESTIONS #768). */
export interface ConvertLimits {
  /** Characters (code points, `charCount`) of Markdown after conversion. */
  readonly maxChars: number;
  /** Sheets of a workbook. */
  readonly maxSheets: number;
  /** Non-empty rows of a workbook, over all its sheets. */
  readonly maxRows: number;
  /** Wall-clock time of the conversion. */
  readonly timeoutMs: number;
}

export interface ConvertedDocument {
  readonly markdown: string;
  /** `charCount(markdown)`: code points, never UTF-16 units. */
  readonly chars: number;
  /** 0 for a file that is not a workbook. */
  readonly sheets: number;
  readonly rows: number;
  /** The reader's version: a new version converts again (QUESTIONS #766). */
  readonly reader: string;
}

/**
 * Why a file was not converted. `reader_unavailable`: the reader did not answer or answered
 * outside its contract (the run's index fails, ADR-M89 §2.3). `document_unreadable`: corrupt,
 * encrypted, of another kind, or without text. `document_too_large`: over a limit.
 */
export const DOCUMENT_READER_ERROR_CODES = [
  'reader_unavailable',
  'document_unreadable',
  'document_too_large',
] as const;
export type DocumentReaderErrorCode = (typeof DOCUMENT_READER_ERROR_CODES)[number];

/** The reader's own refusal codes (`reason`). Anything else is recorded as `other`. */
export const DOCUMENT_READER_REASONS = [
  'file_too_large',
  'too_many_chars',
  'too_many_sheets',
  'too_many_rows',
  'timeout',
  'cpu_limit',
  'memory_limit',
  'zip_too_many_entries',
  'zip_too_large',
  'zip_ratio',
  'encrypted',
  'not_docx',
  'not_xlsx',
  'not_pptx',
  'not_pdf',
  'no_text',
  'parse_failed',
  'unsupported_format',
  'other',
] as const;
export type DocumentReaderReason = (typeof DOCUMENT_READER_REASONS)[number];

export class DocumentReaderError extends Error {
  override readonly name = 'DocumentReaderError';

  constructor(
    readonly code: DocumentReaderErrorCode,
    readonly reason: DocumentReaderReason = 'other',
  ) {
    super(`document_reader.${code}.${reason}`);
  }
}

export interface DocumentReader {
  /** One file → Markdown. Throws `DocumentReaderError`. */
  convert(
    format: ConvertedFormat,
    bytes: Uint8Array,
    limits: ConvertLimits,
  ): Promise<ConvertedDocument>;
  /** The reader's version, from its health check. Throws `reader_unavailable`. */
  version(): Promise<string>;
}

/**
 * Formats of a document uploaded to a project (task X05 PR 3a, ADR-M89 §2.8, QUESTIONS #785):
 * Markdown, and every format the reader converts, whatever `knowledge.converted.formats` says
 * (that list is for the repository's files).
 */
export const UPLOADED_DOCUMENT_FORMATS = ['md', ...CONVERTED_FORMATS] as const;
export type UploadedDocumentFormat = (typeof UPLOADED_DOCUMENT_FORMATS)[number];
