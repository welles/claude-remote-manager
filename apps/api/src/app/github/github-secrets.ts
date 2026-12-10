import { BadRequestException, Injectable } from '@nestjs/common';
import sodium from 'libsodium-wrappers';
import { GitHubApiError } from './github-errors';
import { GitHubHttp } from './github-http';
import type { GitHubPermissionSet } from './installation-tokens';
import { GitHubService } from './github.service';

/**
 * Where a secret or variable lives: the repository's Actions secrets and
 * variables, those of one of its deployment environments, or its
 * Dependabot secrets (Dependabot has no variables).
 */
export type GitHubSecretStore = 'actions' | 'environment' | 'dependabot';

export interface GitHubSecretTarget {
  store: GitHubSecretStore;
  /** The environment's name for `environment`, else `null`. */
  environment: string | null;
}

/** The repository a call works on. */
export interface GitHubSecretRepository {
  installationId: number;
  repositoryId: number;
  /** `owner/name`. */
  fullName: string;
}

/** A secret as GitHub lists it: never its value. */
export interface GitHubSecretEntry {
  name: string;
  updatedAt: string | null;
}

/** A variable as GitHub lists it (variables are not secret). */
export interface GitHubVariableEntry {
  name: string;
  value: string;
  updatedAt: string | null;
}

/** One part of a listing, or why it could not be read. */
export type GitHubListPart<T> =
  | {
      ok: true;
      items: T[];
      /** More exist than were read (see `MAX_PAGES`). */
      truncated?: boolean;
    }
  | { ok: false; error: string };

export interface GitHubSecretListing {
  target: GitHubSecretTarget;
  secrets: GitHubListPart<GitHubSecretEntry>;
  /** `null` for Dependabot, which has no variables. */
  variables: GitHubListPart<GitHubVariableEntry> | null;
  /** The repository's environments (only for `actions`). */
  environments: GitHubListPart<string> | null;
}

/** GitHub's limit for the value of a secret or variable (48 KB). */
export const MAX_GITHUB_SECRET_VALUE_BYTES = 48 * 1024;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_NAME_LENGTH = 200;
const MAX_ENVIRONMENT_LENGTH = 255;
const PER_PAGE = 100;
/** Pages read at most per list (GitHub lists variables 30 per page). */
const MAX_PAGES = 20;

/** GitHub's rules for secret and variable names; throws when broken. */
export function requireSecretName(name: string, kind: string): string {
  const trimmed = name.trim();
  if (!NAME.test(trimmed) || trimmed.length > MAX_NAME_LENGTH) {
    throw new BadRequestException(
      `The ${kind} name must contain only letters, digits and underscores and must not start with a digit`,
    );
  }
  if (/^GITHUB_/i.test(trimmed)) {
    throw new BadRequestException(
      `The ${kind} name must not start with GITHUB_`,
    );
  }
  return trimmed;
}

/** A value within GitHub's limit; throws otherwise. */
export function requireSecretValue(value: string, kind: string): string {
  if (value.length === 0) {
    throw new BadRequestException(`The ${kind} value must not be empty`);
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_GITHUB_SECRET_VALUE_BYTES) {
    throw new BadRequestException(
      `The ${kind} value is larger than GitHub's limit of 48 KB`,
    );
  }
  return value;
}

/** A target from a tool's input; throws for an invalid combination. */
export function secretTarget(
  store: string | undefined,
  environment: string | undefined,
): GitHubSecretTarget {
  const env = environment?.trim() || null;
  const kind = store ?? (env ? 'environment' : 'actions');
  if (kind !== 'actions' && kind !== 'environment' && kind !== 'dependabot') {
    throw new BadRequestException(
      'store must be one of actions, environment, dependabot',
    );
  }
  if (kind === 'environment') {
    if (!env) {
      throw new BadRequestException(
        'Name the environment for store "environment"',
      );
    }
    if (env.length > MAX_ENVIRONMENT_LENGTH) {
      throw new BadRequestException('The environment name is too long');
    }
    return { store: kind, environment: env };
  }
  if (env) {
    throw new BadRequestException(
      `An environment can only be named for store "environment", not "${kind}"`,
    );
  }
  return { store: kind, environment: null };
}

/** How a target reads in messages, e.g. `the environment "production"`. */
export function describeTarget(target: GitHubSecretTarget): string {
  switch (target.store) {
    case 'actions':
      return 'Actions';
    case 'dependabot':
      return 'Dependabot';
    case 'environment':
      return `environment "${target.environment}"`;
  }
}

