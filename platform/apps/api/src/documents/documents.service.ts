// A project's uploaded documents for the authenticated caller (task X05 PR 3a, ADR-M89 §2.8,
// QUESTIONS #781–#785). No role on the project → 404. Without an evidence store (dev mode without
// OpenBao) an upload answers `evidence_unavailable` after the access checks; the list then shows
// no names.
import type { DataClass, EvidenceStore } from '@sdlc/contracts';
import { listProjectDocuments, removeProjectDocument, uploadProjectDocument } from '@sdlc/core';

import type { Principal } from '../auth/principal.js';
import { presentProject } from '../memory/present.js';
import { presentDocument } from './present.js';

export class DocumentsService {
  constructor(private readonly store: EvidenceStore | undefined) {}

  async upload(
    p: Principal,
    slug: string,
    input: { name: string; dataClass: DataClass; content: Buffer },
  ): Promise<{ created: boolean; body: Record<string, unknown> }> {
    const result = await uploadProjectDocument(p.scope, this.store, {
      projectSlug: slug,
      actorId: p.userId,
      name: input.name,
      dataClass: input.dataClass,
      content: input.content,
    });
    return {
      created: result.created,
      body: {
        project: presentProject(result.project),
        created: result.created,
        document: presentDocument(result.document, result.name),
      },
    };
  }

  async list(
    p: Principal,
    slug: string,
    includeRemoved: boolean,
  ): Promise<Record<string, unknown>> {
    const { project, documents } = await listProjectDocuments(p.scope, this.store, {
      projectSlug: slug,
      actorId: p.userId,
      includeRemoved,
    });
    return {
      project: presentProject(project),
      documents: documents.map(({ document, name }) => presentDocument(document, name)),
    };
  }

  async remove(p: Principal, slug: string, id: string): Promise<Record<string, unknown>> {
    const { project, document } = await removeProjectDocument(p.scope, {
      projectSlug: slug,
      actorId: p.userId,
      documentId: id,
    });
    return { project: presentProject(project), document: presentDocument(document, null) };
  }
}
