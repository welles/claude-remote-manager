import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
} from '@angular/core';
import { TapDetails } from './tap-details';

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
 * value itself, so it never wraps away from it). `hint` is more about the
 * value (e.g. the model ID). Hint and default show on a tap (and as the
 * tooltip); screen readers hear the default with the value.
 */
@Component({
  selector: 'app-setting-value',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TapDetails],
  template: `
    @if (lines().length > 0) {
      <app-tap-details [lines]="lines()"
        ><span [class.override-mark]="overridden()" data-setting-value>{{
          value()
        }}</span>
        @if (overridden()) {
          <span class="sr-only">({{ override(fallback() ?? '') }})</span>
        }
      </app-tap-details>
    } @else {
      <span data-setting-value>{{ value() }}</span>
    }
  `,
})
export class SettingValue {
  readonly value = input.required<string>();
  /** The app's default, when the value is not it. */
  readonly fallback = input<string | null>(null);
  readonly hint = input<string | null>(null);

  protected readonly override = overrideText;
  protected readonly overridden = computed(() => this.fallback() !== null);
  /** What a tap shows: the hint, then the default. */
  protected readonly lines = computed(() => {
    const fallback = this.fallback();
    return [
      this.hint(),
      fallback !== null ? overrideText(fallback) : null,
    ].filter((line): line is string => !!line);
  });
}