/** The GitHub App permission each kind of call needs, for error hints. */
const PERMISSION_LABELS: Record<string, string> = {
  secrets: 'Secrets',
  environments: 'Environments',
  dependabot_secrets: 'Dependabot secrets',
  actions_variables: 'Variables',
  actions: 'Actions',
};

interface RawSecret {
  name: string;
  updated_at?: string;
}
interface RawVariable {
  name: string;
  value: string;
  updated_at?: string;
}

/**
 * Secrets and variables of a repository (Actions, deployment environments,
 * Dependabot), for the app's tools. Every call uses an installation token
 * for the one repository with only the permission it needs: `secrets`
 * (Actions secrets), `environments` (secrets and variables of an
 * environment), `dependabot_secrets`, `actions_variables` (repository
 * variables). Secret values are encrypted with the repository's public
 * key (libsodium sealed box) before they leave the app, as GitHub
 * requires; GitHub never returns them.
 */
@Injectable()
export class GitHubSecrets {
  constructor(
    private readonly github: GitHubService,
    private readonly http: GitHubHttp,
  ) {}

  /** Names of the target's secrets and variables (and environments). */
  async list(
    repository: GitHubSecretRepository,
    target: GitHubSecretTarget,
  ): Promise<GitHubSecretListing> {
    const part = async <T>(
      run: () => Promise<{ items: T[]; truncated: boolean }>,
    ): Promise<GitHubListPart<T>> => {
      try {
        const { items, truncated } = await run();
        return { ok: true, items, ...(truncated ? { truncated } : {}) };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    };
    const base = this.basePath(repository, target);
    const [secrets, variables, environments] = await Promise.all([
      part(() =>
        this.paged<RawSecret>(
          repository,
          this.secretPermission(target, 'read'),
          `${base}/secrets`,
          'secrets',
        ).then(({ items, truncated }) => ({
          items: items.map((item) => ({
            name: item.name,
            updatedAt: item.updated_at ?? null,
          })),
          truncated,
        })),
      ),
      target.store === 'dependabot'
        ? Promise.resolve(null)
        : part(() =>
            this.paged<RawVariable>(
              repository,
              this.variablePermission(target, 'read'),
              `${base}/variables`,
              'variables',
            ).then(({ items, truncated }) => ({
              items: items.map((item) => ({
                name: item.name,
                value: item.value,
                updatedAt: item.updated_at ?? null,
              })),
              truncated,
            })),
          ),
      target.store === 'actions'
        ? part(() =>
            this.paged<{ name: string }>(
              repository,
              { metadata: 'read', actions: 'read' },
              `/repos/${repoPath(repository.fullName)}/environments`,
              'environments',
            ).then(({ items, truncated }) => ({
              items: items.map((item) => item.name),
              truncated,
            })),
          )
        : Promise.resolve(null),
    ]);
    return { target, secrets, variables, environments };
  }

  /** Creates or updates a secret; says which. */
  async setSecret(
    repository: GitHubSecretRepository,
    target: GitHubSecretTarget,
    name: string,
    value: string,
  ): Promise<'created' | 'updated'> {
    const secretName = requireSecretName(name, 'secret');
    requireSecretValue(value, 'secret');
    const base = this.basePath(repository, target);
    const token = await this.token(
      repository,
      this.secretPermission(target, 'write'),
    );
    const key = await this.http.request<{ key_id: string; key: string }>({
      path: `${base}/secrets/public-key`,
      token,
    });
    const response = await this.http.request({
      method: 'PUT',
      path: `${base}/secrets/${encodeURIComponent(secretName)}`,
      token,
      body: {
        encrypted_value: await sealedBox(value, key.data.key),
        key_id: key.data.key_id,
      },
    });
    return response.status === 201 ? 'created' : 'updated';
  }

  /** Deletes a secret; 404 when it does not exist. */
  async deleteSecret(
    repository: GitHubSecretRepository,
    target: GitHubSecretTarget,
    name: string,
  ): Promise<void> {
    const secretName = requireSecretName(name, 'secret');
    const token = await this.token(
      repository,
      this.secretPermission(target, 'write'),
    );
    await this.http.request({
      method: 'DELETE',
      path: `${this.basePath(repository, target)}/secrets/${encodeURIComponent(secretName)}`,
      token,
    });
  }

  /** Creates or updates a variable; says which. */
  async setVariable(
    repository: GitHubSecretRepository,
    target: GitHubSecretTarget,
    name: string,
    value: string,
  ): Promise<'created' | 'updated'> {
    const variableName = requireSecretName(name, 'variable');
    requireSecretValue(value, 'variable');
    const base = this.basePath(repository, target);
    const token = await this.token(
      repository,
      this.variablePermission(target, 'write'),
    );
    try {
      await this.http.request({
        method: 'PATCH',
        path: `${base}/variables/${encodeURIComponent(variableName)}`,
        token,
        body: { name: variableName, value },
      });
      return 'updated';
    } catch (error) {
      if (!(error instanceof GitHubApiError) || error.githubStatus !== 404) {
        throw error;
      }
    }
    await this.http.request({
      method: 'POST',
      path: `${base}/variables`,
      token,
      body: { name: variableName, value },
    });
    return 'created';
  }

  /** Deletes a variable; 404 when it does not exist. */
  async deleteVariable(
    repository: GitHubSecretRepository,
    target: GitHubSecretTarget,
    name: string,
  ): Promise<void> {
    const variableName = requireSecretName(name, 'variable');
    const token = await this.token(
      repository,
      this.variablePermission(target, 'write'),
    );
    await this.http.request({
      method: 'DELETE',
      path: `${this.basePath(repository, target)}/variables/${encodeURIComponent(variableName)}`,
      token,
    });
  }

  // -------------------------------------------------------------------------

  private basePath(
    repository: GitHubSecretRepository,
    target: GitHubSecretTarget,
  ): string {
    const repo = `/repos/${repoPath(repository.fullName)}`;
    switch (target.store) {
      case 'actions':
        return `${repo}/actions`;
      case 'dependabot':
        return `${repo}/dependabot`;
      case 'environment':
        return `${repo}/environments/${encodeURIComponent(target.environment ?? '')}`;
    }
  }

  private secretPermission(
    target: GitHubSecretTarget,
    level: 'read' | 'write',
  ): GitHubPermissionSet {
    switch (target.store) {
      case 'actions':
        return { secrets: level };
      case 'dependabot':
        return { dependabot_secrets: level };
      case 'environment':
        // Environment secrets need the environment, and maybe the
        // repository's Secrets permission (GitHub's documentation differs).
        return { environments: level, secrets: 'read' };
    }
  }

  private variablePermission(
    target: GitHubSecretTarget,
    level: 'read' | 'write',
  ): GitHubPermissionSet {
    if (target.store === 'dependabot') {
      throw new BadRequestException('Dependabot has no variables');
    }
    return target.store === 'environment'
      ? { environments: level }
      : { actions_variables: level };
  }

  /**
   * A token for the one repository; when GitHub refuses it (the app or
   * its installation lacks the permission), an error that names it.
   */
  private async token(
    repository: GitHubSecretRepository,
    permissions: GitHubPermissionSet,
  ): Promise<string> {
    try {
      const { token } = await this.github.repositoryToken(
        repository.installationId,
        repository.repositoryId,
        permissions,
      );
      return token;
    } catch (error) {
      if (error instanceof GitHubApiError && error.githubStatus === 422) {
        const names = Object.entries(permissions)
          .map(
            ([permission, level]) =>
              `"${PERMISSION_LABELS[permission] ?? permission}: ${level === 'write' ? 'Read and write' : 'Read-only'}"`,
          )
          .join(', ');
        throw new GitHubApiError(
          422,
          `the GitHub App has no permission ${names} for ${repository.fullName}; the owner has to add it in the app's settings and accept it for the installation`,
        );
      }
      throw error;
    }
  }

  /** All pages of a list GitHub returns as `{ total_count, <key>: [] }`. */
  /**
   * Pages until `total_count` is reached or a page is empty: GitHub may
   * return fewer per page than asked (variables: at most 30).
   */
  private async paged<T>(
    repository: GitHubSecretRepository,
    permissions: GitHubPermissionSet,
    path: string,
    key: string,
  ): Promise<{ items: T[]; truncated: boolean }> {
    const token = await this.token(repository, permissions);
    const items: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await this.http.request<Record<string, unknown>>({
        path,
        token,
        query: { per_page: PER_PAGE, page },
      });
      const batch = Array.isArray(response.data[key])
        ? (response.data[key] as T[])
        : [];
      items.push(...batch);
      const total = response.data['total_count'];
      if (
        batch.length === 0 ||
        typeof total !== 'number' ||
        items.length >= total
      ) {
        return { items, truncated: false };
      }
    }
    return { items, truncated: true };
  }
}

/**
 * Encrypts `value` for GitHub: a libsodium sealed box with the
 * repository's public key (base64), as base64.
 */
export async function sealedBox(
  value: string,
  publicKey: string,
): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKey, sodium.base64_variants.ORIGINAL);
  const sealed = sodium.crypto_box_seal(sodium.from_string(value), key);
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
}

function repoPath(fullName: string): string {
  return fullName.split('/').map(encodeURIComponent).join('/');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
