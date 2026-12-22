import type { SessionSecretDto } from '@claude-remote-manager/shared-types';

/** A secret the agent handed over, as the server sends it, for tests. */
export const sessionSecret = (
  overrides: Partial<SessionSecretDto> = {},
): SessionSecretDto => ({
  id: 'x1',
  name: 'SIGNING_KEY',
  description: 'Signs releases',
  origin: 'agent',
  fileName: 'signing.pem',
  binary: false,
  length: 42,
  createdAt: '2026-01-01T10:00:00.000Z',
  retrievedAt: null,
  keptAs: null,
  ...overrides,
});
