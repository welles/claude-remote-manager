import { Component, computed, input } from '@angular/core';
import {
  isImageAttachment,
  type AttachmentDto,
} from '@claude-remote-manager/shared-types';
import { AppIcon } from '../ui/icon';
import { formatSize } from './attachment-drafts';
import { attachmentUrl } from './attachments-api';

/**
 * The attachments of a sent message: images as thumbnails that open the
 * image, other files as chips that download the file.
 */
@Component({
  selector: 'app-message-images',
  imports: [AppIcon],
  host: { class: 'flex flex-wrap gap-1.5' },
  template: `
    @for (attachment of images(); track attachment.id) {
      <a
        [href]="url(attachment.id)"
        target="_blank"
        rel="noopener"
        data-testid="message-image"
        ><img
          class="block max-h-[120px] max-w-[160px] rounded-sm bg-surface-container object-contain"
          [src]="url(attachment.id)"
          [alt]="attachment.name ?? 'Attached image'"
          loading="lazy"
      /></a>
    }
    @for (attachment of files(); track attachment.id) {
      <a
        class="flex max-w-60 min-w-0 items-center gap-2 rounded-sm bg-surface-container px-2 py-1.5 text-on-surface no-underline hover:bg-surface-container-highest"
        [href]="url(attachment.id)"
        [attr.download]="attachment.name ?? 'file'"
        [title]="'Download ' + (attachment.name ?? 'file')"
        data-testid="message-file"
      >
        <app-icon class="shrink-0 text-on-surface-variant" name="file" />
        <span class="flex min-w-0 flex-col">
          <span class="truncate type-label-large">{{
            attachment.name ?? 'File'
          }}</span>
          <span class="type-label-small text-on-surface-variant">{{
            size(attachment.size)
          }}</span>
        </span>
      </a>
    }
  `,
})
export class MessageImages {
  readonly attachments = input.required<AttachmentDto[]>();
  protected readonly images = computed(() =>
    this.attachments().filter(isImageAttachment),
  );
  protected readonly files = computed(() =>
    this.attachments().filter((attachment) => !isImageAttachment(attachment)),
  );
  protected readonly url = attachmentUrl;
  protected readonly size = formatSize;
}
