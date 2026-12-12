// `adlc docs upload|list|remove` over the API (task X05 PR 3a, ADR-M89 §2.8, QUESTIONS #781–#785).
// A requirement document that is not in the repository (Markdown, Word, Excel, PowerPoint, PDF)
// goes to the project; runs with a `read_documents` tool index it with the repository's files.
// Upload and remove: `access.document_write_roles`; list: who reads the project's intents.
// Removing is a mark: later runs no longer index the document; its bytes stay until the purge.
import fs from 'node:fs';
import path from 'node:path';

import { DATA_CLASSES } from '@sdlc/contracts';
import { t } from '@sdlc/messages';

import { RawBody } from '../api/client.js';
import {
  projectDocumentListSchema,
  projectDocumentRemoveSchema,
  projectDocumentUploadSchema,
  type ProjectDocumentView,
} from '../api/schemas.js';
import { parseCommand, segment, withApi } from '../api/session.js';
import { EXIT, type CliContext } from '../context.js';
import { say, show, toJson } from '../output.js';

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The api's largest upload body (`upload-body.ts`); the project's own limit may be lower. */
export const DOCS_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** The data classes an upload may carry: never `prohibited`. */
const UPLOAD_CLASSES = DATA_CLASSES.filter((c) => c !== 'prohibited') as readonly string[];

export async function runDocs(args: readonly string[], ctx: CliContext): Promise<number> {
  const [command, project, ...rest] = args;
  if (project === undefined || !SLUG.test(project)) return usage(ctx);
  const route = `/v1/projects/${segment(project)}/documents`;
  if (command === 'upload') return upload(rest, route, ctx);
  if (command === 'list') return list(rest, route, ctx);
  if (command === 'remove') return remove(rest, route, ctx);
  return usage(ctx);
}

async function upload(rest: readonly string[], route: string, ctx: CliContext): Promise<number> {
  const parsed = parseCommand(
    rest,
    { 'data-class': { type: 'string' }, name: { type: 'string' } },
    1,
  );
  const [file] = parsed?.positionals ?? [];
  const dataClass = parsed?.values['data-class'];
  const nameFlag = parsed?.values.name;
  if (
    !parsed ||
    file === undefined ||
    file.trim() === '' ||
    typeof dataClass !== 'string' ||
    !UPLOAD_CLASSES.includes(dataClass) ||
    (nameFlag !== undefined && typeof nameFlag !== 'string')
  ) {
    return usage(ctx);
  }
  const bytes = readDocument(file, ctx);
  if (bytes === undefined) return EXIT.usage;
  const name = typeof nameFlag === 'string' ? nameFlag : path.basename(file);
  // A name that is not well-formed Unicode (a lone surrogate) cannot be sent.
  if (!name.isWellFormed()) {
    ctx.stderr(t('cli.docs.name_invalid'));
    return EXIT.usage;
  }
  const json = parsed.values.json === true;
  return withApi(ctx, json, async (client) => {
    const view = await client.upload(
      route,
      projectDocumentUploadSchema,
      new RawBody(bytes, { 'x-sdlc-document-name': encodeURIComponent(name.normalize('NFC')) }),
      { data_class: dataClass },
    );
    if (json) ctx.stdout(toJson(view));
    else {
      say(ctx, view.created ? 'cli.docs.uploaded' : 'cli.docs.unchanged', {
        project: view.project.slug,
        id: view.document.id,
        name: show(view.document.name),
        format: view.document.format,
        bytes: view.document.bytes,
        data_class: view.document.data_class,
      });
    }
    return EXIT.ok;
  });
}

/** The file's bytes, or undefined after a message (missing, not a file, too large). */
function readDocument(file: string, ctx: CliContext): Buffer | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    ctx.stderr(t('cli.docs.file_missing'));
    return undefined;
  }
  if (!stat.isFile()) {
    ctx.stderr(t('cli.docs.file_missing'));
    return undefined;
  }
  if (stat.size > DOCS_UPLOAD_MAX_BYTES) {
    ctx.stderr(t('cli.docs.file_too_large', { maximum: DOCS_UPLOAD_MAX_BYTES }));
    return undefined;
  }
  try {
    return fs.readFileSync(file);
  } catch {
    ctx.stderr(t('cli.docs.file_missing'));
    return undefined;
  }
}

async function list(rest: readonly string[], route: string, ctx: CliContext): Promise<number> {
  const parsed = parseCommand(rest, { all: { type: 'boolean', default: false } });
  if (!parsed) return usage(ctx);
  const json = parsed.values.json === true;
  const all = parsed.values.all === true;
  return withApi(ctx, json, async (client) => {
    const view = await client.get(route, projectDocumentListSchema, {
      include_removed: all ? 'true' : undefined,
    });
    if (json) {
      ctx.stdout(toJson(view));
      return EXIT.ok;
    }
    if (view.documents.length === 0) {
      say(ctx, 'cli.docs.none', { project: view.project.slug });
      return EXIT.ok;
    }
    say(ctx, 'cli.docs.list_header', { project: view.project.slug });
    for (const document of view.documents) ctx.stdout(line(document));
    return EXIT.ok;
  });
}

async function remove(rest: readonly string[], route: string, ctx: CliContext): Promise<number> {
  const parsed = parseCommand(rest, {}, 1);
  const [id] = parsed?.positionals ?? [];
  if (!parsed || id === undefined || !UUID.test(id)) return usage(ctx);
  const json = parsed.values.json === true;
  return withApi(ctx, json, async (client) => {
    const view = await client.delete(`${route}/${segment(id)}`, projectDocumentRemoveSchema);
    if (json) ctx.stdout(toJson(view));
    else say(ctx, 'cli.docs.removed', { project: view.project.slug, id: view.document.id });
    return EXIT.ok;
  });
}

function line(document: ProjectDocumentView): string {
  return t(document.removed ? 'cli.docs.line_removed' : 'cli.docs.line', {
    id: document.id,
    name: show(document.name),
    format: document.format,
    bytes: document.bytes,
    data_class: document.data_class,
    created_at: document.created_at,
    last_used_at: show(document.last_used_at),
  });
}

function usage(ctx: CliContext): number {
  ctx.stderr(t('cli.docs.usage'));
  return EXIT.usage;
}
