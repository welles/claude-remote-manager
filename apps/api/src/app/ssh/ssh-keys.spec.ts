import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GITHUB_KEY_TITLE,
  SshKeyExistsError,
  SshKeyGitHubUnavailableError,
  SshKeyMissingError,
  SshKeys,
  keyMaterial,
  missingKnownHosts,
} from './ssh-keys';

const HOST_KEYS = [
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
  'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=',
];

describe('SshKeys', () => {
  let dir: string;
  let home: string;
  let gh: string;
  /** Key material the fake GitHub knows, one per line. */
  let githubKeys: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crm-ssh-keys-'));
    home = join(dir, 'home');
    mkdirSync(home);
    gh = join(dir, 'gh');
    githubKeys = join(dir, 'github-keys');
    writeFileSync(githubKeys, '');
    // Stands in for gh: the owner's keys, adding one, GitHub's host keys.
    writeFileSync(
      gh,
      `#!/bin/sh
echo "$@" >> "${dir}/calls"
if [ -e "${dir}/no-login" ]; then
  echo "To get started with GitHub CLI, please run:  gh auth login" >&2
  exit 4
fi
if [ -e "${dir}/no-scope" ]; then
  echo "gh: Not Found (HTTP 404)" >&2
  echo "This API operation needs the \\"admin:public_key\\" scope. To request it, run:  gh auth refresh -h github.com -s admin:public_key" >&2
  exit 1
fi
case "$1 $2" in
  "api user/keys") cat "${githubKeys}" ;;
  "ssh-key add") cut -d' ' -f1,2 "$3" >> "${githubKeys}" ;;
  "api meta") printf '%s\\n' '${HOST_KEYS[0]}' '${HOST_KEYS[1]}' ;;
esac
`,
    );
    chmodSync(gh, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const calls = () =>
    readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');

  it('has no key at first', async () => {
    expect(await new SshKeys(home, gh).status()).toEqual({
      path: join(home, '.ssh', 'id_ed25519'),
      exists: false,
      publicKey: null,
      fingerprint: null,
      onGitHub: null,
      gitHubTrusted: false,
      gitHubProblem: null,
    });
  });

  it('creates a key once, without a passphrase', async () => {
    const keys = new SshKeys(home, gh);
    const created = await keys.create('crm-test');
    expect(created.exists).toBe(true);
    expect(created.publicKey).toMatch(/^ssh-ed25519 \S+ crm-test$/);
    expect(created.fingerprint).toMatch(/^SHA256:/);
    expect(created.onGitHub).toBe(false);
    expect(statSync(join(home, '.ssh')).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, '.ssh', 'id_ed25519')).mode & 0o777).toBe(0o600);
    await expect(keys.create('again')).rejects.toBeInstanceOf(
      SshKeyExistsError,
    );
    expect((await keys.status()).publicKey).toBe(created.publicKey);
  });

  it("adds the key to GitHub once and trusts GitHub's host keys", async () => {
    const keys = new SshKeys(home, gh);
    const { publicKey } = await keys.create('crm-test');
    const added = await keys.addToGitHub();
    expect(added.onGitHub).toBe(true);
    expect(added.gitHubTrusted).toBe(true);
    expect(readFileSync(githubKeys, 'utf8').trim()).toBe(
      keyMaterial(publicKey as string),
    );
    const knownHosts = join(home, '.ssh', 'known_hosts');
    expect(readFileSync(knownHosts, 'utf8')).toBe(
      HOST_KEYS.map((key) => `github.com ${key}`).join('\n') + '\n',
    );
    // Again: nothing added twice.
    await keys.addToGitHub();
    expect(readFileSync(githubKeys, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(knownHosts, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(calls()).toContain(
      `ssh-key add ${join(home, '.ssh', 'id_ed25519.pub')} --title ${GITHUB_KEY_TITLE} --type authentication`,
    );
  });

  it('says when the GitHub login lacks the scope', async () => {
    const keys = new SshKeys(home, gh);
    await keys.create('crm-test');
    writeFileSync(join(dir, 'no-scope'), '');
    const status = await keys.status();
    expect(status.onGitHub).toBeNull();
    expect(status.gitHubProblem).toBe(
      'the GitHub login lacks the scope admin:public_key; log in to GitHub again',
    );
    await expect(keys.addToGitHub()).rejects.toBeInstanceOf(
      SshKeyGitHubUnavailableError,
    );
  });

  it('says when gh is not logged in', async () => {
    const keys = new SshKeys(home, gh);
    await keys.create('crm-test');
    writeFileSync(join(dir, 'no-login'), '');
    expect((await keys.status()).gitHubProblem).toBe('GitHub is not logged in');
  });

  it("trusts GitHub's host keys for a key added by hand", async () => {
    const keys = new SshKeys(home, gh);
    const { publicKey } = await keys.create('crm-test');
    writeFileSync(githubKeys, `${keyMaterial(publicKey as string)}\n`);
    expect(await keys.status()).toMatchObject({
      onGitHub: true,
      gitHubTrusted: false,
    });
    const added = await keys.addToGitHub();
    expect(added).toMatchObject({ onGitHub: true, gitHubTrusted: true });
    expect(calls().some((call) => call.startsWith('ssh-key add'))).toBe(false);
  });

  it('refuses a public key without its private key', async () => {
    const keys = new SshKeys(home, gh);
    await keys.create('crm-test');
    renameSync(join(home, '.ssh', 'id_ed25519'), join(dir, 'moved'));
    expect((await keys.status()).gitHubProblem).toMatch(
      /id_ed25519 is missing; this server cannot use the key/,
    );
    await expect(keys.addToGitHub()).rejects.toBeInstanceOf(SshKeyMissingError);
  });

  it('creates one key for concurrent requests', async () => {
    const keys = new SshKeys(home, gh);
    const results = await Promise.allSettled([
      keys.create('crm-test'),
      keys.create('crm-test'),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(rejected?.reason).toBeInstanceOf(SshKeyExistsError);
  });

  it('passes other GitHub errors on', async () => {
    const keys = new SshKeys(home, gh);
    await keys.create('crm-test');
    writeFileSync(
      gh,
      '#!/bin/sh\necho "gh: Resource protected by organization SAML enforcement (HTTP 403)" >&2\nexit 1\n',
    );
    expect((await keys.status()).gitHubProblem).toBe(
      'gh: Resource protected by organization SAML enforcement (HTTP 403)',
    );
  });

  it('works without GitHub', async () => {
    const keys = new SshKeys(home, null);
    const created = await keys.create('crm-test');
    expect(created.onGitHub).toBeNull();
    expect(created.gitHubProblem).toBe('GitHub is off');
    await expect(keys.addToGitHub()).rejects.toBeInstanceOf(
      SshKeyGitHubUnavailableError,
    );
  });

  it('refuses to add a key that does not exist', async () => {
    await expect(new SshKeys(home, gh).addToGitHub()).rejects.toThrow(
      new SshKeyMissingError('There is no SSH key yet'),
    );
  });

  it('never replaces a private key without its public key', async () => {
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_ed25519'), 'secret');
    const keys = new SshKeys(home, gh);
    const status = await keys.status();
    expect(status.exists).toBe(true);
    expect(status.publicKey).toBeNull();
    await expect(keys.create('crm-test')).rejects.toBeInstanceOf(
      SshKeyExistsError,
    );
    expect(readFileSync(join(home, '.ssh', 'id_ed25519'), 'utf8')).toBe(
      'secret',
    );
  });
});

describe('missingKnownHosts', () => {
  it('skips keys known for github.com already', () => {
    expect(
      missingKnownHosts(
        HOST_KEYS,
        `example.com ${HOST_KEYS[1]}\ngithub.com,140.82.121.4 ${HOST_KEYS[0]}\n`,
      ),
    ).toEqual([`github.com ${HOST_KEYS[1]}`]);
  });
});
