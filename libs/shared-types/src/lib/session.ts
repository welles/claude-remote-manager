import type { AgentEngineId } from './engines';
import type { SessionEnvironmentDto } from './environments';
import type { MessageReferenceRequest } from './github-references';
import type { PendingRequestSummary } from './pending-requests';
import type { MergeQueueDto, PullRequestAutomationDto } from './pr-automation';
import type { SessionChromeBrowserDto } from './chrome';
import type { PreviewDto } from './previews';
import type { RepositoryAdditionDto } from './repository-additions';
import type { SessionReviewDto } from './reviews';
/**
 * Lifecycle of a session as shown in the UI. The Claude Code process is an
 * internal detail: it is closed when idle or when the server stops and
 * restarted (resumed) with the next message without a status change.
 *
 * - `preparing`: the session's clones (or scratch directory) are being
 *   created and the setup scripts run; the first message goes to Claude
 *   afterwards. Messages are refused until then. Progress arrives as
 *   `prepare.progress`, `setup.output` and `setup.result` events. Ends in
 *   `running`; in `failed` if a clone could not be created (all of the
 *   session's directories are removed again then); or in `waiting` with
 *   `pendingMessage` set if a setup script failed.
 * - `running`: Claude is working on a turn, also one Claude Code started
 *   on its own (after a background task reported back).
 * - `waiting`: waits for the user; `waitingFor` (see {@link
 *   SessionWaitingFor}) says for what. With `waitingFor: 'permission'` a
 *   turn is in progress but blocked on an approval request (or a question,
 *   or a plan to approve); Stop interrupts it and new messages are queued,
 *   as while `running`.
 * - `finished`: ended explicitly (later also by PR autoclose). Sending a
 *   message resumes the session.
 * - `failed`: the process could not start or ended with an error during a
 *   turn. Sending a message tries to resume the session.
 */
export type SessionStatus =
  | 'preparing'
  | 'running'
  | 'waiting'
  | 'finished'
  | 'failed';

/**
 * What a `waiting` session waits for:
 * - `message`: the next user message (the turn is over);
 * - `permission`: the answer to an approval request, question or plan of
 *   the running turn (`GET /api/sessions/:id/permission-requests`);
 * - `setup`: a decision about the first message, held back because a
 *   setup script failed (`pendingMessage` is set): send it anyway, run the
 *   failed setup scripts again, or end the session;
 * - `background`: the turn is over, but Claude goes on by itself: background
 *   tasks it started (subagents, background commands, monitors, workflows)
 *   still run and Claude Code continues when they report back
 *   (`backgroundTasks` says how many), or Claude said it waits for
 *   something (`waitingReason`, see the tool `set_waiting_state`); or the
 *   app goes on with what the CI of one of the session's open pull requests
 *   brings (`waitingReason` `CI of #12`) or an independent review of the
 *   session that runs (`Reviewing`). A message can be sent meanwhile.
 * - `limit`: the subscription's usage limit (5-hour or weekly window)
 *   ended the last turn; the app continues the session by itself once the
 *   limit has reset (`limitResumesAt`). Messages sent meanwhile are queued
 *   and go to Claude then (or right away with "send now"); "Don't
 *   continue" (`limit.cancel`) cancels the automatic continuation.
 *
 * What Claude says with `set_waiting_state` comes first: `user` makes a
 * session with background tasks `message`, `work` one without them
 * `background` (for at most `CLAUDE_WAIT_LIMIT_MINUTES`). Running CI of
 * its pull requests, and the CI of a merge commit autoclose waits for,
 * make it `background` even after `user`.
 */
export type SessionWaitingFor =
  | 'message'
  | 'permission'
  | 'setup'
  | 'background'
  | 'limit';

/**
 * The start of `waitingReason` while autoclose waits for the CI of a merge
 * commit (`CI after merging #12`): nothing of the session runs then, so a
 * turn that ends into this wait counts as finished for notifications.
 */
export const MERGE_CI_WAIT_PREFIX = 'CI after merging ';

