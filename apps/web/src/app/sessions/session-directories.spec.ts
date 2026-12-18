import { TestBed } from '@angular/core/testing';
import type { SessionDirectoryDto } from '@claude-remote-manager/shared-types';
import { words } from '../testing/text';
import {
  SessionDirectories,
  directoryNames,
  groupDirectories,
  relativePaths,
  sessionPath,
} from './session-directories';
import { sessionDto } from './testing/session-dto';

describe('paths of a session', () => {
  it('are relative to the working directory, also after a switch', () => {
    const first = sessionDto().directories[0];
    const second = {
      ...first,
      path: `${first.path}-2`,
      branch: 'claude/reply-with-pong-abc123-2',
    };
    const before = [first, { ...second, role: 'additional' as const }];
    expect(sessionPath(`${first.path}/src/a.ts`, before)).toBe('src/a.ts');
    expect(sessionPath(`${second.path}/src/a.ts`, before)).toBe(
      'acme/app/src/a.ts',
    );

    // switch_directory made the second clone the working directory.
    const after = [
      { ...first, role: 'additional' as const },
      { ...second, role: 'main' as const },
    ];
    expect(sessionPath(`${second.path}/src/a.ts`, after)).toBe('src/a.ts');
    expect(sessionPath(`${first.path}/src/a.ts`, after)).toBe(
      'acme/app/src/a.ts',
    );
    expect(relativePaths(`cat ${second.path}/src/a.ts`, after)).toBe(
      'cat src/a.ts',
    );
    expect(relativePaths(`ls ${first.path}`, after)).toBe('ls acme/app');
  });
});

describe('further clones of a repository', () => {
  const first = sessionDto().directories[0];
  const second = {
    ...first,
    role: 'additional' as const,
    path: `${first.path}-2`,
    branch: 'claude/reply-with-pong-abc123-2',
  };
  const lib = {
    ...first,
    role: 'additional' as const,
    path: '/workspace/sessions/reply-with-pong-abc123/acme/lib',
    repository: { id: 'r2', fullName: 'acme/lib', local: false, github: false },
  };

  it('are named once with their count', () => {
    expect(directoryNames([first, lib, second])).toEqual([
      'acme/app ×2',
      'acme/lib',
    ]);
    // Folders of the same name are different directories.
    const folder = (path: string) => ({
      ...first,
      kind: 'directory' as const,
      repository: null,
      path,
    });
    expect(directoryNames([folder('/a/app'), folder('/b/app')])).toEqual([
      'app',
      'app',
    ]);
  });

  it('are grouped under their repository', () => {
    expect(
      groupDirectories([first, lib, second]).map((group) => [
        group.name,
        group.directories.map((directory) => directory.path),
      ]),
    ).toEqual([
      ['acme/app', [first.path, second.path]],
      ['acme/lib', [lib.path]],
    ]);
  });
});

describe('SessionDirectories', () => {
  const first = sessionDto().directories[0];
  const render = async (directories: SessionDirectoryDto[]) => {
    const fixture = TestBed.createComponent(SessionDirectories);
    fixture.componentRef.setInput('directories', directories);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const all = (id: string) =>
      [...element.querySelectorAll(`[data-testid="${id}"]`)].map((node) =>
        words(node),
      );
    return { all };
  };

  it('lists the clones of a repository under its name, counting those in use', async () => {
    const { all } = await render([
      first,
      {
        ...first,
        role: 'additional',
        path: `${first.path}-2`,
        branch: 'claude/reply-with-pong-abc123-2',
      },
      {
        ...first,
        role: 'additional',
        path: `${first.path}-3`,
        branch: 'claude/reply-with-pong-abc123-3',
        state: 'removed',
        addition: {
          addedAt: '2026-01-01T10:00:00.000Z',
          by: 'claude',
          state: 'retired',
          error: null,
        },
      },
    ]);
    expect(all('directories')[0]).toMatch(/^acme\/app ×2 /);
    expect(all('directory-group')).toHaveLength(1);
    expect(all('directory-clone-count')).toEqual(['2 clones']);
    expect(all('directory-branch')).toEqual([
      'claude/reply-with-pong-abc123',
      'claude/reply-with-pong-abc123-2',
      'claude/reply-with-pong-abc123-3',
    ]);
    const rows = all('directory');
    // The branch heads the row and is not repeated with its base.
    expect(rows[0]).toContain('working directory from main at 0123456789ab');
    expect(rows[2]).toContain('removed after its pull request');
  });

  it('keeps a single clone as one row with its branch', async () => {
    const { all } = await render([first]);
    expect(all('directory-clone-count')).toEqual([]);
    expect(all('directory-branch')).toEqual([]);
    expect(all('directory')[0]).toContain(
      'claude/reply-with-pong-abc123 from main',
    );
  });
});
