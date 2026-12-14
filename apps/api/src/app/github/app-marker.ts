/**
 * The app works on GitHub as the owner (their `gh` login), so its own
 * comments carry the owner's login like the owner's. Everything the app
 * posts itself (replies on review threads, comments) ends with this
 * invisible HTML comment, so the PR automation can tell them apart from
 * the owner's (see also the turn window in the PR automation).
 */
export const APP_MARKER = '<!-- claude-remote-manager -->';

/** `body` with the marker appended (once). */
export function withAppMarker(body: string): string {
  return hasAppMarker(body) ? body : `${body.trimEnd()}\n\n${APP_MARKER}`;
}

/** Whether a comment's body carries the marker. */
export function hasAppMarker(body: string | null | undefined): boolean {
  return typeof body === 'string' && body.includes(APP_MARKER);
}
