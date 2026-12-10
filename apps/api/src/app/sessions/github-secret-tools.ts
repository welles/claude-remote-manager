import { HttpException } from '@nestjs/common';
import {
  MAX_GITHUB_SECRET_VALUE_LENGTH,
  type GitHubSecretCall,
} from '@claude-remote-manager/shared-types';
import type { AgentTool } from '../agent/agent-runner';
import {
  describeTarget,
  secretTarget,
  type GitHubListPart,
  type GitHubSecretListing,
  type GitHubSecretRepository,
  type GitHubSecrets,
  type GitHubSecretTarget,
} from '../github/github-secrets';
import {
  DELETE_GITHUB_SECRET_TOOL,
  DELETE_GITHUB_VARIABLE_TOOL,
  GITHUB_SECRET_ACTIONS,
  LIST_GITHUB_SECRETS_TOOL,
  SET_GITHUB_SECRET_TOOL,
  SET_GITHUB_VARIABLE_TOOL,
} from './app-tools';

/** What the tools need of the session's integrations. */
export interface GitHubSecretToolDeps {
  /** `null` when the server has no GitHub client. */
  secrets: GitHubSecrets | null;
  /** The repository of the session a call names (its ID); throws. */
  repositoryOf(sessionId: string, name: string | null): string;
  /** The repository's GitHub coordinates; throws. */
  githubRepository(repositoryId: string): GitHubSecretRepository;
  /** A variable of the session's environment, `undefined` if it has none. */
  environmentVariable(sessionId: string, name: string): string | undefined;
  /**
   * The value the user typed into the dialog for this call (taken once),
   * `undefined` if there is none. Without a tool use only the value for
   * exactly this secret (`match`), if it is the only one.
   */
  takeDialogValue(
    sessionId: string,
    toolUseId: string | null,
    match: DialogValueMatch | null,
  ): string | undefined;
}

/** The secret a call without tool use sets, to find its typed value. */
export interface DialogValueMatch {
  name: string;
  /** `owner/name`. */
  fullName: string;
  target: GitHubSecretTarget;
}

/** Where `set_github_secret` takes the value from; throws if unclear. */
export function secretValueSource(
  input: Record<string, unknown>,
): 'claude' | 'environment' | 'dialog' {
  const sources: ('claude' | 'environment' | 'dialog')[] = [];
  if (typeof input['value'] === 'string') {
    sources.push('claude');
  }
  if (typeof input['from_env'] === 'string') {
    sources.push('environment');
  }
  if (input['ask_user'] === true) {
    sources.push('dialog');
  }
  if (sources.length !== 1) {
    throw new Error(
      'Give exactly one of value, from_env or ask_user: true for the secret',
    );
  }
  return sources[0];
}

/**
 * A call of a changing tool as the approval shows it (`null` for other
 * tools); never contains a secret's value.
 */
export function githubSecretCall(
  toolName: string,
  input: Record<string, unknown>,
  repository: string | null,
): GitHubSecretCall | null {
  const action = GITHUB_SECRET_ACTIONS[toolName];
  if (!action) {
    return null;
  }
  const text = (name: string) =>
    typeof input[name] === 'string' ? (input[name] as string) : null;
  const store = text('store');
  const environment = text('environment')?.trim() || null;
  let valueSource: GitHubSecretCall['valueSource'] = null;
  if (action === 'set_secret') {
    try {
      valueSource = secretValueSource(input);
    } catch {
      // The tool refuses it; nothing to ask for.
      valueSource = null;
    }
  }
  return {
    action,
    repository,
    store:
      store === 'actions' || store === 'environment' || store === 'dependabot'
        ? store
        : environment
          ? 'environment'
          : 'actions',
    environment,
    name: text('name') ?? '',
    valueSource,
    environmentVariable:
      valueSource === 'environment' ? text('from_env') : null,
    value: action === 'set_variable' ? text('value') : null,
  };
}

/** Whether a call must always ask the user, whatever the mode says. */
export function githubSecretCallAlwaysAsks(call: GitHubSecretCall): boolean {
  return (
    call.action === 'delete_secret' ||
    call.action === 'delete_variable' ||
    call.valueSource === 'dialog'
  );
}

function errorText(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'object' && response !== null) {
      const message = (response as { message?: unknown }).message;
      if (typeof message === 'string') {
        return message;
      }
    }
  }
  return error instanceof Error ? error.message : String(error);
}

const REPOSITORY_DESCRIPTION =
  'owner/name of the repository; may be omitted if the session has only one GitHub repository';

