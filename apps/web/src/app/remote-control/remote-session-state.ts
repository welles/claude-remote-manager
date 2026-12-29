import type { RemoteSessionState } from '@claude-remote-manager/shared-types';
import type { StatusKind } from '../ui/status-badge';

/** The look of a remote session's state (as the app's own sessions). */
export const REMOTE_STATE_KIND: Record<RemoteSessionState, StatusKind> = {
  'needs-you': 'attention',
  running: 'running',
  ready: 'idle',
  offline: 'done',
};

export const REMOTE_STATE_LABEL: Record<RemoteSessionState, string> = {
  'needs-you': 'Needs approval',
  running: 'Running',
  ready: 'Ready',
  offline: 'Offline',
};
