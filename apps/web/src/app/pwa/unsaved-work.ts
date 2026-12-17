import { DestroyRef, Injectable } from '@angular/core';

/**
 * Whether the page holds something the user would lose on a full page
 * load: unsent text or attachments (also of other sessions, kept for the
 * app's lifetime), or a new-session form filled in or prefilled from a
 * share. Parts of the app register a check; the app only loads a page by
 * itself (a new version) while none of them reports anything.
 */
@Injectable({ providedIn: 'root' })
export class UnsavedWork {
  private readonly checks = new Set<() => boolean>();

  /** Adds a check; removed with `destroyRef` (if given). */
  register(check: () => boolean, destroyRef?: DestroyRef): void {
    this.checks.add(check);
    destroyRef?.onDestroy(() => this.checks.delete(check));
  }

  /** Whether any part of the page holds unsaved work. */
  any(): boolean {
    for (const check of this.checks) {
      if (check()) {
        return true;
      }
    }
    return false;
  }
}
