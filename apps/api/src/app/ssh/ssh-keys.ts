import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SshKeyDto } from '@claude-remote-manager/shared-types';
import { childEnvironment } from '../common/child-environment';

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 1024 * 1024;

/** The title the key gets on GitHub. */
export const GITHUB_KEY_TITLE = 'Claude Remote Manager';

/** A key already exists; it is never replaced. */
export class SshKeyExistsError extends Error {}

/** There is no key to add to GitHub. */
export class SshKeyMissingError extends Error {}

/** GitHub cannot take the key now: off, not logged in, a missing scope. */
export class SshKeyGitHubUnavailableError extends Error {}

/** `gh` failed talking to GitHub. */
export class SshKeyGitHubError extends Error {}

/** `ssh-keygen` failed. */
export class SshKeyCommandError extends Error {}

/** The message `gh` gives when it is not logged in. */
const NOT_LOGGED_IN = /gh auth login|GH_TOKEN|HTTP 401|Bad credentials/;
/** gh's hint when the token lacks a scope for an API call. */
const MISSING_KEY_SCOPE = /needs the "(admin|read|write):public_key" scope/;

interface Output {
  stdout: string;
  stderr: string;
}

function run(
  executable: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        env: childEnvironment(extraEnv),
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              stderr.trim().split('\n').slice(-2).join(' ') || error.message,
            ),
          );
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    // Nothing reads a prompt (ssh-keygen's "Overwrite?" would wait).
    child.stdin?.on('error', () => undefined);
    child.stdin?.end();
  });
}

/** A failed `gh` call: a precondition the owner can fix, or GitHub's error. */
function classified(message: string): Error {
  if (NOT_LOGGED_IN.test(message)) {
    return new SshKeyGitHubUnavailableError('GitHub is not logged in');
  }
  if (MISSING_KEY_SCOPE.test(message)) {
    return new SshKeyGitHubUnavailableError(
      'the GitHub login lacks the scope admin:public_key; log in to GitHub again',
    );
  }
  return new SshKeyGitHubError(message);
}

/** `ssh-ed25519 AAAA…`: type and key, without the comment. */
export function keyMaterial(publicKey: string): string {
  return publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
}

/**
 * Lines of `known_hosts` for github.com from GitHub's published host keys
 * (`ssh_keys` of `GET /meta`), those not in `existing` yet.
 */
export function missingKnownHosts(
  githubKeys: readonly string[],
  existing: string,
): string[] {
  const known = new Set(
    existing
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(
        (fields) =>
          fields.length >= 3 && fields[0].split(',').includes('github.com'),
      )
      .map((fields) => `${fields[1]} ${fields[2]}`),
  );
  return githubKeys
    .map((key) => keyMaterial(key))
    .filter((key) => key && !known.has(key))
    .map((key) => `github.com ${key}`);
}

/**
 * The SSH key of the user the API runs as (`~/.ssh/id_ed25519`, the key
 * `ssh` and git use by default, also in sessions): shows it, creates it
 * once (never replaces one) and adds it to the owner's GitHub account
 * through their `gh` login, with GitHub's host keys in `known_hosts`, so
 * that git over SSH works without a prompt.
 */
export class SshKeys {
  constructor(
    private readonly home: string,
    /** `gh`; `null` when GitHub is off. */
    private readonly gh: string | null,
    private readonly sshKeygen = 'ssh-keygen',
  ) {}

  private get directory(): string {
    return join(this.home, '.ssh');
  }

  private get privateKey(): string {
    return join(this.directory, 'id_ed25519');
  }

  private get publicKeyPath(): string {
    return `${this.privateKey}.pub`;
  }

  async status(): Promise<SshKeyDto> {
    const publicKey = await this.readPublicKey();
    const hasPrivateKey = await this.isFile(this.privateKey);
    const exists = publicKey !== null || hasPrivateKey;
    let fingerprint: string | null = null;
    let onGitHub: boolean | null = null;
    let gitHubProblem: string | null = null;
    if (publicKey && !hasPrivateKey) {
      fingerprint = await this.fingerprint().catch(() => null);
      gitHubProblem = `${this.privateKey} is missing; this server cannot use the key`;
    } else if (publicKey) {
      fingerprint = await this.fingerprint().catch(() => null);
      if (!this.gh) {
        gitHubProblem = 'GitHub is off';
      } else {
        try {
          onGitHub = (await this.gitHubKeys()).includes(keyMaterial(publicKey));
        } catch (error) {
          gitHubProblem = (error as Error).message;
        }
      }
    } else if (exists) {
      gitHubProblem = `${this.publicKeyPath} is missing (ssh-keygen -y -f ${this.privateKey} restores it)`;
    }
    return {
      path: this.privateKey,
      exists,
      publicKey,
      fingerprint,
      onGitHub,
      gitHubTrusted: await this.knowsGitHub(),
      gitHubProblem,
    };
  }

