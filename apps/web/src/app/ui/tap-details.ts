import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  signal,
} from '@angular/core';

/**
 * Text that shows more on a tap (phones have no tooltips): the content is
 * a button without button looks; a tap opens a small card below it with
 * `lines`, another tap or Esc closes it. On desktops the lines are its
 * tooltip too.
 */
@Component({
  selector: 'app-tap-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<button
      type="button"
      class="tap-details"
      [attr.aria-expanded]="open()"
      [attr.title]="title()"
      (click)="open.set(!open())"
      (keydown.escape)="close($event)"
      data-tap-details
    >
      <ng-content />
    </button>
    @if (open()) {
      <span class="tap-details-card" role="note" data-tap-details-card>
        @for (line of lines(); track $index) {
          <span class="block">{{ line }}</span>
        }
      </span>
    }`,
})
export class TapDetails {
  readonly lines = input.required<readonly string[]>();
  protected readonly open = signal(false);
  protected readonly title = computed(() => this.lines().join('\n') || null);

  /** Esc closes the card (and only the card, not a panel around it). */
  protected close(event: Event): void {
    if (this.open()) {
      event.stopPropagation();
      this.open.set(false);
    }
  }
}
