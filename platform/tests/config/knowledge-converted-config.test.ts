// Office and PDF files in the document index (X05 PR 2b, design/ADR-M114, QUESTIONS #767, #768):
// `knowledge.converted` is off by default (no format) with the limits Harry chose; the formats the
// reader converts, each once; the bounds of each limit, inside the reader service's own.
import { describe, expect, it } from 'vitest';

import { keysAndPaths, loadErrors, loadValid } from './helpers';

const converted = (body: string) => `knowledge:\n  converted:\n    ${body}\n`;

describe('knowledge.converted', () => {
  it('is off by default: no format; 20 MiB, 2,000,000 / 5,000,000 characters, 20 sheets, 20,000 rows, 30 s', () => {
    const { config, warnings } = loadValid();
    expect(config.knowledge.converted).toEqual({
      formats: [],
      max_file_bytes: 20 * 1024 * 1024,
      max_chars: 2_000_000,
      max_total_chars: 5_000_000,
      max_sheets: 20,
      max_rows: 20_000,
      timeout_ms: 30_000,
    });
    expect(warnings).toEqual([]);
  });

  it('turns formats on one by one; the other limits keep their defaults', () => {
    const { config } = loadValid(converted('formats: [docx, xlsx, pptx, pdf]'));
    expect(config.knowledge.converted.formats).toEqual(['docx', 'xlsx', 'pptx', 'pdf']);
    expect(config.knowledge.converted.max_rows).toBe(20_000);
    expect(loadValid(converted('formats: [pdf]')).config.knowledge.converted.formats).toEqual([
      'pdf',
    ]);
  });

  it('refuses a format listed twice', () => {
    expect(keysAndPaths(loadErrors(converted('formats: [pdf, pdf]')))).toContainEqual([
      'config.schema.duplicate_item',
      'knowledge.converted.formats',
    ]);
  });

  it.each([
    ['formats: [doc]', 'knowledge.converted.formats[0]'],
    ['formats: [md]', 'knowledge.converted.formats[0]'],
    ['max_file_bytes: 0', 'knowledge.converted.max_file_bytes'],
    ['max_file_bytes: 52428801', 'knowledge.converted.max_file_bytes'],
    ['max_chars: 999', 'knowledge.converted.max_chars'],
    ['max_chars: 10000001', 'knowledge.converted.max_chars'],
    ['max_total_chars: 999', 'knowledge.converted.max_total_chars'],
    ['max_total_chars: 50000001', 'knowledge.converted.max_total_chars'],
    ['max_sheets: 0', 'knowledge.converted.max_sheets'],
    ['max_sheets: 201', 'knowledge.converted.max_sheets'],
    ['max_rows: 0', 'knowledge.converted.max_rows'],
    ['max_rows: 1000001', 'knowledge.converted.max_rows'],
    ['timeout_ms: 999', 'knowledge.converted.timeout_ms'],
    ['timeout_ms: 300001', 'knowledge.converted.timeout_ms'],
    ['timeout_ms: 1.5', 'knowledge.converted.timeout_ms'],
    ['ocr: true', 'knowledge.converted'],
  ])('refuses %s', (line, path) => {
    const paths = keysAndPaths(loadErrors(converted(line))).map(([, p]) => p);
    expect(paths).toContain(path);
  });
});
