/** X keysyms of the keys the desktop page's key buttons send. */
export const KEYSYMS = {
  Return: 0xff0d,
  BackSpace: 0xff08,
  Tab: 0xff09,
  Escape: 0xff1b,
  Delete: 0xffff,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
} as const;

export type KeyName = keyof typeof KEYSYMS;

/**
 * The keysym of a character: Latin-1 characters are their own keysym,
 * every other Unicode character is `0x01000000` plus its code point
 * (X11's Unicode keysyms); a line break is Return, a tab Tab.
 */
export function keysymOf(character: string): number {
  if (character === '\n' || character === '\r') {
    return KEYSYMS.Return;
  }
  if (character === '\t') {
    return KEYSYMS.Tab;
  }
  const codePoint = character.codePointAt(0) ?? 0;
  return codePoint >= 0x20 && codePoint <= 0xff
    ? codePoint
    : 0x01000000 + codePoint;
}
