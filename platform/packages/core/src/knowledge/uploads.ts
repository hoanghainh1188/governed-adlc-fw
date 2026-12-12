// Documents uploaded to a project (task X05 PR 3a, design/ADR-M89 §2.8, ADR-M114 §4 (b);
// QUESTIONS #781–#785). A person uploads a requirement document (Markdown, Word, Excel,
// PowerPoint, PDF) that is not in the repository; later runs with a `read_documents` tool index it
// with the repository's files (X05 PR 3b).
//
// - Who: a role on the project in `access.document_write_roles` uploads and removes (default
//   `person_a`, `pm_brse`; never `viewer`, rule M38); a role in `access.intent_read_roles` lists.
//   No role on the project: the project is not found.
// - What: the name's extension gives the format; the bytes must match it (UTF-8 Markdown, an
//   Office ZIP, a PDF). Limits: `knowledge.max_file_bytes` (Markdown) or
//   `knowledge.converted.max_file_bytes` (others) per file; `knowledge.uploads.*` per project.
// - Data class: given by the uploader, never `prohibited`, and one the project's AI record allows
//   (D-02 FR-19, QUESTIONS #782).
// - Where: two objects of the document in the evidence store, never overwritten: the bytes at
//   `documents/<tenant>/<project>/<document ID>.bin` and the name at `….name` (QUESTIONS #781).
//   Each document owns its objects, so the purge of one never touches another's. The platform's row holds the ID, the hash, the size, the format and the data
//   class only (R030, R031). Logs and audit events never hold a name or a text.
// - Removing is a mark (QUESTIONS #783): later runs no longer index the document; its bytes stay
//   until the retention, archive or client-deletion purge (X05 PR 3c).
import { createHash, randomUUID } from 'node:crypto';

import {
  EvidenceError,
  type DataClass,
  type EvidenceStore,
  type ProjectRole,
  type UploadedDocumentFormat,
} from '@sdlc/contracts';

import { aiRecordRefusal } from '../ai-record/rules.js';
import { loadAiRecordFacts } from '../ai-record/service.js';
import { DbError } from '../db/errors.js';
import type { Project, ProjectDocument } from '../db/schema.js';
import type { TenantScope } from '../db/tenant-scope.js';
import { loadEffectiveConfig } from '../registry/effective-config.js';
import { ProjectDocumentError } from './upload-errors.js';

/** At most this many code points in a document's name. */
export const DOCUMENT_NAME_MAX_CHARS = 200;
/** A stored name is read back with this limit (4 bytes per code point at most). */
const NAME_MAX_BYTES = DOCUMENT_NAME_MAX_CHARS * 4;

const EXTENSIONS: Readonly<Record<string, UploadedDocumentFormat>> = {
  md: 'md',
  markdown: 'md',
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
  pdf: 'pdf',
};

/** A control or format character, a slash or a backslash. */
const BAD_NAME_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\]/u;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');

/**
 * The name as stored (Unicode NFC) and its format, from the extension. Refuses an empty or long
 * name, a control character, a path separator, a name starting with a dot, an unknown extension.
 */
export function checkDocumentName(raw: string): { name: string; format: UploadedDocumentFormat } {
  const name = raw.normalize('NFC');
  const chars = [...name].length;
  if (
    chars === 0 ||
    chars > DOCUMENT_NAME_MAX_CHARS ||
    BAD_NAME_CHAR.test(name) ||
    name.startsWith('.') ||
    name.trim() !== name
  ) {
    throw new ProjectDocumentError('name_invalid', 'the document name is not allowed');
  }
  const dot = name.lastIndexOf('.');
  const format = dot > 0 ? EXTENSIONS[name.slice(dot + 1).toLowerCase()] : undefined;
  if (!format) throw new ProjectDocumentError('format_not_allowed', 'unknown document format');
  return { name, format };
}

/** True when the bytes look like a file of the format (a first check; the reader checks more). */
export function bytesMatchFormat(format: UploadedDocumentFormat, bytes: Buffer): boolean {
  switch (format) {
    case 'md':
      if (bytes.includes(0)) return false;
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return true;
      } catch {
        return false;
      }
    case 'pdf':
      return bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC);
    default:
      return bytes.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC);
  }
}

export interface DocumentProjectAccess {
  readonly project: Project;
  readonly roles: readonly ProjectRole[];
}

