export type SessionStatus =
  | 'starting'
  | 'running'
  | 'ready'
  | 'waiting'
  | 'reconnecting'
  | 'exited'
  | 'stale'
  | 'stopping';

export interface AgentSessionRecord {
  id: string;
  profileId: string;
  profileLabel: string;
  provider: string;
  model: string;
  context: string;
  workspaceKey: string;
  workspaceFolderUri: string;
  cwd: string;
  remoteName: string | undefined;
  terminalName: string;
  commandLine?: string;
  lastOutput?: string;
  terminalPid?: number;
  createdAt: string;
  updatedAt: string;
  status: SessionStatus;
  hasUnread?: boolean;
  exitCode?: number;
  exitReason?: string;
}

export function isActiveStatus(status: SessionStatus): boolean {
  return status === 'starting'
    || status === 'running'
    || status === 'ready'
    || status === 'waiting'
    || status === 'reconnecting'
    || status === 'stopping';
}
