import { Component, input } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { AppIcon } from '../ui/icon';
import { formatSize, type AttachmentDrafts } from './attachment-drafts';

/**
 * The attachments of a message being written, each removable: images as
 * previews, other files as chips with name and size.
 */
@Component({
  selector: 'app-draft-images',
  imports: [MatButtonModule, AppIcon],
  template: `
    @if (drafts().images().length > 0) {
      <ul
        class="mt-0 mb-2 flex list-none flex-wrap gap-2 p-0"
        data-testid="draft-images"
      >
        @for (image of drafts().images(); track image.key) {
          @let pending = image.state !== 'ready';
          @if (image.kind === 'image' && image.preview) {
            <li
              class="relative size-16 overflow-hidden rounded-sm bg-surface-container"
              data-testid="draft-image"
            >
              <img
                class="size-full object-cover"
                [class.opacity-40]="pending"
                [src]="image.preview"
                [alt]="image.name"
              />
              @if (image.state === 'uploading') {
                <span
                  class="absolute inset-x-0 bottom-0 bg-surface text-center type-label-small"
                  >Uploading…</span
                >
              } @else if (image.state === 'failed') {
                <span
                  class="absolute inset-x-0 bottom-0 bg-surface text-center type-label-small text-error"
                  [title]="image.error ?? ''"
                  >Failed</span
                >
              }
              <button
                type="button"
                class="absolute top-0.5 right-0.5 size-6 cursor-pointer rounded-full border-0 bg-surface-container-highest text-[16px]/none text-on-surface"
                (click)="drafts().remove(image.key)"
                [attr.aria-label]="'Remove ' + image.name"
                data-testid="remove-image"
              >
                ×
              </button>
            </li>
          } @else {
            <li
              class="flex h-16 max-w-60 min-w-0 items-center gap-2 rounded-sm bg-surface-container py-1 pr-1 pl-2"
              data-testid="draft-file"
            >
              <app-icon
                class="shrink-0 text-on-surface-variant"
                [class.opacity-40]="pending"
                name="file"
              />
              <span class="flex min-w-0 flex-col">
                <span
                  class="truncate type-label-large"
                  [class.opacity-60]="pending"
                  [title]="image.name"
                  data-testid="draft-file-name"
                  >{{ image.name }}</span
                >
                @if (image.state === 'uploading') {
                  <span class="type-label-small text-on-surface-variant"
                    >Uploading…</span
                  >
                } @else if (image.state === 'failed') {
                  <span
                    class="truncate type-label-small text-error"
                    [title]="image.error ?? ''"
                    >Failed: {{ image.error }}</span
                  >
                } @else if (image.size !== null) {
                  <span class="type-label-small text-on-surface-variant">{{
                    size(image.size)
                  }}</span>
                }
              </span>
              <button
                type="button"
                class="size-6 shrink-0 cursor-pointer self-start rounded-full border-0 bg-surface-container-highest text-[16px]/none text-on-surface"
                (click)="drafts().remove(image.key)"
                [attr.aria-label]="'Remove ' + image.name"
                data-testid="remove-image"
              >
                ×
              </button>
            </li>
          }
        }
      </ul>
    }
    @if (drafts().notice(); as notice) {
      <p
        class="mt-0 mb-2 type-body-small text-error"
        data-testid="image-notice"
      >
        {{ notice }}
      </p>
    }
  `,
})
export class DraftImages {
  readonly drafts = input.required<AttachmentDrafts>();
  protected readonly size = formatSize;
}