/** Whether `waitingReason` is the wait of autoclose for merge CI. */
export function isMergeCiWait(
  session: Pick<SessionDto, 'status' | 'waitingFor' | 'waitingReason'>,
): boolean {
  return (
    session.status === 'waiting' &&
    session.waitingFor === 'background' &&
    !!session.waitingReason?.startsWith(MERGE_CI_WAIT_PREFIX)
  );
}

/**
 * Whether a session is blocked on the user: it waits for an answer to an
 * approval request, question or plan (`waitingFor: 'permission'`), or for a
 * decision about the first message after a failed setup script
 * (`'setup'`). A session whose turn finished and that waits for the next
 * message does not count. Used for the app icon's badge (API and web app)
 * and the session list's "Needs you" filter, so that they always agree.
 */
export function needsUser(
  session: Pick<SessionDto, 'status' | 'waitingFor'>,
): boolean {
  return (
    session.status === 'waiting' &&
    (session.waitingFor === 'permission' || session.waitingFor === 'setup')
  );
}

/**
 * Where a session's title comes from: the first line of the first message
 * (`prompt`), the user (`user`: given when creating, or a rename) or Claude
 * with the tool `set_session_title` (`claude`). Claude keeps a title up to
 * date unless the user chose it.
 */
export type SessionTitleSource = 'prompt' | 'user' | 'claude';

/** How long Claude's word that it waits for something holds at most. */
export const CLAUDE_WAIT_LIMIT_MINUTES = 30;

/** Name of Claude's tool that sets the title, as Claude Code reports it. */
export const SET_SESSION_TITLE_TOOL_NAME = 'mcp__crm__set_session_title';

/**
 * Name of Claude's tool that says what the session waits for, as Claude
 * Code reports it; its effect shows as the status.
 */
export const SET_WAITING_STATE_TOOL_NAME = 'mcp__crm__set_waiting_state';

/**
 * Claude Code's permission modes (the Agent SDK's). In `auto` a model
 * classifier of Claude Code approves or denies tool uses and asks the user
 * only when it cannot decide; `bypassPermissions` runs everything without
 * asking. Autofix runs in the chosen mode like any turn.
 */
export type ClaudeCodePermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'auto'
  | 'plan'
  | 'dontAsk'
  | 'bypassPermissions';

/**
 * Codex's approval policies: `untrusted` asks for every command not known
 * to be safe, `on-request` asks only when the model decides to (with full
 * access it rarely does; not counted as dangerous, owner's decision),
 * `never` runs everything without asking.
 */
export type CodexPermissionMode = 'untrusted' | 'on-request' | 'never';

/** The permission mode of a session, in its engine's own terms. */
export type SessionPermissionMode =
  | ClaudeCodePermissionMode
  | CodexPermissionMode;

export const CLAUDE_CODE_PERMISSION_MODES: readonly ClaudeCodePermissionMode[] =
  ['default', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'];

export const CODEX_PERMISSION_MODES: readonly CodexPermissionMode[] = [
  'untrusted',
  'on-request',
  'never',
];

/** Every engine's modes (for validation; each engine offers its own). */
export const SESSION_PERMISSION_MODES: readonly SessionPermissionMode[] = [
  ...CLAUDE_CODE_PERMISSION_MODES,
  ...CODEX_PERMISSION_MODES,
];

/** Modes in which tool uses run without asking anyone: shown as dangerous. */
export const DANGEROUS_PERMISSION_MODES: readonly SessionPermissionMode[] = [
  'bypassPermissions',
  'never',
];

/**
 * The session's Claude Code process runs in another mode than the chosen
 * one (`SessionDto.permissionMode` is `auto` or `bypassPermissions`):
 * - `auto_unavailable`: Claude Code cannot use auto mode here (plan,
 *   model or settings) and fell back to `default`;
 * - `bypass_unavailable`: Claude Code refused `bypassPermissions` (e.g.
 *   `disableBypassPermissionsMode` in the settings) and runs in `default`.
 */
export interface PermissionModeOverride {
  /** The mode in effect. */
  mode: SessionPermissionMode;
  reason: 'auto_unavailable' | 'bypass_unavailable';
}

/** Token counts and theoretical API cost (USD), summed over requests. */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costUsd: number;
}

