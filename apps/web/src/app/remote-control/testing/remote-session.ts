import type { HttpTestingController } from '@angular/common/http/testing';
import type {
  RemoteSessionDto,
  RemoteSessionsResponse,
} from '@claude-remote-manager/shared-types';

export function remoteSession(
  overrides: Partial<RemoteSessionDto> = {},
): RemoteSessionDto {
  return {
    id: 'cse_01Fake',
    accountId: 'main',
    title: 'Game server',
    state: 'ready',
    statusLine: 'Waits for the next step',
    pendingAction: null,
    model: 'claude-opus-5-6',
    context: { usedTokens: 1000, maxTokens: 200_000 },
    repository: 'acme/game',
    branch: 'main',
    url: 'https://claude.ai/code/session_01Fake',
    updatedAt: '2026-12-29T18:51:49.757Z',
    ...overrides,
  };
}

/** Answers the session list's question for remote sessions. */
export function flushRemoteSessions(
  http: HttpTestingController,
  response: RemoteSessionsResponse = {
    enabled: false,
    sessions: [],
    problems: [],
  },
): void {
  http.expectOne('/api/remote-control/sessions').flush(response);
}
