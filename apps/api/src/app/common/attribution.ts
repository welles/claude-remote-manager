/**
 * Lines naming an AI tool as (co-)author that Claude Code and Codex add to
 * commits and pull requests by default: a `Co-authored-by` trailer of
 * Claude or Codex, and a "Generated with Claude Code / Codex" line. The
 * sessions work as the user, who answers for the code (the owner's
 * decision), so the app removes them where text passes through it.
 */
const ATTRIBUTION_LINE =
  /^[ \t]*(?:co-authored-by:[ \t]*(?:claude|codex)\b[^\n]*|(?:🤖[ \t]*)?generated with \[?(?:claude code|codex)\]?(?:\([^)\n]*\))?[ \t.]*)$/gim;

/** `text` without attribution lines (and the blank lines they leave). */
export function withoutAttribution(text: string): string {
  if (!ATTRIBUTION_LINE.test(text)) {
    return text;
  }
  ATTRIBUTION_LINE.lastIndex = 0;
  return text
    .replace(ATTRIBUTION_LINE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}