  private creating: Promise<SshKeyDto> | null = null;

  /**
   * Creates the key (ed25519, no passphrase); never replaces one. One at a
   * time: a second request while one runs finds the new key and is refused.
   */
  async create(comment: string): Promise<SshKeyDto> {
    while (this.creating) {
      await this.creating.catch(() => undefined);
    }
    const creating = this.createNow(comment);
    this.creating = creating;
    try {
      return await creating;
    } finally {
      this.creating = null;
    }
  }

  private async createNow(comment: string): Promise<SshKeyDto> {
    if (
      (await this.isFile(this.privateKey)) ||
      (await this.isFile(this.publicKeyPath))
    ) {
      throw new SshKeyExistsError(`${this.privateKey} exists already`);
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await run(this.sshKeygen, [
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      comment,
      '-f',
      this.privateKey,
    ]).catch((error: Error) => {
      throw new SshKeyCommandError(`ssh-keygen failed: ${error.message}`);
    });
    return this.status();
  }

  /**
   * Adds the public key to the owner's GitHub account (an authentication
   * key; nothing happens when it is there already) and GitHub's host keys
   * to `~/.ssh/known_hosts`.
   */
  async addToGitHub(): Promise<SshKeyDto> {
    const gh = this.gh;
    if (!gh) {
      throw new SshKeyGitHubUnavailableError('GitHub is off');
    }
    const publicKey = await this.readPublicKey();
    if (!publicKey) {
      throw new SshKeyMissingError(
        (await this.isFile(this.privateKey))
          ? `${this.publicKeyPath} is missing (ssh-keygen -y -f ${this.privateKey} restores it)`
          : 'There is no SSH key yet',
      );
    }
    if (!(await this.isFile(this.privateKey))) {
      throw new SshKeyMissingError(
        `${this.privateKey} is missing; this server cannot use the key`,
      );
    }
    const keys = await this.gitHubKeys();
    // First: a key added by hand or an earlier partial run needs it too.
    await this.trustGitHub(gh);
    if (!keys.includes(keyMaterial(publicKey))) {
      await run(
        gh,
        [
          'ssh-key',
          'add',
          this.publicKeyPath,
          '--title',
          GITHUB_KEY_TITLE,
          '--type',
          'authentication',
        ],
        { GH_PROMPT_DISABLED: '1' },
      ).catch((error: Error) => {
        throw classified(error.message);
      });
    }
    return this.status();
  }

  /** `known_hosts` has an entry for github.com (also a hashed one). */
  private async knowsGitHub(): Promise<boolean> {
    const knownHosts = join(this.directory, 'known_hosts');
    if (!(await this.isFile(knownHosts))) {
      return false;
    }
    return run(this.sshKeygen, ['-F', 'github.com', '-f', knownHosts]).then(
      ({ stdout }) => stdout.trim().length > 0,
      () => false,
    );
  }

  /** Appends GitHub's published host keys to `known_hosts`. */
  private async trustGitHub(gh: string): Promise<void> {
    const { stdout } = await run(gh, ['api', 'meta', '--jq', '.ssh_keys[]'], {
      GH_PROMPT_DISABLED: '1',
    }).catch((error: Error) => {
      throw new SshKeyGitHubError(
        `GitHub's host keys could not be read: ${error.message}`,
      );
    });
    const knownHosts = join(this.directory, 'known_hosts');
    const existing = await readFile(knownHosts, 'utf8').catch(() => '');
    const lines = missingKnownHosts(
      stdout.split('\n').filter((line) => line.trim()),
      existing,
    );
    if (lines.length > 0) {
      const separator = existing && !existing.endsWith('\n') ? '\n' : '';
      await appendFile(knownHosts, `${separator}${lines.join('\n')}\n`, {
        mode: 0o644,
      });
    }
  }

  /** Key material of the owner's authentication keys on GitHub. */
  private async gitHubKeys(): Promise<string[]> {
    const gh = this.gh;
    if (!gh) {
      return [];
    }
    let output: Output;
    try {
      output = await run(
        gh,
        ['api', 'user/keys', '--paginate', '--jq', '.[].key'],
        { GH_PROMPT_DISABLED: '1' },
      );
    } catch (error) {
      throw classified((error as Error).message);
    }
    return output.stdout
      .split('\n')
      .map((line) => keyMaterial(line))
      .filter(Boolean);
  }

  private async fingerprint(): Promise<string | null> {
    const { stdout } = await run(this.sshKeygen, [
      '-l',
      '-E',
      'sha256',
      '-f',
      this.publicKeyPath,
    ]);
    return /SHA256:\S+/.exec(stdout)?.[0] ?? null;
  }

  private async readPublicKey(): Promise<string | null> {
    try {
      const text = (await readFile(this.publicKeyPath, 'utf8')).trim();
      return text || null;
    } catch {
      return null;
    }
  }

  private async isFile(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  }
}