async function documentProject(
  scope: TenantScope,
  projectSlug: string,
  actorId: string,
  needed: 'read' | 'write',
): Promise<DocumentProjectAccess> {
  const project = await scope.projects.getBySlug(projectSlug);
  const roles = project
    ? (await scope.roleBindings.listForUser(actorId))
        .filter((binding) => binding.project_id === project.id)
        .map((binding) => binding.role)
    : [];
  if (!project || roles.length === 0) {
    throw new ProjectDocumentError('project_not_found', `project ${projectSlug} not found`);
  }
  const { config } = await loadEffectiveConfig(scope.projectConfigs, project.id);
  const allowed =
    needed === 'write' ? config.access.document_write_roles : config.access.intent_read_roles;
  if (!roles.some((role) => allowed.includes(role))) {
    throw new ProjectDocumentError('forbidden', `the caller may not ${needed} documents`);
  }
  return { project, roles };
}

export interface UploadDocumentInput {
  readonly projectSlug: string;
  readonly actorId: string;
  /** The file's name, without a folder (`要件定義書.xlsx`). */
  readonly name: string;
  readonly dataClass: DataClass;
  readonly content: Buffer;
}

export interface UploadedDocument {
  readonly project: Project;
  readonly document: ProjectDocument;
  /** Null only when an earlier upload's name cannot be read back. */
  readonly name: string | null;
  /** False when the project already held a document with the same bytes (nothing stored). */
  readonly created: boolean;
}

const sha256Of = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

async function putObject(
  store: EvidenceStore,
  tenantId: string,
  path: string,
  content: Buffer,
  contentType: string,
): Promise<string> {
  try {
    return (await store.put(tenantId, path, content, contentType)).uri;
  } catch (error) {
    throw new ProjectDocumentError(
      'store_unavailable',
      `the evidence store refused the document (${error instanceof EvidenceError ? error.code : 'error'})`,
    );
  }
}

/**
 * Uploads a document to the project. The same bytes again (not removed) give the existing
 * document back, with `created: false` and nothing stored.
 */
export async function uploadProjectDocument(
  scope: TenantScope,
  store: EvidenceStore | undefined,
  input: UploadDocumentInput,
): Promise<UploadedDocument> {
  const { project } = await documentProject(scope, input.projectSlug, input.actorId, 'write');
  if (project.status === 'archived') {
    throw new ProjectDocumentError('project_archived', `project ${project.slug} is archived`);
  }
  const { name, format } = checkDocumentName(input.name);
  const { config } = await loadEffectiveConfig(scope.projectConfigs, project.id);
  const bytes = input.content;
  if (bytes.length === 0) throw new ProjectDocumentError('document_empty', 'the file is empty');
  const maxBytes =
    format === 'md' ? config.knowledge.max_file_bytes : config.knowledge.converted.max_file_bytes;
  if (bytes.length > maxBytes) {
    throw new ProjectDocumentError('document_too_large', 'the file is over the limit');
  }
  if (!bytesMatchFormat(format, bytes)) {
    throw new ProjectDocumentError('document_invalid', 'the bytes do not match the format');
  }
  const refusal =
    input.dataClass === 'prohibited'
      ? 'data_class_not_allowed'
      : aiRecordRefusal(await loadAiRecordFacts(scope, project.id), input.dataClass);
  if (refusal) throw new ProjectDocumentError(refusal, 'the data class is not allowed');
  if (!store) throw new ProjectDocumentError('store_unavailable', 'no evidence store');
  const sha256 = sha256Of(bytes);

  const same = (existing: ProjectDocument): Promise<UploadedDocument> => {
    if (existing.data_class !== input.dataClass) {
      throw new ProjectDocumentError('data_class_differs', 'stored with another data class');
    }
    return readName(store, existing).then((stored) => ({
      project,
      document: existing,
      name: stored,
      created: false,
    }));
  };
  const checkTotals = (totals: { documents: number; bytes: number }) => {
    if (totals.documents + 1 > config.knowledge.uploads.max_documents) {
      throw new ProjectDocumentError('too_many_documents', 'the project holds the most documents');
    }
    if (totals.bytes + bytes.length > config.knowledge.uploads.max_total_bytes) {
      throw new ProjectDocumentError('too_many_bytes', 'the project holds the most bytes');
    }
  };
  // Early answers before the bytes are stored; checked again under the lock below.
  const known = await scope.projectDocuments.activeByHash(project.id, sha256);
  if (known) return same(known);
  checkTotals(await scope.projectDocuments.totals(project.id));

  // The objects go first, outside the transaction, so no lock is held during the transfer.
  // Their keys are new random IDs; if the row is never written, the objects have no row
  // (the sweep of X05 PR 3c deletes them).
  const id = randomUUID();
  const storageUri = await putObject(
    store,
    scope.tenantId,
    `${project.id}/${id}.bin`,
    bytes,
    'application/octet-stream',
  );
  const nameUri = await putObject(
    store,
    scope.tenantId,
    `${project.id}/${id}.name`,
    Buffer.from(name, 'utf8'),
    'text/plain; charset=utf-8',
  );

  return scope.transaction(async (tx) => {
    // One upload per project at a time: the limits count what the others stored.
    await tx.projectDocuments.lockProject(project.id);
    const existing = await tx.projectDocuments.activeByHash(project.id, sha256);
    if (existing) return same(existing);
    checkTotals(await tx.projectDocuments.totals(project.id));
    let document: ProjectDocument;
    try {
      document = await tx.projectDocuments.create({
        id,
        projectId: project.id,
        sha256,
        bytes: bytes.length,
        format,
        dataClass: input.dataClass,
        storageUri,
        nameUri,
        uploadedBy: input.actorId,
      });
    } catch (error) {
      if (error instanceof DbError && error.code === 'conflict') {
        throw new ProjectDocumentError('store_unavailable', 'a parallel upload of the same bytes');
      }
      throw error;
    }
    await tx.audit.append({
      action: 'knowledge.document_uploaded',
      actorType: 'human',
      actorId: input.actorId,
      entityId: project.id,
      payload: {
        document_id: document.id,
        sha256,
        bytes: bytes.length,
        format,
        data_class: input.dataClass,
      },
    });
    return { project, document, name, created: true };
  });
}

