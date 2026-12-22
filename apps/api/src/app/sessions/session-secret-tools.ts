import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  MAX_SECRET_DESCRIPTION_LENGTH,
  MAX_SECRET_NAME_LENGTH,
  MAX_SECRET_VALUE_LENGTH,
  secretNameProblem,
  type SecretRequestCall,
  type SessionSecretDto,
} from '@claude-remote-manager/shared-types';
import type { AgentTool, AgentToolContext } from '../agent/agent-runner';
import type { ToolApprovalDecision } from '../agent/tool-approval';
import type { SecretsService } from '../secrets/secrets.service';
import { HAND_OVER_SECRET_TOOL, REQUEST_SECRET_TOOL } from './app-tools';

/** What the tools for a session's own secrets need from its session. */
export interface SessionSecretToolsHost {
  sessionId: string;
  secrets: SecretsService;
  /** Relative paths count from here (the current working directory). */
  workingDirectory(): string;
  /**
   * Shows the request and waits until the user entered the value (stored
   * by then, see `SessionsService.provideSecret`) or denied it.
   */
  ask(
    call: SecretRequestCall,
    context: AgentToolContext,
  ): Promise<ToolApprovalDecision>;
  /** A value was handed over: show it in the history. */
  handedOver(toolUseId: string | null, secret: SessionSecretDto): void;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Why the file cannot be handed over. */
class SecretFileError extends Error {}

/**
 * Reads a file to hand over: any regular file the session's user can read
 * (keys are best created outside the clones). Text (UTF-8 without NUL) as a
 * string, anything else as bytes.
 */
export async function readHandedOverFile(
  path: string,
): Promise<string | Buffer> {
  // Non-blocking: opening a FIFO must not hang.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  let data: Buffer;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new SecretFileError('it is not a regular file');
    }
    if (stats.size > MAX_SECRET_VALUE_LENGTH) {
      throw new SecretFileError(
        `it is larger than ${MAX_SECRET_VALUE_LENGTH / 1024} KiB`,
      );
    }
    data = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (data.length === 0) {
    throw new SecretFileError('it is empty');
  }
  if (data.length > MAX_SECRET_VALUE_LENGTH) {
    throw new SecretFileError('it grew while it was read');
  }
  if (data.includes(0)) {
    return data;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      data,
    );
  } catch {
    return data;
  }
}

