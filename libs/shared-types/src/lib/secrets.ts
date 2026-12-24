/**
 * Secrets: values sessions get only on request and with the user's
 * approval (the app tool `read_secret`), as a file whose path Claude gets;
 * the value itself never reaches Claude's context or the UI.
 */

/** Pattern of secret names, as shell variables (Claude may export them). */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_SECRET_NAME_LENGTH = 100;
export const MAX_SECRET_DESCRIPTION_LENGTH = 500;
/** A single line or a whole file (an SSH key, a kubeconfig). */
export const MAX_SECRET_VALUE_LENGTH = 256 * 1024;
export const MAX_SECRETS = 200;

/** Secret values shorter than this are not masked in the conversation. */
export const MIN_MASKED_SECRET_LENGTH = 6;

/** Why a name cannot be a secret's, or `null` if it can. */
export function secretNameProblem(name: string): string | null {
  if (!name) {
    return 'A name is required';
  }
  if (name.length > MAX_SECRET_NAME_LENGTH) {
    return `At most ${MAX_SECRET_NAME_LENGTH} characters`;
  }
  return SECRET_NAME_PATTERN.test(name)
    ? null
    : 'Use letters, digits and _, not starting with a digit';
}

/** A session that received a secret. */
export interface SecretSessionDto {
  id: string;
  title: string | null;
  archived: boolean;
}

/** A secret as the UI sees it: never with its value. */
export interface SecretDto {
  id: string;
  name: string;
  description: string | null;
  /** Length of the value in characters. */
  length: number;
  /**
   * Sessions that received it: it can be deleted once all are archived
   * (its value is then removed from their history).
   */
  sessions: SecretSessionDto[];
  createdAt: string;
  updatedAt: string;
}

/** Response of `GET /api/secrets`, by name. */
export interface SecretListResponse {
  secrets: SecretDto[];
}

/**
 * Body of `POST /api/secrets` (`value` required) and `PUT /api/secrets/:id`
 * (`value` left out: the stored one stays).
 */
export interface SaveSecretRequest {
  name: string;
  description?: string | null;
  value?: string;
}

/** A `read_secret` call as its approval shows it. */
export interface SecretReadCall {
  name: string;
  /** The secret's description; `null` without. */
  description: string | null;
  /** Why Claude asks. */
  reason: string | null;
}
