// Response bodies of a project's uploaded documents (snake_case, fields picked explicitly). The
// name is read back from the evidence store; the rest are IDs, a hash, a size, codes and dates.
import type { ProjectDocument } from '@sdlc/core';

export function presentDocument(
  row: ProjectDocument,
  name: string | null,
): Record<string, unknown> {
  return {
    id: row.id,
    name,
    sha256: row.sha256,
    bytes: Number(row.bytes),
    format: row.format,
    data_class: row.data_class,
    uploaded_by: row.uploaded_by,
    created_at: row.created_at.toISOString(),
    removed: row.removed_at !== null,
    removed_at: row.removed_at?.toISOString() ?? null,
    removed_by: row.removed_by,
    last_used_at: row.last_used_at?.toISOString() ?? null,
    purged: row.purged_at !== null,
  };
}
