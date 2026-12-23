import { computed, signal } from '@angular/core';
import {
  IMAGE_ATTACHMENT_TYPES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  isImageAttachment,
  type AttachmentDto,
  type AttachmentKind,
  type ImageAttachmentType,
} from '@claude-remote-manager/shared-types';
import type { Subscription } from 'rxjs';
import { errorMessage } from '../repositories/repositories-api';
import { attachmentUrl, type AttachmentsApi } from './attachments-api';

/** An image or file added to a message that is not sent yet. */
export interface DraftAttachment {
  key: number;
  name: string;
  /** `image`: previewed and sent as image content; `file`: shown as a chip. */
  kind: AttachmentKind;
  size: number | null;
  /** An image's preview: an object URL of the file, or the uploaded image. */
  preview: string | null;
  state: 'uploading' | 'ready' | 'failed';
  attachment: AttachmentDto | null;
  error: string | null;
}

/** Whether a picked file goes as an image (the server checks again). */
export function isImageFile(file: Blob): boolean {
  return (
    IMAGE_ATTACHMENT_TYPES.includes(file.type as ImageAttachmentType) &&
    file.size <= MAX_IMAGE_ATTACHMENT_BYTES
  );
}

/** The files of a paste or drop, or of a file input. */
export function attachedFiles(
  list: FileList | DataTransferItemList | null,
): File[] {
  const files: File[] = [];
  if (!list) {
    return files;
  }
  for (let index = 0; index < list.length; index++) {
    const entry: File | DataTransferItem | null = list[index];
    const file =
      entry instanceof File
        ? entry
        : entry?.kind === 'file'
          ? entry.getAsFile()
          : null;
    if (file) {
      files.push(file);
    }
  }
  return files;
}

/** A size to show, decimal like the limit: `812 B`, `14 KB`, `3.1 MB`. */
export function formatSize(size: number): string {
  if (size < 1000) {
    return `${size} B`;
  }
  const kb = size / 1000;
  return kb < 1000 ? `${Math.round(kb)} KB` : `${(kb / 1000).toFixed(1)} MB`;
}

let nextKey = 1;

/**
 * The images and files of a message being written: each is uploaded right
 * away (checked again by the server), shown (images as previews, files as
 * chips), and can be removed before sending. The message then names the
 * uploads (`attachmentIds`).
 */
export class AttachmentDrafts {
  readonly images = signal<DraftAttachment[]>([]);
  /** An upload is still running. */
  readonly busy = computed(() =>
    this.images().some((image) => image.state === 'uploading'),
  );
  /** IDs of the uploads, in order. */
  readonly ids = computed(() =>
    this.images().flatMap((image) =>
      image.attachment && image.state === 'ready' ? [image.attachment.id] : [],
    ),
  );
  /** Why files were not added (size, count). */
  readonly notice = signal<string | null>(null);

  /** Uploads by draft key, to stop one that is removed. */
  private readonly uploads = new Map<number, Subscription>();

  constructor(private readonly api: AttachmentsApi) {}

  add(files: File[]): void {
    const problems: string[] = [];
    for (const file of files) {
      if (this.images().length >= MAX_ATTACHMENTS_PER_MESSAGE) {
        problems.push(
          `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`,
        );
        break;
      }
      if (file.size === 0) {
        problems.push(`${file.name || 'The file'} is empty.`);
        continue;
      }
      if (file.size > MAX_FILE_ATTACHMENT_BYTES) {
        problems.push(
          `${file.name || 'The file'} is larger than ${MAX_FILE_ATTACHMENT_BYTES / 1000 / 1000} MB.`,
        );
        continue;
      }
      this.upload(file);
    }
    this.notice.set(problems.length > 0 ? problems.join(' ') : null);
  }

  /** Removes a draft; an upload still running is stopped. */
  remove(key: number): void {
    this.uploads.get(key)?.unsubscribe();
    this.uploads.delete(key);
    const image = this.images().find((entry) => entry.key === key);
    if (image?.preview?.startsWith('blob:')) {
      URL.revokeObjectURL(image.preview);
    }
    this.images.update((images) => images.filter((entry) => entry.key !== key));
  }

  /** Uploads made before (e.g. of a message that was not sent). */
  restore(attachments: AttachmentDto[]): void {
    this.images.update((images) => [
      ...images,
      ...attachments.map((attachment): DraftAttachment => {
        const image = isImageAttachment(attachment);
        return {
          key: nextKey++,
          name: attachment.name ?? (image ? 'image' : 'file'),
          kind: image ? 'image' : 'file',
          size: attachment.size,
          preview: image ? attachmentUrl(attachment.id) : null,
          state: 'ready',
          attachment,
          error: null,
        };
      }),
    ]);
  }

  clear(): void {
    for (const upload of this.uploads.values()) {
      upload.unsubscribe();
    }
    this.uploads.clear();
    for (const image of this.images()) {
      if (image.preview?.startsWith('blob:')) {
        URL.revokeObjectURL(image.preview);
      }
    }
    this.images.set([]);
    this.notice.set(null);
  }

  private upload(file: File): void {
    const key = nextKey++;
    const image = isImageFile(file);
    this.images.update((images) => [
      ...images,
      {
        key,
        name: file.name || (image ? 'pasted image' : 'file'),
        kind: image ? 'image' : 'file',
        size: file.size,
        preview: image ? URL.createObjectURL(file) : null,
        state: 'uploading',
        attachment: null,
        error: null,
      },
    ]);
    const update = (patch: Partial<DraftAttachment>) =>
      this.images.update((images) =>
        images.map((entry) =>
          entry.key === key ? { ...entry, ...patch } : entry,
        ),
      );
    const upload = this.api.upload(file, file.name || null, image).subscribe({
      next: (attachment) => {
        // The server decides: an image whose content is none is a file.
        const preview = this.images().find(
          (entry) => entry.key === key,
        )?.preview;
        if (!isImageAttachment(attachment) && preview?.startsWith('blob:')) {
          URL.revokeObjectURL(preview);
        }
        update({
          state: 'ready',
          attachment,
          ...(isImageAttachment(attachment)
            ? image
              ? {}
              : // E.g. a PNG without a type from the browser.
                { kind: 'image', preview: attachmentUrl(attachment.id) }
            : { kind: 'file', preview: null }),
        });
      },
      error: (error: unknown) =>
        update({
          state: 'failed',
          error: errorMessage(error, 'The upload failed.'),
        }),
    });
    this.uploads.set(key, upload);
    upload.add(() => this.uploads.delete(key));
  }
}
