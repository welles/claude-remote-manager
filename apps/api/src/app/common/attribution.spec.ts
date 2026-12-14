import { withoutAttribution } from './attribution';

describe('withoutAttribution', () => {
  it('removes Claude and Codex attribution lines', () => {
    expect(
      withoutAttribution(
        [
          'Fixes the parser.',
          '',
          '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
          '',
          'Generated with [Codex](https://openai.com/codex/).',
          'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>',
          'Co-authored-by: Codex <noreply@openai.com>',
        ].join('\n'),
      ),
    ).toBe('Fixes the parser.');
  });

  it('keeps everything else', () => {
    const text =
      'Uses Claude Code generated fixtures.\n\nCo-authored-by: Dana <dana@example.com>';
    expect(withoutAttribution(text)).toBe(text);
    expect(withoutAttribution('')).toBe('');
  });
});