function listingText(fullName: string, listing: GitHubSecretListing): string {
  const where = `${describeTarget(listing.target)} of ${fullName}`;
  const part = <T>(
    label: string,
    value: GitHubListPart<T> | null,
    line: (item: T) => string,
  ): string | null => {
    if (!value) {
      return null;
    }
    if (!value.ok) {
      return `${label}: could not be read (${value.error})`;
    }
    const more = value.truncated
      ? `\n(only the first ${value.items.length} are listed; there are more)`
      : '';
    return value.items.length === 0
      ? `${label}: none`
      : `${label}:\n${value.items.map((item) => `- ${line(item)}`).join('\n')}${more}`;
  };
  return [
    `Secrets and variables of ${where} (GitHub never returns secret values):`,
    part('Secrets', listing.secrets, (item) =>
      item.updatedAt ? `${item.name} (updated ${item.updatedAt})` : item.name,
    ),
    part(
      'Variables',
      listing.variables,
      (item) => `${item.name}=${item.value}`,
    ),
    part('Environments', listing.environments, (item) => item),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The tools for secrets and variables of the session's GitHub
 * repositories. Each works only on a repository of the session, with an
 * installation token the backend mints for that one repository (see
 * {@link GitHubSecrets}).
 */
export function githubSecretTools(
  sessionId: string,
  deps: GitHubSecretToolDeps,
): AgentTool[] {
  const run = async (
    input: Record<string, unknown>,
    work: (
      secrets: GitHubSecrets,
      repository: GitHubSecretRepository,
      target: GitHubSecretTarget,
    ) => Promise<string>,
    failure: string,
  ) => {
    if (!deps.secrets) {
      return {
        isError: true,
        text: 'GitHub is not available on this server.',
      };
    }
    try {
      const repository = deps.githubRepository(
        deps.repositoryOf(
          sessionId,
          typeof input['repository'] === 'string' ? input['repository'] : null,
        ),
      );
      const target = secretTarget(
        typeof input['store'] === 'string' ? input['store'] : undefined,
        typeof input['environment'] === 'string'
          ? input['environment']
          : undefined,
      );
      return { text: await work(deps.secrets, repository, target) };
    } catch (error) {
      return { isError: true, text: `${failure}: ${errorText(error)}` };
    }
  };

  return [
    {
      name: LIST_GITHUB_SECRETS_TOOL,
      description:
        "List the secrets (names only; GitHub never returns their values) and variables of one of this session's GitHub repositories: " +
        'its Actions secrets and variables with its deployment environments (default), those of one environment, or its Dependabot secrets.',
      readOnly: true,
      inputSchema: (z) => ({
        repository: z
          .string()
          .max(200)
          .optional()
          .describe(REPOSITORY_DESCRIPTION),
        store: z
          .enum(['actions', 'environment', 'dependabot'])
          .optional()
          .describe(
            'actions (default), environment (needs environment) or dependabot',
          ),
        environment: z
          .string()
          .max(255)
          .optional()
          .describe('Name of the deployment environment, e.g. production'),
      }),
      handler: (input) =>
        run(
          input,
          async (secrets, repository, target) =>
            listingText(
              repository.fullName,
              await secrets.list(repository, target),
            ),
          'list_github_secrets failed',
        ),
    },
    {
      name: SET_GITHUB_SECRET_TOOL,
      description:
        "Create or update a secret of one of this session's GitHub repositories: an Actions secret (default), a secret of a " +
        'deployment environment, or a Dependabot secret. The value comes from exactly one of: value (you write it; it then ' +
        'stays in the conversation, so only for values you generated yourself), from_env (the name of a variable of the ' +
        "session's environment; the session manager reads it, so the value does not pass through the conversation) or ask_user: true (the user types it into " +
        'the approval dialog; you never see it). Prefer from_env or ask_user for tokens, passwords and keys. The user is ' +
        'asked as the permission mode says; with ask_user always.',
      inputSchema: (z) => ({
        repository: z
          .string()
          .max(200)
          .optional()
          .describe(REPOSITORY_DESCRIPTION),
        store: z
          .enum(['actions', 'environment', 'dependabot'])
          .optional()
          .describe(
            'actions (default), environment (needs environment) or dependabot',
          ),
        environment: z
          .string()
          .max(255)
          .optional()
          .describe(
            'Name of the deployment environment (it must exist on GitHub)',
          ),
        name: z
          .string()
          .min(1)
          .max(200)
          .describe(
            'Name of the secret: letters, digits and underscores, not starting with a digit or GITHUB_',
          ),
        value: z
          .string()
          .max(MAX_GITHUB_SECRET_VALUE_LENGTH)
          .optional()
          .describe('The value, written by you'),
        from_env: z
          .string()
          .max(200)
          .optional()
          .describe(
            "Name of a variable of the session's environment whose value to use",
          ),
        ask_user: z
          .boolean()
          .optional()
          .describe('true: the user types the value into the approval dialog'),
      }),
      handler: (input, { toolUseId }) => {
        // A typed value is taken first, so that it is gone whatever
        // happens next (refused input, GitHub's errors).
        const typed =
          toolUseId && input['ask_user'] === true
            ? deps.takeDialogValue(sessionId, toolUseId, null)
            : undefined;
        return run(
          input,
          async (secrets, repository, target) => {
            const name = String(input['name']);
            const source = secretValueSource(input);
            let value: string | undefined;
            let from: string;
            if (source === 'claude') {
              value = String(input['value']);
              from = 'from your call';
            } else if (source === 'environment') {
              const variable = String(input['from_env']);
              value = deps.environmentVariable(sessionId, variable);
              if (value === undefined) {
                throw new Error(
                  `The session's environment has no variable ${variable}`,
                );
              }
              from = `from the environment variable ${variable}`;
            } else {
              value = toolUseId
                ? typed
                : deps.takeDialogValue(sessionId, null, {
                    name: name.trim(),
                    fullName: repository.fullName,
                    target,
                  });
              if (value === undefined) {
                throw new Error(
                  "no value was entered: the user has to approve the call in the session manager's dialog and type the value there",
                );
              }
              from = 'as the user typed it';
            }
            const outcome = await secrets.setSecret(
              repository,
              target,
              name,
              value,
            );
            return `${outcome === 'created' ? 'Created' : 'Updated'} the secret ${name.trim()} in ${describeTarget(target)} of ${repository.fullName}, with the value ${from}.`;
          },
          'set_github_secret failed',
        );
      },
    },
    {
      name: DELETE_GITHUB_SECRET_TOOL,
      description:
        "Delete a secret of one of this session's GitHub repositories (Actions, an environment or Dependabot). Always asks the user.",
      inputSchema: (z) => ({
        repository: z
          .string()
          .max(200)
          .optional()
          .describe(REPOSITORY_DESCRIPTION),
        store: z
          .enum(['actions', 'environment', 'dependabot'])
          .optional()
          .describe(
            'actions (default), environment (needs environment) or dependabot',
          ),
        environment: z
          .string()
          .max(255)
          .optional()
          .describe('Name of the deployment environment'),
        name: z.string().min(1).max(200).describe('Name of the secret'),
      }),
      handler: (input) =>
        run(
          input,
          async (secrets, repository, target) => {
            const name = String(input['name']);
            await secrets.deleteSecret(repository, target, name);
            return `Deleted the secret ${name.trim()} from ${describeTarget(target)} of ${repository.fullName}.`;
          },
          'delete_github_secret failed',
        ),
    },
    {
      name: SET_GITHUB_VARIABLE_TOOL,
      description:
        "Create or update a variable (vars.NAME in workflows; not secret, readable by anyone with access) of one of this session's " +
        'GitHub repositories: an Actions variable (default) or one of a deployment environment. Use set_github_secret for ' +
        'anything confidential. The user is asked as the permission mode says.',
      inputSchema: (z) => ({
        repository: z
          .string()
          .max(200)
          .optional()
          .describe(REPOSITORY_DESCRIPTION),
        store: z
          .enum(['actions', 'environment'])
          .optional()
          .describe('actions (default) or environment (needs environment)'),
        environment: z
          .string()
          .max(255)
          .optional()
          .describe(
            'Name of the deployment environment (it must exist on GitHub)',
          ),
        name: z
          .string()
          .min(1)
          .max(200)
          .describe(
            'Name of the variable: letters, digits and underscores, not starting with a digit or GITHUB_',
          ),
        value: z
          .string()
          .min(1)
          .max(MAX_GITHUB_SECRET_VALUE_LENGTH)
          .describe('The value'),
      }),
      handler: (input) =>
        run(
          input,
          async (secrets, repository, target) => {
            const name = String(input['name']);
            const outcome = await secrets.setVariable(
              repository,
              target,
              name,
              String(input['value']),
            );
            return `${outcome === 'created' ? 'Created' : 'Updated'} the variable ${name.trim()} in ${describeTarget(target)} of ${repository.fullName}.`;
          },
          'set_github_variable failed',
        ),
    },
    {
      name: DELETE_GITHUB_VARIABLE_TOOL,
      description:
        "Delete a variable of one of this session's GitHub repositories (Actions or an environment). Always asks the user.",
      inputSchema: (z) => ({
        repository: z
          .string()
          .max(200)
          .optional()
          .describe(REPOSITORY_DESCRIPTION),
        store: z
          .enum(['actions', 'environment'])
          .optional()
          .describe('actions (default) or environment (needs environment)'),
        environment: z
          .string()
          .max(255)
          .optional()
          .describe('Name of the deployment environment'),
        name: z.string().min(1).max(200).describe('Name of the variable'),
      }),
      handler: (input) =>
        run(
          input,
          async (secrets, repository, target) => {
            const name = String(input['name']);
            await secrets.deleteVariable(repository, target, name);
            return `Deleted the variable ${name.trim()} from ${describeTarget(target)} of ${repository.fullName}.`;
          },
          'delete_github_variable failed',
        ),
    },
  ];
}
