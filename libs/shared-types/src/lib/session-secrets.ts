/**
 * Secrets that belong to one session: values the user gave it on request
 * (the app tool `request_secret`) and secret values the agent handed over
 * to the user (`hand_over_secret`). They go with the session. The values
 * are never part of events or of these types; only a value the agent handed
 * over can be fetched, on the user's click (`SessionSecretValue`).
 */

/** `user`: the user entered it; `agent`: the agent handed it over. */
export type SessionSecretOrigin = 'user' | 'agent';

/** A secret of a session as the UI sees it: never with its value. */
export interface SessionSecretDto {
  id: string;
  /** Like a shell variable (`SECRET_NAME_PATTERN`). */
  name: string;
  description: string | null;
  origin: SessionSecretOrigin;
  /** Name of the file the agent handed over; `null` for entered values. */
  fileName: string | null;
  /** Not text (e.g. a keystore): can only be downloaded. */
  binary: boolean;
  /** Length in characters, for binary content in bytes. */
  length: number;
  createdAt: string;
  /** When the user first fetched the value (`agent` only). */
  retrievedAt: string | null;
  /** Name of the app-wide secret it was kept as; `null` if it was not. */
  keptAs: string | null;
}

/**
 * Answer of `POST /api/sessions/:id/secrets/:secretId/value`: the value of
 * a secret the agent handed over.
 */
export interface SessionSecretValue {
  /** The text, or the content in Base64 for binary secrets. */
  value: string;
  encoding: 'utf8' | 'base64';
}

/**
 * A handed over text as it is copied or kept as an app-wide secret: a single
 * line without the line break most commands end their output with, which
 * would make a pasted password or token wrong. Texts of several lines (e.g.
 * a PEM key) stay as they are, as does the file (download, `read_secret`).
 */
export function secretTextToCopy(text: string): string {
  const line = text.replace(/\r?\n$/, '');
  return line === '' || /[\r\n]/.test(line) ? text : line;
}

/** Body of `POST /api/sessions/:id/secret-requests/:requestId`. */
export interface ProvideSecretRequest {
  value: string;
}

/**
 * Body of `POST /api/sessions/:id/secrets/:secretId/keep`: stores the
 * value as an app-wide secret too.
 */
export interface KeepSessionSecretRequest {
  name: string;
  description?: string | null;
}

/** A `request_secret` call as its card shows it. */
export interface SecretRequestCall {
  name: string;
  /** What the value is, in the agent's words. */
  description: string | null;
  /** Why the agent asks. */
  reason: string | null;
  /** The session has a value of that name, which a new one replaces. */
  replaces: boolean;
}
