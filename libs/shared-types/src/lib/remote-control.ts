import type { SessionEvent } from './session-events';

/**
 * Remote Control: Claude Code sessions running elsewhere (another machine,
 * a terminal) that the app's Claude accounts can reach through Anthropic's
 * servers. The app shows their output and sends them messages; it runs
 * and stores nothing of them. The interface behind it is not documented by
 * Anthropic, so the feature is off by default and may stop working.
 */

/** The switch on the Settings page (`GET`/`PATCH /api/remote-control/settings`). */
export interface RemoteControlSettings {
  enabled: boolean;
}

/**
 * - `needs-you`: waits for an approval or an answer (given on its machine
 *   or in the Claude app, not here);
 * - `running`: works on a turn;
 * - `ready`: waits for the next message;
 * - `offline`: its machine is not connected.
 */
export type RemoteSessionState = 'needs-you' | 'running' | 'ready' | 'offline';

/** A session reachable over Remote Control. */
export interface RemoteSessionDto {
  /** Anthropic's ID of the session (`cse_…`). */
  id: string;
  /** The app's account it was found with. */
  accountId: string;
  title: string | null;
  state: RemoteSessionState;
  /** What it did or waits for, in Claude's words. */
  statusLine: string | null;
  /** With `needs-you`: what it wants to do. */
  pendingAction: string | null;
  model: string | null;
  context: { usedTokens: number; maxTokens: number } | null;
  /** `owner/name` of its repository. */
  repository: string | null;
  branch: string | null;
  /** The session on claude.ai. */
  url: string;
  /** Last activity (ISO 8601). */
  updatedAt: string;
}

/**
 * Why an account's sessions cannot be read:
 * - `login`: no (valid) claude.ai login, or one without the needed right;
 * - `refused`: Anthropic refused the request;
 * - `unreachable`: no answer (network, rate limit, server error);
 * - `unsupported`: an answer the app does not understand.
 */
export type RemoteControlProblem =
  | 'login'
  | 'refused'
  | 'unreachable'
  | 'unsupported';

export interface RemoteControlAccountProblem {
  accountId: string;
  accountName: string;
  problem: RemoteControlProblem;
  message: string;
}

/** Response of `GET /api/remote-control/sessions`. */
export interface RemoteSessionsResponse {
  enabled: boolean;
  /** The connected sessions of all Claude accounts, newest activity first. */
  sessions: RemoteSessionDto[];
  /** Accounts whose sessions could not be read. */
  problems: RemoteControlAccountProblem[];
}

/** Longest message to a remote session. */
export const MAX_REMOTE_MESSAGE_LENGTH = 100_000;

/**
 * Body of `POST /api/remote-control/accounts/:accountId/sessions/:id/messages`.
 * The message comes back as a `user.message` event with the same ID.
 */
export interface SendRemoteMessageRequest {
  /** Client-generated ID (UUID). */
  id: string;
  text: string;
}

/** Response of `GET …/sessions/:id/events?before=<cursor>`: older events. */
export interface RemoteEventsPage {
  /** Oldest first. */
  events: SessionEvent[];
  /** Cursor of the page before; `null` at the start of the session. */
  before: string | null;
}

/** The app's connection to a remote session's live events. */
export type RemoteConnection = 'live' | 'reconnecting' | 'ended';

/** Answer to `remote.subscribe`, and again when events were lost. */
export interface RemoteHistoryMessage extends RemoteEventsPage {
  type: 'remote.history';
  accountId: string;
  sessionId: string;
  session: RemoteSessionDto;
  connection: RemoteConnection;
}

/** A live event of a subscribed remote session. */
export interface RemoteEventMessage {
  type: 'remote.event';
  accountId: string;
  sessionId: string;
  event: SessionEvent;
}

/** A subscribed remote session, or the connection to it, changed. */
export interface RemoteStateMessage {
  type: 'remote.state';
  accountId: string;
  sessionId: string;
  session: RemoteSessionDto;
  connection: RemoteConnection;
  /** Why it is not `live`. */
  message: string | null;
}

/** Receive the latest history and the live events of a remote session. */
export interface RemoteSubscribeMessage {
  type: 'remote.subscribe';
  accountId: string;
  sessionId: string;
  requestId?: string;
}

export interface RemoteUnsubscribeMessage {
  type: 'remote.unsubscribe';
  accountId: string;
  sessionId: string;
  requestId?: string;
}
