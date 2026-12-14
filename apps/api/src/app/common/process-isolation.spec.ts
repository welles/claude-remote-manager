import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findExecutable,
  ProcessLauncher,
  SINGLE_USER,
} from './process-isolation';

describe('ProcessLauncher', () => {
  it('runs everything directly', () => {
    expect(SINGLE_USER.command('session', 'git', ['status'])).toEqual({
      command: 'git',
      args: ['status'],
    });
    expect(
      SINGLE_USER.environment(
        'session',
        { X: '1' },
        {
          base: { PATH: '/bin', CRM_SECRET_A: 's', OTHER: 'o' },
        },
      ),
    ).toEqual({ PATH: '/bin', OTHER: 'o', X: '1' });
  });

  it('keeps the environment of the user for sessions', () => {
    const launcher = new ProcessLauncher(
      { sessionPath: '/run/wrappers/bin:/home/u/.nix-profile/bin' },
      { GIT_CONFIG_GLOBAL: '/var/lib/crm/git/gitconfig' },
    );
    const base = {
      PATH: '/nix/store/x-git/bin',
      HOME: '/home/u',
      SSH_AUTH_SOCK: '/run/user/1000/ssh-agent',
      GH_CONFIG_DIR: '/home/u/.config/gh',
      CRM_SECRET_X: 'secret',
    };
    expect(launcher.environment('session', { X: '1' }, { base })).toEqual({
      PATH: '/run/wrappers/bin:/home/u/.nix-profile/bin',
      HOME: '/home/u',
      SSH_AUTH_SOCK: '/run/user/1000/ssh-agent',
      GH_CONFIG_DIR: '/home/u/.config/gh',
      X: '1',
    });
    // Only the API's own processes (git on mirrors) get its git configuration.
    expect(launcher.environment('api', {}, { base })).toEqual({
      PATH: '/nix/store/x-git/bin',
      HOME: '/home/u',
      SSH_AUTH_SOCK: '/run/user/1000/ssh-agent',
      GH_CONFIG_DIR: '/home/u/.config/gh',
      GIT_CONFIG_GLOBAL: '/var/lib/crm/git/gitconfig',
    });
  });

  it("keeps the API's own configuration from sessions", () => {
    const launcher = new ProcessLauncher({});
    const base = {
      HOME: '/home/u',
      NODE_ENV: 'production',
      PORT: '8080',
      DB_DIR: '/var/lib/crm/db',
      WORKSPACE_DIR: '/var/lib/crm/workspace',
      GITHUB: 'on',
      GH_EXECUTABLE: '/run/current-system/sw/bin/gh',
      CREDENTIALS_DIRECTORY: '/run/credentials/x',
      WEB_ROOT: '/nix/store/x-web',
      CLAUDE_CODE_OAUTH_TOKEN: 'token',
      // The user's own variables stay, also file pointers.
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      SOPS_AGE_KEY_FILE: '/home/u/.config/sops/age/keys.txt',
    };
    expect(
      launcher.environment(
        'session',
        {},
        {
          base,
          keep: ['CLAUDE_CODE_OAUTH_TOKEN'],
        },
      ),
    ).toEqual({
      HOME: '/home/u',
      CLAUDE_CODE_OAUTH_TOKEN: 'token',
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      SOPS_AGE_KEY_FILE: '/home/u/.config/sops/age/keys.txt',
    });
  });
});

describe('findExecutable', () => {
  it('finds executables only in absolute PATH directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-path-'));
    try {
      mkdirSync(join(dir, 'bin'));
      mkdirSync(join(dir, 'dir', 'tool'), { recursive: true });
      writeFileSync(join(dir, 'bin', 'tool'), '#!/bin/sh\n');
      chmodSync(join(dir, 'bin', 'tool'), 0o755);
      writeFileSync(join(dir, 'bin', 'plain'), '');
      expect(
        findExecutable(
          'tool',
          `relative:${join(dir, 'dir')}:${join(dir, 'bin')}`,
        ),
      ).toBe(join(dir, 'bin', 'tool'));
      expect(findExecutable('plain', join(dir, 'bin'))).toBeNull();
      expect(findExecutable('tool', '')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