/** Usage of the context window of a session, as reported by Claude Code. */
export interface ContextUsage {
  /** Model the usage was computed for. */
  model: string;
  /** Tokens currently in the context window. */
  usedTokens: number;
  /** Window the usage is measured against (may be the auto-compact window). */
  maxTokens: number;
  /** `usedTokens / maxTokens` in percent, 0-100 (can exceed 100). */
  percentage: number;
  /** When the value was captured (ISO 8601). */
  updatedAt: string;
}

/**
 * State of a session directory:
 * - `pending`: to be created during preparation;
 * - `ready`: exists and is used by the session;
 * - `failed`: could not be created;
 * - `removed`: was removed again (rollback of a failed preparation, or
 *   cleanup). A session with a directory that is not `ready` cannot continue.
 */
export type SessionDirectoryState = 'pending' | 'ready' | 'failed' | 'removed';

/**
 * Setup script of a session clone: `none` without script, `pending` before it
 * runs, then `running` and `succeeded`, `failed` (non-zero exit or could not
 * start), `timed_out`, or `skipped` (preparation stopped before it ran).
 */
export type SetupStatus =
  | 'none'
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'skipped';

/**
 * Kind of a session directory:
 * - `clone`: the session's own clone of a registered repository (or local
 *   project) on the session branch;
 * - `scratch`: an empty directory of its own, without git;
 * - `directory`: a plain directory (sessions created before session clones
 *   existed).
 */
export type SessionDirectoryKind = 'clone' | 'scratch' | 'directory';

/**
 * A directory of a session. The working directory (`role: 'main'`, by
 * default the first; `switch_directory` changes it) is where Claude Code
 * runs; the others are additional directories Claude may access.
 */
export interface SessionDirectoryDto {
  role: 'main' | 'additional';
  kind: SessionDirectoryKind;
  path: string;
  state: SessionDirectoryState;
  /**
   * Repository of a clone; `github` when it is registered from GitHub (push
   * and pull requests with the owner's GitHub token).
   */
  repository: {
    id: string;
    fullName: string;
    local: boolean;
    github: boolean;
  } | null;
  /** Branch of the clone, `claude/<session-slug>`. */
  branch: string | null;
  /** Branch of the mirror the clone's branch was created from. */
  baseBranch: string | null;
  /**
   * Commit the branch started at, for diffs against the session's starting
   * point; `null` for empty repositories and other directories.
   */
  baseCommit: string | null;
  setupStatus: SetupStatus;
  /** Commit of the session branch last pushed (by button or by Claude). */
  pushedCommit: string | null;
  pushedAt: string | null;
  /**
   * Set for a repository added while the session ran; `null` for the
   * directories the session started with (absent from older servers).
   */
  addition?: RepositoryAdditionDto | null;
}

export type PullRequestState = 'open' | 'closed' | 'merged';

/** Who created a pull request: the user by button, or Claude by tool. */
export type PullRequestCreator = 'user' | 'claude';

/** A pull request of one of the session's clones. */
export interface PullRequestDto {
  id: number;
  repositoryId: string;
  /** `owner/name` of the repository. */
  repository: string;
  number: number;
  url: string;
  title: string;
  state: PullRequestState;
  draft: boolean;
  headBranch: string;
  baseBranch: string;
  createdBy: PullRequestCreator;
  openedAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  /** When the state was last read from GitHub. */
  syncedAt: string;
  /** PR automation of this pull request (see `PullRequestAutomationDto`). */
  automation: PullRequestAutomationDto;
  /**
   * CI checks of the head commit as last read from GitHub; `null` (or
   * absent from older servers) until they were read.
   */
  checks?: PullRequestChecksDto | null;
  /**
   * In the merge queue of its base branch (only when the app or Claude
   * added it); `null` (or absent from older servers) otherwise.
   */
  mergeQueue?: MergeQueueDto | null;
  /**
   * GitHub reports merge conflicts of the head commit with the base branch
   * (open pull requests only); `null` (or absent from older servers) while
   * GitHub has not computed it, or when not known.
   */
  mergeConflict?: boolean | null;
  /**
   * The CI of the merge commit autoclose watches after the merge; `null`
   * (or absent from older servers) when it does not. Its checks are in
   * `checks` (with `headSha` the merge commit) once read.
   */
  mergeCi?: MergeCiDto | null;
}

