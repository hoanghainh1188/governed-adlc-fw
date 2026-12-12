// Uploaded documents of a project (task X05 PR 3a, ADR-M89 §2.8): upload, list, remove. For the
// CLI (`adlc docs`): no dashboard session may write here. An upload is the file's raw bytes
// (`application/octet-stream`); `upload-body.ts` lets only this route take a large body.
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';

import { projectSlugSchema } from '../ai-records/schemas.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import { ApiError } from '../errors/api-error.js';
import { DOCUMENTS } from '../tokens.js';
import { parseRequest } from '../validation.js';
import type { DocumentsService } from './documents.service.js';
import {
  DOCUMENT_NAME_HEADER,
  documentIdSchema,
  documentNameHeaderSchema,
  listDocumentsQuerySchema,
  uploadDocumentQuerySchema,
} from './schemas.js';

@Controller('v1/projects/:project/documents')
export class DocumentsController {
  constructor(@Inject(DOCUMENTS) private readonly documents: DocumentsService) {}

  @Post()
  async upload(
    @CurrentPrincipal() p: Principal,
    @Param('project') project: string,
    @Query() query: unknown,
    @Headers(DOCUMENT_NAME_HEADER) name: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: { status(code: number): unknown },
  ): Promise<Record<string, unknown>> {
    const slug = parseRequest(projectSlugSchema, project, 'path');
    const { data_class } = parseRequest(uploadDocumentQuerySchema, query ?? {}, 'query');
    const decoded = parseRequest(documentNameHeaderSchema, name, 'header');
    // Only `application/octet-stream` arrives as bytes (`upload-body.ts`).
    if (!Buffer.isBuffer(body)) {
      throw new ApiError(400, 'invalid_request', undefined, [
        { path: 'body', issue: 'not_octet_stream' },
      ]);
    }
    const result = await this.documents.upload(p, slug, {
      name: decoded,
      dataClass: data_class,
      content: body,
    });
    reply.status(result.created ? 201 : 200);
    return result.body;
  }

  @Get()
  list(
    @CurrentPrincipal() p: Principal,
    @Param('project') project: string,
    @Query() query: unknown,
  ): Promise<Record<string, unknown>> {
    const input = parseRequest(listDocumentsQuerySchema, query ?? {}, 'query');
    return this.documents.list(
      p,
      parseRequest(projectSlugSchema, project, 'path'),
      input.include_removed === 'true',
    );
  }

  @Delete(':id')
  @HttpCode(200)
  remove(
    @CurrentPrincipal() p: Principal,
    @Param('project') project: string,
    @Param('id') id: string,
  ): Promise<Record<string, unknown>> {
    return this.documents.remove(
      p,
      parseRequest(projectSlugSchema, project, 'path'),
      parseRequest(documentIdSchema, id, 'path'),
    );
  }
}
