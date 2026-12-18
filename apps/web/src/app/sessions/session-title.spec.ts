import { sessionSubtitle } from './session-title';
import { sessionDto } from './testing/session-dto';

describe('sessionSubtitle', () => {
  it('names the repositories and the branch of the working directory', () => {
    const base = sessionDto();
    const first = base.directories[0];
    expect(sessionSubtitle(base)).toBe(
      'acme/app · claude/reply-with-pong-abc123',
    );
    // After switch_directory the second clone is the working directory.
    const switched = sessionDto({
      directories: [
        { ...first, role: 'additional' },
        {
          ...first,
          role: 'main',
          path: `${first.path}-2`,
          branch: 'claude/reply-with-pong-abc123-2',
        },
      ],
    });
    expect(sessionSubtitle(switched)).toBe(
      'acme/app ×2 · claude/reply-with-pong-abc123-2',
    );
  });
});

describe('sessionSubtitle with removed clones', () => {
  it('counts only the clones in use, and keeps the names once all are removed', () => {
    const first = sessionDto().directories[0];
    // A further clone discarded or cleaned up: removed, its addition ready.
    const discarded = {
      ...first,
      role: 'additional' as const,
      path: `${first.path}-2`,
      branch: 'claude/reply-with-pong-abc123-2',
      state: 'removed' as const,
      addition: {
        addedAt: '2026-01-01T10:00:00.000Z',
        by: 'claude' as const,
        state: 'ready' as const,
        error: null,
      },
    };
    expect(
      sessionSubtitle(sessionDto({ directories: [first, discarded] })),
    ).toBe('acme/app · claude/reply-with-pong-abc123');
    const cleanedUp = { ...first, state: 'removed' as const };
    expect(
      sessionSubtitle(sessionDto({ directories: [cleanedUp, discarded] })),
    ).toBe('acme/app ×2 · claude/reply-with-pong-abc123');
  });
});
