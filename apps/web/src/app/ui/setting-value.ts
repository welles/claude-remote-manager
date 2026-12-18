import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
} from '@angular/core';

/**
 * "Chosen for this session; default: …": a value's dot, in words (without
 * the default while its name is not known, `''`).
 */
export function overrideText(fallback: string): string {
  return fallback
    ? `Chosen for this session; default: ${fallback}`
    : 'Chosen for this session';
}

/**
 * A setting's value in the read-only rows of the session details. With
 * `fallback` (the app's default, when the session chose another value; `''`
 * when its name is not known) a small dot follows the value (drawn by the
 * value itself, so it never wraps away from it); its title and a text for
 * screen readers name the default. `hint` adds to the title (e.g. the
 * model ID).
 */
@Component({
  selector: 'app-setting-value',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<span
      [class.override-mark]="overridden()"
      [attr.title]="title()"
      data-setting-value
      >{{ value() }}</span
    >
    @if (overridden()) {
      <span class="sr-only">({{ override(fallback() ?? '') }})</span>
    }`,
})
export class SettingValue {
  readonly value = input.required<string>();
  /** The app's default, when the value is not it. */
  readonly fallback = input<string | null>(null);
  readonly hint = input<string | null>(null);

  protected readonly override = overrideText;
  protected readonly overridden = computed(() => this.fallback() !== null);
  protected readonly title = computed(() => {
    const fallback = this.fallback();
    const parts = [
      this.hint(),
      fallback !== null ? overrideText(fallback) : null,
    ];
    return parts.filter(Boolean).join('\n') || null;
  });
}
