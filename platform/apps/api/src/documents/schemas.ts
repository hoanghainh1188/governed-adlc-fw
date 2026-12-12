// Request schemas of a project's uploaded documents (task X05 PR 3a, ADR-M89 §2.8). The file's
// bytes are the raw body; its name comes in a header, percent-encoded (UTF-8), so any language
// fits. Codes and IDs only otherwise.
import { DATA_CLASSES } from '@sdlc/contracts';
import { z } from 'zod';

/** The header that carries the document's name, percent-encoded. */
export const DOCUMENT_NAME_HEADER = 'x-sdlc-document-name';

export const uploadDocumentQuerySchema = z.strictObject({
  data_class: z.enum(DATA_CLASSES),
});

export const listDocumentsQuerySchema = z.strictObject({
  include_removed: z.enum(['true', 'false']).optional(),
});

/** The percent-encoded name: at most 200 code points of 4 UTF-8 bytes, 3 characters each. */
export const documentNameHeaderSchema = z
  .string()
  .min(1)
  .max(2400)
  .transform((value, ctx) => {
    try {
      return decodeURIComponent(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'not percent-encoded UTF-8' });
      return z.NEVER;
    }
  });

export const documentIdSchema = z.string().uuid();