/**
 * State of the CI of a merge commit autoclose watches: `waiting` (checks
 * run or have not shown up yet), `failed`, `passed`, `none` (no check
 * showed up, or they could not be read).
 */
export type MergeCiState = 'waiting' | 'failed' | 'passed' | 'none';

export interface MergeCiDto {
  /** The merge commit on the base branch. */
  commit: string;
  state: MergeCiState;
}

/**
 * State of one check: `pending` (queued or running), `failure` (also
 * timed out, errored or needing action), `cancelled` (also stale).
 */
export type PullRequestCheckState =
  | 'pending'
  | 'success'
  | 'failure'
  | 'neutral'
  | 'skipped'
  | 'cancelled';

/** A check run or commit status of a pull request's head commit. */
export interface PullRequestCheckDto {
  name: string;
  state: PullRequestCheckState;
  /** Details on GitHub (or wherever the check links to). */
  url: string | null;
}

/**
 * The checks of a pull request's head commit (after a merge autoclose
 * watches: of its merge commit), failed first, then running,
 * then the rest (by name each). Re-read after pushes and, while
 * the session is viewed, every 30 seconds while checks run.
 */
export interface PullRequestChecksDto {
  /**
   * The commit they belong to (an older head's checks until re-read; the
   * merge commit for `mergeCi`).
   */
  headSha: string;
  readAt: string;
  checks: PullRequestCheckDto[];
}

/**
 * Body of `POST /api/sessions/:id/repositories/:repositoryId/pull-requests`.
 * The session branch is pushed first if GitHub does not have its latest
 * commit.
 */
export interface CreatePullRequestRequest {
  /** Default: the session title. */
  title?: string;
  body?: string;
  /** Default: the branch the session clone started from. */
  base?: string;
  draft?: boolean;
}

/**
 * A background task of a session's Claude Code process (a subagent, a
 * background command, a monitor, a workflow), as Claude Code reports it.
 * The user can stop it with
 * `POST /api/sessions/:id/background-tasks/:taskId/stop`.
 */
export interface BackgroundTaskDto {
  /** Claude Code's task ID. */
  id: string;
  /**
   * Claude Code's task type, e.g. `local_agent` (subagent), `local_bash`
   * (background command), `local_workflow`; others as reported.
   */
  type: string;
  description: string;
  /** Agent type of a subagent (e.g. `general-purpose`), else `null`. */
  agentType: string | null;
  /**
   * Not activity (e.g. a watcher): does not count as background work
   * of the session and does not keep its process.
   */
  ambient: boolean;
  /** The subagent task that started this task, if it still runs. */
  parentId: string | null;
  /** When the app first saw the task running (ISO 8601). */
  since: string;
}

