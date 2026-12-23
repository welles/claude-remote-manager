/**
 * Files attached to user messages: uploaded first
 * (`POST /api/attachments` with the file as body), then sent with the
 * message (`attachmentIds`). Images (`kind: 'image'`) go to the engine as
 * image content of the message; any other file (`kind: 'file'`) is copied
 * into a directory the session can read, and the engine gets its path in a
 * note of the app. Served at `GET /api/attachments/:id`.
 */

/** Image types Claude accepts as image content. */
export const IMAGE_ATTACHMENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export type ImageAttachmentType = (typeof IMAGE_ATTACHMENT_TYPES)[number];

/**
 * Largest image sent as image content (bytes): the Claude API's limit per
 * image. A larger image is attached as a file.
 */
export const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/**
 * Largest attached file (bytes): 100 MB, decimal on purpose. Cloudflare
 * refuses request bodies above 100 MB (Free and Pro plans) before they
 * reach the app.
 */
export const MAX_FILE_ATTACHMENT_BYTES = 100 * 1000 * 1000;

/** Most attachments (images and files) per message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

/**
 * `Content-Type` of a file upload that is not an image: its own type goes
 * in `X-Media-Type` (the body type stays one that no cross-site form can
 * send).
 */
export const FILE_UPLOAD_CONTENT_TYPE = 'application/octet-stream';

export type AttachmentKind = 'image' | 'file';

export interface AttachmentDto {
  id: string;
  /** File name as uploaded, if any. */
  name: string | null;
  /** An image type for images; for files the type the browser gave. */
  mediaType: string;
  size: number;
  /** Absent from older servers: an image. */
  kind?: AttachmentKind;
}

/** Whether an attachment is an image (sent as image content). */
export const isImageAttachment = (attachment: AttachmentDto): boolean =>
  (attachment.kind ?? 'image') === 'image';
