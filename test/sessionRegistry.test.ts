import { describe, expect, it } from 'vitest';

import {
  SessionRegistry,
  createWorkspaceKey
} from '../src/services/sessionRegistry.js';
import type { AgentSessionRecord } from '../src/domain/session.js';

class MemoryState {
  private values = new Map<string, unknown>();

  get<T>(key: string, defaultValue: T): T {
    return (this.values.get(key) as T | undefined) ?? defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}

function makeSession(id: string): Omit<AgentSessionRecord, 'workspaceKey'> {
  return {
    id,
    profileId: 'codex',
    profileLabel: 'Codex',
    provider: 'codex',
    model: 'gpt-5.5',
    context: 'workspace',
    workspaceFolderUri: 'file:///repo',
    cwd: '/repo',
    remoteName: undefined,
    terminalName: `Agent: Codex gpt-5.5 [${id}]`,
    createdAt: '2026-06-04T00:00:00.000Z',
    updatedAt: '2026-06-04T00:00:00.000Z',
    status: 'running'
  };
}

describe('session registry', () => {
  it('creates different workspace keys for local and remote workspaces', () => {
    expect(createWorkspaceKey('file:///repo', undefined)).not.toEqual(
      createWorkspaceKey('file:///repo', 'ssh-remote')
    );
  });

  it('persists sessions and filters them by current workspace key', async () => {
    const state = new MemoryState();
    const local = new SessionRegistry(state, 'local-key');
    const remote = new SessionRegistry(state, 'remote-key');

    await local.upsert(makeSession('local-session'));
    await remote.upsert(makeSession('remote-session'));

    expect(local.list().map((session) => session.id)).toEqual(['local-session']);
    expect(remote.list().map((session) => session.id)).toEqual(['remote-session']);
  });

  it('removes one workspace session without deleting sessions from another workspace', async () => {
    const state = new MemoryState();
    const local = new SessionRegistry(state, 'local-key');
    const remote = new SessionRegistry(state, 'remote-key');

    await local.upsert(makeSession('local-session'));
    await remote.upsert(makeSession('remote-session'));
    await local.remove('local-session');

    expect(local.list()).toEqual([]);
    expect(remote.list().map((session) => session.id)).toEqual(['remote-session']);
  });
});
