import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import {
  FILE_UPLOAD_CONTENT_TYPE,
  type AttachmentDto,
} from '@claude-remote-manager/shared-types';

/** URL of an attachment (an image inline, a file as a download). */
export const attachmentUrl = (id: string) =>
  `/api/attachments/${encodeURIComponent(id)}`;

/** Uploads images and files for messages. */
@Injectable({ providedIn: 'root' })
export class AttachmentsApi {
  private readonly http = inject(HttpClient);

  /**
   * An image goes with its own type; any other file as
   * `application/octet-stream` with its type in `X-Media-Type`.
   */
  upload(
    file: Blob,
    name: string | null,
    image: boolean,
  ): Observable<AttachmentDto> {
    return this.http.post<AttachmentDto>('/api/attachments', file, {
      headers: {
        'Content-Type': image ? file.type : FILE_UPLOAD_CONTENT_TYPE,
        ...(!image && file.type ? { 'X-Media-Type': file.type } : {}),
        ...(name ? { 'X-File-Name': encodeURIComponent(name) } : {}),
      },
    });
  }
}