/** A session as returned by the REST API and pushed over the WebSocket. */
export interface SessionDto {
  /** ID of the session in this app (UUID). */
  id: string;
  /**
   * Claude Code session ID (UUID), used to resume the session. `null` until
   * Claude Code reported it for the first time.
   */
  sdkSessionId: string | null;
  title: string | null;
  /** Model requested for the session; `null` uses Claude Code's default. */
  model: string | null;
  /** Mode chosen for the session (see `permissionModeOverride`). */
  permissionMode: SessionPermissionMode;
  /**
   * Set while the session's Claude Code process runs in another mode than
   * `permissionMode` (only for `auto`); `null` otherwise, also while no
   * process runs. Absent from older servers.
   */
  permissionModeOverride?: PermissionModeOverride | null;
  status: SessionStatus;
  /** Set exactly when `status` is `waiting`. */
  waitingFor: SessionWaitingFor | null;
  /**
   * With `waitingFor: 'permission'`: what the pending approval requests
   * ask for (kind and count, no details), for the session list; `null`
   * otherwise. Absent from older servers.
   */
  pendingRequests?: PendingRequestSummary | null;
  /**
   * Background tasks of the session's Claude Code process that still run
   * (subagents, background commands, monitors, workflows; not watchers);
   * `0` without process. Absent from older servers.
   */
  backgroundTasks?: number;
  /**
   * All background tasks of the session's process that run now, including
   * ambient ones such as watchers (which `backgroundTasks` does not
   * count), in the order they started; empty without process. Absent from
   * older servers.
   */
  runningTasks?: BackgroundTaskDto[];
  /**
   * With `waitingFor: 'background'`: what Claude said it waits for (e.g.
   * "CI of PR #12"), when it did, else `Reviewing` while an independent
   * review runs, else the CI of its pull requests it waits for ("CI of
   * #12") or the CI after a merge autoclose waits for ("CI after merging
   * #12") unless background tasks are what it waits for; `null`
   * otherwise. Absent from older servers.
   */
  waitingReason?: string | null;
  /**
   * With `waitingFor: 'limit'`: when the app continues the session (ISO
   * 8601): the limit's reset plus a short margin, or, while the reset is
   * not known, when it asks for the limits again. `null` otherwise; absent
   * from older servers.
   */
  limitResumesAt?: string | null;
  /**
   * With `waitingFor: 'limit'`: `limitResumesAt` is the limit's known
   * reset (plus the margin), not only when the app looks again. Absent
   * from older servers.
   */
  limitResetKnown?: boolean;
  /**
   * Readable unique name, used for the session's directories and branches;
   * `null` for sessions created before session clones existed.
   */
  slug: string | null;
  /**
   * The first message while it has not been sent to Claude: during the
   * preparation, and afterwards if a setup script failed.
   */
  pendingMessage: string | null;
  /** Directories of the session in order; `role` marks the working one. */
  directories: SessionDirectoryDto[];
  /** Working directory: path of the directory with `role: 'main'`. */
  cwd: string;
  /** Paths of the other directories, in order. */
  additionalDirectories: string[];
  /** Last error message, e.g. why the session failed. */
  lastError: string | null;
  /**
   * Environment chosen when the session was created; `null` without (or
   * after it was deleted). Absent from older servers.
   */
  environment?: SessionEnvironmentDto | null;
  /**
   * Account the session works with (see `AccountDto`); `null`: the
   * default account. Absent from older servers.
   */
  accountId?: string | null;
  /** The agent engine the session runs with. Absent from older servers. */
  engine?: AgentEngineId;
  createdAt: string;
  updatedAt: string;
  /** Summed usage of all requests of the session. */
  usage: UsageTotals;
  /** Latest known context window usage; only while this server knows it. */
  context: ContextUsage | null;
  /** Pull requests of the session's clones, oldest first. */
  pullRequests: PullRequestDto[];
  /**
   * Autoclose (off by default): once a pull request of the session is
   * merged or closed and none is open any more, the session ends (after
   * the CI of the merge commit passed) and its clones are removed, except
   * clones with work that is not on GitHub.
   */
  autoclose: boolean;
  /**
   * When autoclose ended the session after its pull requests were merged
   * or closed. Clones still `ready` afterwards were kept because they hold
   * work that is not on GitHub (see `CloneLossReport`).
   */
  autoclosedAt: string | null;
  /**
   * Previews of the session's dev servers that are not stopped, oldest
   * first (see `PreviewDto`).
   */
  previews: PreviewDto[];
  /**
   * When the session was archived (hidden from the default list, ended,
   * history readable); `null` while it is not.
   */
  archivedAt: string | null;
  /**
   * Independent reviews: the session's settings and the review running
   * now (see `SessionReviewDto`). Absent from older servers.
   */
  review?: SessionReviewDto;
  /**
   * The Chrome browser the session's Claude Code used last, as far as its
   * tool calls showed it, with the account it used then (it counts only
   * for that account); `null` while unknown. Absent from older servers.
   */
  chromeBrowser?: SessionChromeBrowserDto | null;
  /**
   * The account the session's running Claude Code process uses (which may
   * still differ from `accountId` until a pending restart); `null` without
   * a process (then the session's effective account) and for other
   * engines. Absent from older servers.
   */
  chromeAccountId?: string | null;
}

