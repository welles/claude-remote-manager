import type {
  RemoteSessionDto,
  RemoteSessionState,
} from '@claude-remote-manager/shared-types';
import { isRecord, type JsonObject } from './remote-control-client';

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const record = (value: unknown): JsonObject => (isRecord(value) ? value : {});

/** Whether a session of the API runs under Remote Control (not in the cloud). */
export function isRemoteControl(row: JsonObject): boolean {
  return row['environment_kind'] === 'bridge' && row['status'] !== 'archived';
}

export function isConnected(row: JsonObject): boolean {
  return row['connection_status'] === 'connected';
}

function stateOf(row: JsonObject): RemoteSessionState {
  if (!isConnected(row)) {
    return 'offline';
  }
  switch (row['worker_status']) {
    case 'requires_action':
      return 'needs-you';
    case 'running':
      return 'running';
    default:
      return 'ready';
  }
}

/** `owner/name` from a clone URL. */
function repositoryName(url: unknown): string | null {
  const match = /[/:]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(text(url) ?? '');
  return match ? match[1] : null;
}

function contextOf(value: unknown): RemoteSessionDto['context'] {
  const { used_tokens: usedTokens, max_tokens: maxTokens } = record(value);
  return typeof usedTokens === 'number' &&
    typeof maxTokens === 'number' &&
    maxTokens > 0
    ? { usedTokens, maxTokens }
    : null;
}

/** A session of the API for the web app; `null` without a usable ID. */
export function remoteSessionDto(
  accountId: string,
  row: JsonObject,
): RemoteSessionDto | null {
  const id = row['id'];
  if (!isRemoteSessionId(id)) {
    return null;
  }
  const metadata = record(row['external_metadata']);
  const config = record(row['config']);
  const source = Array.isArray(config['sources'])
    ? config['sources'].filter(isRecord)[0]
    : undefined;
  const repository = repositoryName(source?.['url']);
  const branches = record(metadata['current_branches']);
  const pending = record(metadata['pending_action']);
  const state = stateOf(row);
  const updated = new Date(
    text(row['last_event_at']) ??
      text(row['updated_at']) ??
      text(row['created_at']) ??
      0,
  );
  return {
    id,
    accountId,
    title: text(row['title']),
    state,
    statusLine: text(row['status_line']),
    pendingAction:
      state === 'needs-you'
        ? (text(pending['action_description']) ??
          text(pending['display_tool_name']))
        : null,
    model: text(metadata['model']) ?? text(config['model']),
    context: contextOf(metadata['context_usage']),
    repository,
    branch: repository ? text(branches[repository]) : null,
    url: `https://claude.ai/code/${id.replace(/^cse_/, 'session_')}`,
    updatedAt: (Number.isNaN(updated.getTime())
      ? new Date(0)
      : updated
    ).toISOString(),
  };
}

/** The IDs go into URLs with the account's token: only this form. */
export function isRemoteSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^cse_[A-Za-z0-9]{1,100}$/.test(value);
}
