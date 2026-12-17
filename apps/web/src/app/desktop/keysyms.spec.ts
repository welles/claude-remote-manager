import { describe, expect, it } from 'vitest';
import { KEYSYMS, keysymOf } from './keysyms';

describe('keysymOf', () => {
  it('maps Latin-1 to itself and the rest to Unicode keysyms', () => {
    expect(keysymOf('a')).toBe(0x61);
    expect(keysymOf('ä')).toBe(0xe4);
    expect(keysymOf('€')).toBe(0x010020ac);
    expect(keysymOf('😀')).toBe(0x0101f600);
  });

  it('types line breaks and tabs as keys', () => {
    expect(keysymOf('\n')).toBe(KEYSYMS.Return);
    expect(keysymOf('\t')).toBe(KEYSYMS.Tab);
  });
});
