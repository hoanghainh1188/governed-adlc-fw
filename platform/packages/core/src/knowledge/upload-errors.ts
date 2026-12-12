// Refusals of the commands on a project's uploaded documents (task X05 PR 3a, design/ADR-M89
// §2.8, QUESTIONS #781–#785). Codes only; the API and the CLI render them through the message
// catalog (`documents.error.<code>`, NFR-08).
import { t, type MessageKey } from '@sdlc/messages';

export const PROJECT_DOCUMENT_ERROR_CODES = [
  /** The project does not exist or the caller holds no role on it. */
  'project_not_found',
  /** The caller's roles do not allow this action (`access.document_write_roles`). */
  'forbidden',
  /** The project is archived: nothing is uploaded to it. */
  'project_archived',
  /** The name is empty, too long, holds a control character, a slash or a backslash. */
  'name_invalid',
  /** The name's extension is not one of `.md`, `.markdown`, `.docx`, `.xlsx`, `.pptx`, `.pdf`. */
  'format_not_allowed',
  /** The file has no bytes. */
  'document_empty',
  /** The file is larger than the project's limit for its format. */
  'document_too_large',
  /** The bytes do not match the format (not UTF-8 Markdown, not an Office or PDF file). */
  'document_invalid',
  /** The project has no AI record (D-02 FR-19): no client document goes to an agent. */
  'ai_record_missing',
  /** The data class is `prohibited`, or the project's AI record does not allow it. */
  'data_class_not_allowed',
  /** The project holds `knowledge.uploads.max_documents` documents already. */
  'too_many_documents',
  /** The upload would pass `knowledge.uploads.max_total_bytes`. */
  'too_many_bytes',
  'data_class_differs',
  /** No document with that ID in the project. */
  'document_not_found',
  /** The document was removed already. */
  'document_removed',
  /** This process has no evidence store, or the store did not answer. */
  'store_unavailable',
] as const;
export type ProjectDocumentErrorCode = (typeof PROJECT_DOCUMENT_ERROR_CODES)[number];

export class ProjectDocumentError extends Error {
  override readonly name = 'ProjectDocumentError';

  constructor(
    readonly code: ProjectDocumentErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const PROJECT_DOCUMENT_ERROR_MESSAGES = {
  project_not_found: 'documents.error.project_not_found',
  forbidden: 'documents.error.forbidden',
  project_archived: 'documents.error.project_archived',
  name_invalid: 'documents.error.name_invalid',
  format_not_allowed: 'documents.error.format_not_allowed',
  document_empty: 'documents.error.document_empty',
  document_too_large: 'documents.error.document_too_large',
  document_invalid: 'documents.error.document_invalid',
  ai_record_missing: 'documents.error.ai_record_missing',
  data_class_not_allowed: 'documents.error.data_class_not_allowed',
  too_many_documents: 'documents.error.too_many_documents',
  too_many_bytes: 'documents.error.too_many_bytes',
  data_class_differs: 'documents.error.data_class_differs',
  document_not_found: 'documents.error.document_not_found',
  document_removed: 'documents.error.document_removed',
  store_unavailable: 'documents.error.store_unavailable',
} as const satisfies Record<ProjectDocumentErrorCode, MessageKey>;

export function projectDocumentErrorMessage(error: ProjectDocumentError, locale?: string): string {
  return t(PROJECT_DOCUMENT_ERROR_MESSAGES[error.code], {}, locale);
}
