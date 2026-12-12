// X05 PR 3a (design/ADR-M89 §2.8, QUESTIONS #781, #785): the checks of an uploaded document made
// before any database or store call: the name, its format, and whether the bytes match it.
import { describe, expect, it } from 'vitest';

import { ProjectDocumentError } from '../../packages/core/src/knowledge/upload-errors.js';
import { bytesMatchFormat, checkDocumentName } from '../../packages/core/src/knowledge/uploads.js';

const refusal = (name: string): string => {
  try {
    checkDocumentName(name);
  } catch (error) {
    if (error instanceof ProjectDocumentError) return error.code;
    throw error;
  }
  return 'accepted';
};

describe('checkDocumentName', () => {
  it.each([
    ['要件定義書.xlsx', 'xlsx'],
    ['Spec v2.DOCX', 'docx'],
    ['slides.pptx', 'pptx'],
    ['contract.pdf', 'pdf'],
    ['notes.md', 'md'],
    ['notes.markdown', 'md'],
  ])('takes %s as %s', (name, format) => {
    expect(checkDocumentName(name).format).toBe(format);
  });

  it('stores the name in Unicode NFC', () => {
    const decomposed = 'Café.md';
    expect(checkDocumentName(decomposed).name).toBe('Café.md');
  });

  it.each([
    ['', 'name_invalid'],
    ['a/b.md', 'name_invalid'],
    ['a\\b.md', 'name_invalid'],
    ['../x.md', 'name_invalid'],
    ['.hidden.md', 'name_invalid'],
    [' spaced.md', 'name_invalid'],
    ['tab\there.md', 'name_invalid'],
    ['rtl‮txt.md', 'name_invalid'],
    [`${'あ'.repeat(198)}.md`, 'name_invalid'],
    ['notes.txt', 'format_not_allowed'],
    ['notes', 'format_not_allowed'],
    ['archive.zip', 'format_not_allowed'],
  ])('refuses %j (%s)', (name, code) => {
    expect(refusal(name)).toBe(code);
  });

  it('allows 200 code points, counting a rare kanji once', () => {
    expect(refusal(`${'𠮷'.repeat(197)}.md`)).toBe('accepted');
  });
});

describe('bytesMatchFormat', () => {
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
  const pdf = Buffer.from('%PDF-1.7\n', 'latin1');

  it('Markdown: valid UTF-8 without a NUL', () => {
    expect(bytesMatchFormat('md', Buffer.from('# 要件\n', 'utf8'))).toBe(true);
    expect(bytesMatchFormat('md', Buffer.from([0x23, 0xff, 0xfe]))).toBe(false);
    expect(bytesMatchFormat('md', Buffer.from([0x23, 0x00, 0x41]))).toBe(false);
  });

  it('Office: a ZIP file; PDF: %PDF-', () => {
    for (const format of ['docx', 'xlsx', 'pptx'] as const) {
      expect(bytesMatchFormat(format, zip)).toBe(true);
      expect(bytesMatchFormat(format, pdf)).toBe(false);
    }
    expect(bytesMatchFormat('pdf', pdf)).toBe(true);
    expect(bytesMatchFormat('pdf', zip)).toBe(false);
  });
});
