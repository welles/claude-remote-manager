import { Injectable, inject } from '@angular/core';
import { UnsavedWork } from '../pwa/unsaved-work';

/**
 * Unsent text of the session inputs, by session, for the app's lifetime:
 * the text is still there after visiting the session's Files or Changes
 * page or another session.
 */
@Injectable({ providedIn: 'root' })
export class SessionDrafts {
  private readonly drafts = new Map<string, string>();

  constructor() {
    inject(UnsavedWork).register(() =>
      [...this.drafts.values()].some((text) => text.trim() !== ''),
    );
  }

  get(sessionId: string): string {
    return this.drafts.get(sessionId) ?? '';
  }

  set(sessionId: string, text: string): void {
    if (text) {
      this.drafts.set(sessionId, text);
    } else {
      this.drafts.delete(sessionId);
    }
  }
}