/** The stored name of a document, or null when it cannot be read (purged, store down). */
async function readName(store: EvidenceStore, document: ProjectDocument): Promise<string | null> {
  if (document.purged_at !== null) return null;
  try {
    const bytes = await store.get(document.name_uri, { maxBytes: NAME_MAX_BYTES });
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export interface ListedDocument {
  readonly document: ProjectDocument;
  /** Null without a store, after the purge, or when the name cannot be read. */
  readonly name: string | null;
}

/** The project's documents, oldest first; with `includeRemoved` also the removed ones. */
export async function listProjectDocuments(
  scope: TenantScope,
  store: EvidenceStore | undefined,
  input: {
    readonly projectSlug: string;
    readonly actorId: string;
    readonly includeRemoved?: boolean;
  },
): Promise<{ project: Project; documents: ListedDocument[] }> {
  const { project } = await documentProject(scope, input.projectSlug, input.actorId, 'read');
  const rows = await scope.projectDocuments.list(project.id, {
    includeRemoved: input.includeRemoved ?? false,
  });
  const documents: ListedDocument[] = [];
  for (const document of rows) {
    documents.push({ document, name: store ? await readName(store, document) : null });
  }
  return { project, documents };
}

/** Removes a document from the project: later runs no longer index it (QUESTIONS #783). */
export async function removeProjectDocument(
  scope: TenantScope,
  input: { readonly projectSlug: string; readonly actorId: string; readonly documentId: string },
): Promise<{ project: Project; document: ProjectDocument }> {
  const { project } = await documentProject(scope, input.projectSlug, input.actorId, 'write');
  return scope.transaction(async (tx) => {
    const found = await tx.projectDocuments.get(project.id, input.documentId);
    if (!found) throw new ProjectDocumentError('document_not_found', 'no such document');
    const removed = await tx.projectDocuments.remove(project.id, found.id, input.actorId);
    if (!removed) throw new ProjectDocumentError('document_removed', 'removed already');
    await tx.audit.append({
      action: 'knowledge.document_removed',
      actorType: 'human',
      actorId: input.actorId,
      entityId: project.id,
      payload: { document_id: removed.id, sha256: removed.sha256 },
    });
    return { project, document: removed };
  });
}