/** The tools `request_secret` and `hand_over_secret` of a session. */
export function sessionSecretTools(host: SessionSecretToolsHost): AgentTool[] {
  const { sessionId, secrets } = host;

  /**
   * Why the session cannot have a secret of that name from this origin: an
   * app-wide secret has it, or one from the other side would be lost.
   */
  const nameProblem = (
    name: string,
    origin: SessionSecretDto['origin'],
  ): string | null => {
    const problem = secretNameProblem(name);
    if (problem) {
      return `${name || 'The name'}: ${problem}.`;
    }
    const own = secrets.own.byName(sessionId, name);
    if (own && own.origin !== origin) {
      return origin === 'user'
        ? `You handed ${name} over to the user yourself; read_secret gives it to you, or choose another name.`
        : `The user entered ${name} in this session; choose another name.`;
    }
    if (!own && secrets.byName(name)) {
      return origin === 'user'
        ? `The user keeps a secret named ${name}; get it with read_secret.`
        : `The user keeps a secret named ${name}; choose another name.`;
    }
    return null;
  };

  const requestSecret: AgentTool = {
    name: REQUEST_SECRET_TOOL,
    description:
      'Ask the user for a secret value that list_secrets does not have (an API token, a password, a ' +
      'key): they enter it in a form of the session manager, and you get the path of a file ' +
      'that holds it, never the value itself. Use it instead of asking for secrets in the ' +
      'conversation. The value belongs to this session only: read_secret gives it again without ' +
      'asking when the file is gone (it exists until this process ends), and it is lost when ' +
      'the session is cleaned up. Ask again under the same name to replace a wrong or expired ' +
      'value. Use it from the file, e.g. `export NAME="$(cat <path>)"`; never print it or write ' +
      'it into files that may be committed or shared.',
    inputSchema: (z) => ({
      name: z
        .string()
        .min(1)
        .max(MAX_SECRET_NAME_LENGTH)
        .describe(
          'Name like a shell variable, e.g. CLOUDFLARE_API_TOKEN (letters, digits and _)',
        ),
      description: z
        .string()
        .min(1)
        .max(MAX_SECRET_DESCRIPTION_LENGTH)
        .describe(
          'What the value is and where the user finds or creates it, with the permissions it needs',
        ),
      reason: z
        .string()
        .min(1)
        .max(1000)
        .describe('What you need it for; shown to the user with the request'),
    }),
    handler: async (input, context) => {
      const name = String(input['name']).trim();
      // Before the user enters a value that could not be stored.
      const problem =
        nameProblem(name, 'user') ?? secrets.own.limitProblem(sessionId);
      if (problem) {
        return { isError: true, text: problem };
      }
      const decision = await host.ask(
        {
          name,
          description: String(input['description'] ?? '').trim() || null,
          reason: String(input['reason'] ?? '').trim() || null,
          replaces: secrets.own.byName(sessionId, name) !== undefined,
        },
        context,
      );
      if (decision.behavior === 'deny') {
        return {
          isError: true,
          text: `The user did not enter ${name}: ${decision.message}`,
        };
      }
      try {
        const row = secrets.own.byName(sessionId, name);
        if (!row) {
          throw new Error('it was removed meanwhile');
        }
        const path = await secrets.own.provide(row);
        return {
          text:
            `The user entered ${name}; it is in the file ${path} (outside the repositories; it exists until this process ends, ` +
            'then read_secret gives it again without asking). Use it from the file; never print its content or copy it into files that may be committed or shared.',
        };
      } catch (error) {
        return {
          isError: true,
          text: `The secret ${name} could not be given: ${errorText(error)}`,
        };
      }
    },
  };

  const handOverSecret: AgentTool = {
    name: HAND_OVER_SECRET_TOOL,
    description:
      'Give the user a secret value you created (a signing key, a generated password) without it ' +
      'appearing in the conversation: the session manager reads the file itself, and the user ' +
      'gets a card to copy the value, e.g. into their password manager, or to download the file. ' +
      'Write the value straight into a file, best outside the repositories and readable only by ' +
      'you (e.g. `umask 077; openssl rand -base64 32 > "$(mktemp -d)/key"`), and never print or ' +
      'read that file. The value is kept with this session only and is lost when the session is ' +
      'cleaned up, so tell the user to save it. Handing over the same name again replaces the ' +
      'value. Afterwards read_secret gives it to you as a file without asking; delete your own ' +
      'file once you no longer need it.',
    inputSchema: (z) => ({
      path: z
        .string()
        .min(1)
        .max(4096)
        .describe(
          'Path of the file with the value (its whole content), absolute or relative to the working directory',
        ),
      name: z
        .string()
        .min(1)
        .max(MAX_SECRET_NAME_LENGTH)
        .describe(
          'Name like a shell variable, e.g. RELEASE_SIGNING_KEY (letters, digits and _)',
        ),
      description: z
        .string()
        .min(1)
        .max(MAX_SECRET_DESCRIPTION_LENGTH)
        .describe('What the value is and what the user needs it for'),
    }),
    handler: async (input, { toolUseId }) => {
      const name = String(input['name']).trim();
      const problem = nameProblem(name, 'agent');
      if (problem) {
        return { isError: true, text: problem };
      }
      const path = resolve(host.workingDirectory(), String(input['path']));
      try {
        const value = await readHandedOverFile(path);
        // The user may have entered a value of that name meanwhile.
        const taken = nameProblem(name, 'agent');
        if (taken) {
          return { isError: true, text: taken };
        }
        const secret = secrets.own.store(sessionId, {
          name,
          description: String(input['description'] ?? '').trim() || null,
          origin: 'agent',
          value,
          fileName: basename(path),
        });
        host.handedOver(toolUseId, secret);
        return {
          text:
            `The user can now ${secret.binary ? 'download' : 'copy or download'} ${name} (${secret.length} ${secret.binary ? 'bytes' : 'characters'}) in the session. ` +
            'It is lost when the session is cleaned up: ask them to save it. ' +
            `read_secret gives it to you again as a file; delete ${path} once you no longer need it there.`,
        };
      } catch (error) {
        return {
          isError: true,
          text: `The file ${path} was not handed over: ${errorText(error)}`,
        };
      }
    },
  };

  return [requestSecret, handOverSecret];
}