/** A repository a new session works on. */
export interface SessionRepositoryRequest {
  repositoryId: string;
  /** Branch to start from; the repository's default branch if unset. */
  baseBranch?: string;
}

/**
 * Body of `POST /api/sessions`. A session works in a main repository (the
 * first entry of `repositories`, or `newProject`), plus any further
 * repositories; each gets its own clone on a new branch `claude/<slug>`.
 * Or, with `scratch`, in an empty directory of its own without git.
 */
export interface CreateSessionRequest {
  /**
   * First user message; sent once the session's directories are ready.
   * May be empty when images are attached.
   */
  prompt: string;
  /** Uploaded images (`POST /api/attachments`) for the first message. */
  attachmentIds?: string[];
  /** GitHub issues and pull requests referenced in the first message. */
  references?: MessageReferenceRequest[];
  title?: string;
  /** Model name or alias such as `sonnet`, `opus` or `haiku`. */
  model?: string;
  permissionMode?: SessionPermissionMode;
  /**
   * Repositories (and local projects) in order. Without `newProject` the
   * first one is the main repository (working directory).
   */
  repositories?: SessionRepositoryRequest[];
  /**
   * Create the local project `local/<name>` (a repository without remote)
   * and make it the main repository.
   */
  newProject?: { name: string };
  /** Work in an empty scratch directory without repository. */
  scratch?: boolean;
  /**
   * Environment of the session (variables, files, instructions, setup
   * script), fixed for its lifetime.
   */
  environmentId?: string;
  /** The agent engine; without it the default one (`DEFAULT_ENGINE`). */
  engine?: AgentEngineId;
  /** Account to work with; without it the default account (or the next
   * one in order whose limit is not exhausted). */
  accountId?: string;
}

/**
 * Response of `GET /api/sessions?archived=`, newest first: without
 * `archived` the sessions that are not archived, `archived=only` the
 * archived ones, `archived=include` all.
 */
export interface SessionListResponse {
  sessions: SessionDto[];
}

/** Which sessions `GET /api/sessions` lists. */
export type SessionListFilter = 'exclude' | 'only' | 'include';

/**
 * The session's working directory (`role: 'main'`; it can change with
 * `switch_directory`), else the first directory.
 */
export function workingDirectoryOf(session: {
  directories: SessionDirectoryDto[];
}): SessionDirectoryDto | undefined {
  return (
    session.directories.find((directory) => directory.role === 'main') ??
    session.directories[0]
  );
}

/**
 * Whether Claude works in a directory: those the session started with, and
 * added repositories once they are ready (not while they are prepared,
 * failed or held after a failed setup script).
 */
export function isActiveDirectory(
  directory: Pick<SessionDirectoryDto, 'addition'>,
): boolean {
  return !directory.addition || directory.addition.state === 'ready';
}

/**
 * A session can be resumed (sent a message) only while all its
 * directories exist and it is not archived; after its clones were cleaned
 * up its history stays readable. Repositories still being added (or whose
 * addition failed) do not stand in the way.
 */
export function canResume(
  session: Pick<SessionDto, 'directories' | 'archivedAt'>,
): boolean {
  return (
    session.archivedAt === null &&
    session.directories.every(
      (directory) =>
        !isActiveDirectory(directory) || directory.state === 'ready',
    )
  );
}
