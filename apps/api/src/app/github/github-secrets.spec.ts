import sodium from 'libsodium-wrappers';
import {
  GitHubSecrets,
  requireSecretName,
  secretTarget,
  type GitHubSecretRepository,
} from './github-secrets';
import {
  FakeGitHub,
  type FakeRepository,
  type RecordedRequest,
} from './testing/fake-github';

const json = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('GitHubSecrets', () => {
  let github: FakeGitHub;
  let secrets: GitHubSecrets;
  let repository: GitHubSecretRepository;
  let keys: { publicKey: Uint8Array; privateKey: Uint8Array };
  /** Secrets GitHub stores, by path: the encrypted value. */
  let stored: Map<string, { encrypted_value: string; key_id: string }>;
  let variables: Map<string, string>;

  beforeAll(async () => {
    await sodium.ready;
  });

  beforeEach(() => {
    github = new FakeGitHub();
    const installation = github.addInstallation('alice');
    const repo: FakeRepository = github.addRepository(installation, 'app');
    repository = {
      installationId: installation.id,
      repositoryId: repo.id,
      fullName: 'alice/app',
    };
    secrets = new GitHubSecrets(github.service, github.http);
    keys = sodium.crypto_box_keypair();
    stored = new Map();
    variables = new Map();
    github.intercept = (request: RecordedRequest) => {
      const path = request.path;
      if (/\/secrets\/public-key$/.test(path)) {
        return json(200, {
          key_id: 'key-1',
          key: sodium.to_base64(
            keys.publicKey,
            sodium.base64_variants.ORIGINAL,
          ),
        });
      }
      let match = /^(.*\/secrets)\/([^/]+)$/.exec(path);
      if (match && request.method === 'PUT') {
        const existed = stored.has(path);
        stored.set(path, request.body as never);
        return json(existed ? 204 : 201, null);
      }
      if (match && request.method === 'DELETE') {
        return stored.delete(path)
          ? json(204, null)
          : json(404, { message: 'Not Found' });
      }
      if (/\/secrets$/.test(path) && request.method === 'GET') {
        const names = [...stored.keys()]
          .filter((key) => key.startsWith(`${path}/`))
          .map((key) => ({
            name: key.slice(path.length + 1),
            updated_at: '2026-12-01T00:00:00Z',
          }));
        return json(200, { total_count: names.length, secrets: names });
      }
      match = /^(.*\/variables)\/([^/]+)$/.exec(path);
      if (match && request.method === 'PATCH') {
        if (!variables.has(path)) {
          return json(404, { message: 'Not Found' });
        }
        variables.set(path, (request.body as { value: string }).value);
        return json(204, null);
      }
      if (match && request.method === 'DELETE') {
        return variables.delete(path)
          ? json(204, null)
          : json(404, { message: 'Not Found' });
      }
      if (/\/variables$/.test(path) && request.method === 'POST') {
        const body = request.body as { name: string; value: string };
        variables.set(`${path}/${body.name}`, body.value);
        return json(201, null);
      }
      if (/\/variables$/.test(path) && request.method === 'GET') {
        const items = [...variables.entries()]
          .filter(([key]) => key.startsWith(`${path}/`))
          .map(([key, value]) => ({ name: key.slice(path.length + 1), value }));
        // GitHub lists variables 30 per page, whatever per_page says.
        const page = Number(request.query.get('page') ?? '1');
        return json(200, {
          total_count: items.length,
          variables: items.slice((page - 1) * 30, page * 30),
        });
      }
      if (/\/environments$/.test(path)) {
        return json(200, {
          total_count: 1,
          environments: [{ name: 'production' }],
        });
      }
      return undefined;
    };
  });

  const open = (encrypted: string) =>
    sodium.to_string(
      sodium.crypto_box_seal_open(
        sodium.from_base64(encrypted, sodium.base64_variants.ORIGINAL),
        keys.publicKey,
        keys.privateKey,
      ),
    );

  it('sets an Actions secret encrypted with the repository key', async () => {
    const target = secretTarget(undefined, undefined);
    expect(
      await secrets.setSecret(repository, target, 'API_TOKEN', 's3cret\n'),
    ).toBe('created');
    const sent = stored.get('/repos/alice/app/actions/secrets/API_TOKEN');
    expect(sent?.key_id).toBe('key-1');
    expect(open(sent?.encrypted_value ?? '')).toBe('s3cret\n');
    // The value never travels in plain text.
    expect(JSON.stringify(github.requests)).not.toContain('s3cret');
    expect(
      await secrets.setSecret(repository, target, 'API_TOKEN', 'other'),
    ).toBe('updated');
    // Only the permission the call needs, for the one repository.
    const minted = github.tokens.at(-1);
    expect(minted?.permissions).toEqual({ secrets: 'write' });
    expect(minted?.repositoryIds).toEqual([repository.repositoryId]);
  });

  it('uses the environment and Dependabot endpoints and permissions', async () => {
    await secrets.setSecret(
      repository,
      secretTarget('environment', 'prod uction'),
      'KEY',
      'v',
    );
    expect(
      stored.has('/repos/alice/app/environments/prod%20uction/secrets/KEY'),
    ).toBe(true);
    expect(github.tokens.at(-1)?.permissions).toEqual({
      environments: 'write',
      secrets: 'read',
    });
    await secrets.setSecret(
      repository,
      secretTarget('dependabot', undefined),
      'NPM_TOKEN',
      'v',
    );
    expect(stored.has('/repos/alice/app/dependabot/secrets/NPM_TOKEN')).toBe(
      true,
    );
    expect(github.tokens.at(-1)?.permissions).toEqual({
      dependabot_secrets: 'write',
    });
  });

  it('deletes secrets and says when one does not exist', async () => {
    const target = secretTarget('actions', undefined);
    await secrets.setSecret(repository, target, 'OLD', 'v');
    await secrets.deleteSecret(repository, target, 'OLD');
    expect(stored.size).toBe(0);
    await expect(
      secrets.deleteSecret(repository, target, 'OLD'),
    ).rejects.toThrow('Not Found');
  });

  it('creates a variable, then updates it', async () => {
    const target = secretTarget(undefined, undefined);
    expect(await secrets.setVariable(repository, target, 'MODE', 'a')).toBe(
      'created',
    );
    expect(await secrets.setVariable(repository, target, 'MODE', 'b')).toBe(
      'updated',
    );
    expect(variables.get('/repos/alice/app/actions/variables/MODE')).toBe('b');
    expect(github.tokens.at(-1)?.permissions).toEqual({
      actions_variables: 'write',
    });
    await secrets.deleteVariable(repository, target, 'MODE');
    expect(variables.size).toBe(0);
  });

  it('reads every page, also when GitHub pages by 30', async () => {
    for (let index = 0; index < 75; index++) {
      variables.set(`/repos/alice/app/actions/variables/V${index}`, 'x');
    }
    const listing = await secrets.list(
      repository,
      secretTarget(undefined, undefined),
    );
    expect(listing.variables).toMatchObject({ ok: true });
    expect(listing.variables?.ok ? listing.variables.items.length : 0).toBe(75);
    expect(
      github
        .requestsTo('GET', /\/actions\/variables$/)
        .map((request) => request.query.get('page')),
    ).toEqual(['1', '2', '3']);
  });

  it('lists names, variables and environments', async () => {
    const target = secretTarget(undefined, undefined);
    await secrets.setSecret(repository, target, 'A', 'hidden');
    await secrets.setVariable(repository, target, 'B', 'shown');
    const listing = await secrets.list(repository, target);
    expect(listing.secrets).toEqual({
      ok: true,
      items: [{ name: 'A', updatedAt: '2026-12-01T00:00:00Z' }],
    });
    expect(listing.variables).toEqual({
      ok: true,
      items: [{ name: 'B', value: 'shown', updatedAt: null }],
    });
    expect(listing.environments).toEqual({ ok: true, items: ['production'] });
    const dependabot = await secrets.list(
      repository,
      secretTarget('dependabot', undefined),
    );
    expect(dependabot.variables).toBeNull();
    expect(dependabot.environments).toBeNull();
  });

  it('names the missing permission when GitHub refuses the token', async () => {
    const serve = github.intercept;
    github.intercept = (request) =>
      /access_tokens$/.test(request.path)
        ? json(422, {
            message:
              'The permissions requested are not granted to this installation.',
          })
        : serve?.(request);
    await expect(
      secrets.setSecret(
        repository,
        secretTarget(undefined, undefined),
        'A',
        'v',
      ),
    ).rejects.toThrow('"Secrets: Read and write"');
    // A listing reports each part that could not be read.
    const listing = await secrets.list(
      repository,
      secretTarget(undefined, undefined),
    );
    expect(listing.secrets.ok).toBe(false);
  });

  it("checks names, values and targets as GitHub's rules say", async () => {
    expect(() => requireSecretName('1ABC', 'secret')).toThrow('digit');
    expect(() => requireSecretName('GITHUB_TOKEN', 'secret')).toThrow(
      'GITHUB_',
    );
    expect(() => requireSecretName('A-B', 'secret')).toThrow('letters');
    expect(requireSecretName(' OK_1 ', 'secret')).toBe('OK_1');
    expect(() => secretTarget('environment', undefined)).toThrow(
      'Name the environment',
    );
    expect(() => secretTarget('dependabot', 'prod')).toThrow(
      'only be named for store "environment"',
    );
    expect(secretTarget(undefined, 'prod')).toEqual({
      store: 'environment',
      environment: 'prod',
    });
    await expect(
      secrets.setSecret(
        repository,
        secretTarget(undefined, undefined),
        'A',
        'x'.repeat(48 * 1024 + 1),
      ),
    ).rejects.toThrow('48 KB');
    await expect(
      secrets.setVariable(
        repository,
        secretTarget('dependabot', undefined),
        'A',
        'v',
      ),
    ).rejects.toThrow('Dependabot has no variables');
  });
});
