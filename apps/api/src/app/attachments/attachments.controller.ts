import { createReadStream } from 'node:fs';
import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Param,
  PayloadTooLargeException,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  FILE_UPLOAD_CONTENT_TYPE,
  type AttachmentDto,
} from '@claude-remote-manager/shared-types';
import { contentDisposition } from '../shown-files/shown-file-headers';
import { AttachmentStore } from './attachment.store';

/**
 * Headers of content that came from users or sessions, served from the
 * app's own origin: never sniffed into another type, never run as a page
 * with the app's privileges (`sandbox` gives it an opaque origin even when
 * opened directly), loads nothing.
 */
export const CONTENT_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'private, max-age=31536000, immutable',
};

/**
 * Images and files for user messages. Uploads are the API's only non-JSON
 * request bodies: the request guard lets image and
 * `application/octet-stream` bodies through to this route only (see
 * `RAW_BODY_ROUTES`).
 */
@Controller('attachments')
export class AttachmentsController {
  constructor(private readonly store: AttachmentStore) {}

  /**
   * Uploads an image or a file (body: its content; `Content-Type` an
   * image's type, or `application/octet-stream` with the file's own type
   * in `X-Media-Type`; optional `X-File-Name`, URL-encoded). It is
   * attached when a message names it.
   */
  @Post()
  @HttpCode(201)
  async upload(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AttachmentDto> {
    const mediaType = (value: unknown) =>
      (typeof value === 'string' ? value : '')
        .split(';')[0]
        .trim()
        .toLowerCase();
    let type = mediaType(request.headers['content-type']);
    if (type === FILE_UPLOAD_CONTENT_TYPE) {
      type = mediaType(request.headers['x-media-type']) || type;
    }
    let name: string | null = null;
    const header = request.headers['x-file-name'];
    if (typeof header === 'string' && header) {
      try {
        name = decodeURIComponent(header);
      } catch {
        throw new BadRequestException('X-File-Name must be URL-encoded');
      }
    }
    const length = Number(request.headers['content-length']);
    if (Number.isFinite(length)) {
      // The connection stays open here: closing it while the client still
      // sends could lose the answer.
      this.store.checkSize(length);
    }
    // Not destroyed when the store stops reading (too large): the answer
    // still has to go out on the same connection.
    try {
      return await this.store.create(
        request.iterator({ destroyOnReturn: false }),
        type,
        name,
      );
    } catch (error) {
      if (error instanceof PayloadTooLargeException) {
        // The rest of the body is not read: no further request can follow.
        response.setHeader('Connection', 'close');
      } else if (request.destroyed && !request.complete) {
        // Cancelled by the user or cut off: no error of the server.
        throw new BadRequestException('The upload was aborted');
      }
      throw error;
    }
  }

  @Get(':id')
  content(@Param('id') id: string, @Res() response: Response): void {
    const { path, attachment } = this.store.content(id);
    const image = attachment.kind === 'image';
    response.set({
      ...CONTENT_SECURITY_HEADERS,
      // A file is always a download, whatever type it claims.
      'Content-Type': image ? attachment.mediaType : FILE_UPLOAD_CONTENT_TYPE,
      'Content-Length': String(attachment.size),
      'Content-Disposition': image
        ? 'inline'
        : contentDisposition('attachment', attachment.name ?? 'file'),
    });
    createReadStream(path)
      .on('error', () => response.destroy())
      .pipe(response);
  }
}
