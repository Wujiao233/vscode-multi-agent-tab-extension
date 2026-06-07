import type { AgentSessionRecord, SessionStatus } from '../domain/session.js';

const STORAGE_KEY = 'multiAgentSessions.sessions';

export interface MementoLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export function createWorkspaceKey(
  workspaceIdentity: string,
  remoteName: string | undefined
): string {
  return `${remoteName ?? 'local'}:${workspaceIdentity}`;
}

export class SessionRegistry {
  constructor(
    private readonly state: MementoLike,
    private readonly workspaceKey: string
  ) {}

  list(): AgentSessionRecord[] {
    return this.readAll().filter((session) => session.workspaceKey === this.workspaceKey);
  }

  get(id: string): AgentSessionRecord | undefined {
    return this.list().find((session) => session.id === id);
  }

  async upsert(
    session: Omit<AgentSessionRecord, 'workspaceKey'> | AgentSessionRecord
  ): Promise<AgentSessionRecord> {
    const current = this.get(session.id);
    const next: AgentSessionRecord = {
      ...session,
      workspaceKey: this.workspaceKey,
      hasUnread: resolveUnreadState(current, session)
    };
    const retained = this.readAll().filter((existing) => (
      existing.workspaceKey !== this.workspaceKey || existing.id !== next.id
    ));
    await this.writeAll([...retained, next]);
    return next;
  }

  async updateStatus(
    id: string,
    status: SessionStatus,
    values: Partial<Pick<AgentSessionRecord, 'updatedAt' | 'exitCode' | 'exitReason'>> = {}
  ): Promise<AgentSessionRecord | undefined> {
    const current = this.get(id);
    if (!current) {
      return undefined;
    }

    return this.upsert({
      ...current,
      ...values,
      status
    });
  }

  async markRead(id: string): Promise<AgentSessionRecord | undefined> {
    const current = this.get(id);
    if (!current) {
      return undefined;
    }
    if (!current.hasUnread) {
      return current;
    }

    return this.upsert({
      ...current,
      hasUnread: false
    });
  }

  async remove(id: string): Promise<void> {
    const retained = this.readAll().filter((session) => (
      session.workspaceKey !== this.workspaceKey || session.id !== id
    ));
    await this.writeAll(retained);
  }

  private readAll(): AgentSessionRecord[] {
    const sessions = this.state.get<AgentSessionRecord[]>(STORAGE_KEY, []);
    return Array.isArray(sessions) ? sessions : [];
  }

  private async writeAll(sessions: AgentSessionRecord[]): Promise<void> {
    await this.state.update(STORAGE_KEY, sessions);
  }
}

function resolveUnreadState(
  current: AgentSessionRecord | undefined,
  next: Omit<AgentSessionRecord, 'workspaceKey'> | AgentSessionRecord
): boolean | undefined {
  if (current?.status === 'running' && (next.status === 'ready' || next.status === 'waiting')) {
    return true;
  }
  if (next.status === 'running') {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(next, 'hasUnread')) {
    return next.hasUnread;
  }
  return current?.hasUnread;
}
