import type { RemoteControlProblem } from '@claude-remote-manager/shared-types';

/** Why something about Remote Control did not work, for the user. */
export class RemoteControlError extends Error {
  constructor(
    readonly problem: RemoteControlProblem,
    message: string,
    /** HTTP status of Anthropic's answer, if there was one. */
    readonly status: number | null = null,
  ) {
    super(message);
  }
}
