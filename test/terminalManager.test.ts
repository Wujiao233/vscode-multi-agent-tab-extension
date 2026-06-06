import { describe, expect, it } from 'vitest';

import type { AgentProfileDefinition } from '../src/services/agentDefinitions.js';
import { SessionRegistry } from '../src/services/sessionRegistry.js';
import {
  TerminalManager,
  type ManagedTerminal,
  type TerminalApi,
  type TerminalOptions
} from '../src/services/terminalManager.js';
import type {
  PtyProcess,
  PtyProcessExit,
  PtySpawnFactory,
  PtySpawnOptions
} from '../src/services/agentPseudoterminal.js';

class MemoryState {
  private values = new Map<string, unknown>();

  get<T>(key: string, defaultValue: T): T {
    return (this.values.get(key) as T | undefined) ?? defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}

class FakeTerminal implements ManagedTerminal {
  public readonly name: string;
  public readonly creationOptions: TerminalOptions;
  public processId: Promise<number | undefined> | undefined;
  public exitStatus: { code: number | undefined; reason?: string } | undefined;
  public shown = false;
  public readonly showCalls: Array<{ preserveFocus?: boolean }> = [];
  public sentText: Array<{ text: string; shouldExecute?: boolean }> = [];

  constructor(options: TerminalOptions, processId?: number) {
    this.name = options.name;
    this.creationOptions = options;
    if (processId !== undefined) {
      this.processId = Promise.resolve(processId);
    }
  }

  show(preserveFocus?: boolean): void {
    this.shown = true;
    this.showCalls.push({ preserveFocus });
  }

  sendText(text: string, shouldExecute?: boolean): void {
    this.sentText.push({ text, shouldExecute });
  }

  dispose(): void {
    this.exitStatus = { code: undefined, reason: 'Extension' };
  }
}

class FakePtyProcess implements PtyProcess {
  public readonly writes: string[] = [];
  public readonly resizes: Array<{ columns: number; rows: number }> = [];
  public killed = false;
  private readonly dataListeners: Array<(data: string) => void> = [];
  private readonly exitListeners: Array<(exit: PtyProcessExit) => void> = [];

  onData(listener: (data: string) => void) {
    this.dataListeners.push(listener);
    return { dispose: () => undefined };
  }

  onExit(listener: (exit: PtyProcessExit) => void) {
    this.exitListeners.push(listener);
    return { dispose: () => undefined };
  }

  write(data: string): void {
    this.writes.push(data);
  }

  resize(columns: number, rows: number): void {
    this.resizes.push({ columns, rows });
  }

  kill(): void {
    this.killed = true;
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  emitExit(exit: PtyProcessExit): void {
    for (const listener of this.exitListeners) {
      listener(exit);
    }
  }
}

class FakeTerminalApi implements TerminalApi {
  public readonly terminals: FakeTerminal[] = [];

  createTerminal(options: TerminalOptions): ManagedTerminal {
    const terminal = new FakeTerminal(options);
    this.terminals.push(terminal);
    return terminal;
  }
}

class FakeProcessInspector {
  public readonly descendantsByRootPid = new Map<number, Array<{
    pid: number;
    parentPid?: number;
    commandLine: string;
    cwd?: string;
  }>>();
  public readonly cwdByPid = new Map<number, string>();

  async listDescendantProcesses(rootPid: number) {
    return this.descendantsByRootPid.get(rootPid) ?? [];
  }

  async readProcessCwd(pid: number): Promise<string | undefined> {
    return this.cwdByPid.get(pid);
  }
}

const codex: AgentProfileDefinition = {
  id: 'codex',
  label: 'Codex',
  provider: 'codex',
  commandLine: 'codex',
  model: 'gpt-5.5',
  context: 'workspace',
  env: {},
  icon: 'codex'
};

async function waitForCondition(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for test condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('terminal manager', () => {
  it('starts a profile in a terminal editor tab and persists session metadata', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const ptyFactory: PtySpawnFactory = (executable, args, options) => {
      spawns.push({ executable, args, options });
      return ptyProcess;
    };
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:00.000Z',
      idFactory: () => 'session-1',
      ptyFactory,
      useTmuxPersistence: true
    });

    const session = await manager.startSession(codex, { cwd: '/repo' });
    expect(terminalApi.terminals[0].creationOptions).toMatchObject({
      location: 'editor',
      cwd: '/repo'
    });
    expect(terminalApi.terminals[0].creationOptions.pty).toBeDefined();
    expect(terminalApi.terminals[0].creationOptions.shellPath).toBeUndefined();
    expect(terminalApi.terminals[0].creationOptions.shellArgs).toBeUndefined();
    expect(terminalApi.terminals[0].creationOptions.env).toMatchObject({
      MULTI_AGENT_SESSION_ID: 'session-1',
      MULTI_AGENT_PROVIDER: 'codex',
      MULTI_AGENT_MODEL: 'gpt-5.5'
    });
    expect(terminalApi.terminals[0].shown).toBe(true);
    expect(terminalApi.terminals[0].showCalls).toEqual([{ preserveFocus: false }]);
    expect(terminalApi.terminals[0].sentText).toEqual([]);
    expect(registry.get('session-1')).toMatchObject({
      id: 'session-1',
      status: 'running',
      profileLabel: 'Codex',
      lastOutput: 'Starting Codex',
      remoteName: 'ssh-remote'
    });
    expect(session.status).toBe('running');
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('exec tmux attach-session -t multi-agent-session-1')
      ]
    });
    expect(spawns[0]?.args[1]).toContain('tmux set-option -t multi-agent-session-1 -q mouse off');
    expect(spawns[0]?.args[1]).toContain('tmux set-option -t multi-agent-session-1 -q history-limit 100000');
    expect(spawns[0]?.args[1]).toContain('codex --no-alt-screen');
  });

  it('starts custom profiles through the owned pseudoterminal command line', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:00.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return ptyProcess;
      }
    });

    await manager.startSession({
      ...codex,
      id: 'codex-auto',
      label: 'Codex(Auto)',
      commandLine: 'codex --allow-all --profile "Full Auto"',
      context: 'full-auto'
    }, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    expect(spawns[0].args[1]).toContain('codex --no-alt-screen --allow-all --profile "Full Auto"');
    expect(spawns[0].args[1]).toContain('tmux set-option -t multi-agent-session-1 -q mouse off');
    expect(terminalApi.terminals[0].creationOptions.pty).toBeDefined();
    expect(terminalApi.terminals[0].creationOptions.shellPath).toBeUndefined();
    expect(terminalApi.terminals[0].creationOptions.shellArgs).toBeUndefined();
    expect(terminalApi.terminals[0].sentText).toEqual([]);
  });

  it('does not add duplicate Codex inline scrollback flags', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:00.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return ptyProcess;
      }
    });

    await manager.startSession({
      ...codex,
      commandLine: 'codex --no-alt-screen --model gpt-5.5'
    }, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    const script = spawns[0].args[1];
    expect(script.match(/--no-alt-screen/g)).toHaveLength(1);
    expect(script).toContain('codex --no-alt-screen --model gpt-5.5');
  });

  it('does not add Codex inline scrollback flags to Claude sessions', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:00.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return ptyProcess;
      }
    });

    await manager.startSession({
      ...codex,
      id: 'claude',
      label: 'Claude',
      provider: 'claude',
      commandLine: 'claude',
      icon: 'claude'
    }, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    expect(spawns[0].args[1]).toContain('claude');
    expect(spawns[0].args[1]).not.toContain('--no-alt-screen');
  });

  it('relinks saved sessions to restored terminals after reload', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'session-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'gpt-5.5',
      context: 'workspace',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Agent: Codex gpt-5.5 [session-1]',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    terminalApi.createTerminal({
      name: 'Agent: Codex gpt-5.5 [session-1]',
      location: 'editor',
      env: { MULTI_AGENT_SESSION_ID: 'session-1' }
    });

    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true
    });

    await manager.reconcileOnActivate();
    await manager.openSession('session-1');

    expect(registry.get('session-1')).toMatchObject({
      status: 'running',
      updatedAt: '2026-06-04T00:00:01.000Z'
    });
    expect(terminalApi.terminals[0].shown).toBe(true);
  });

  it('keeps saved direct agent sessions during reload when VS Code has not restored terminals yet', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'session-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'gpt-5.5',
      context: 'workspace',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: undefined,
      terminalName: 'Agent: Codex gpt-5.5 [session-1]',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'running'
    });
    const manager = new TerminalManager({
      registry,
      terminalApi: new FakeTerminalApi(),
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: false
    });

    await manager.reconcileOnActivate();

    expect(registry.get('session-1')).toMatchObject({
      id: 'session-1',
      status: 'reconnecting',
      updatedAt: '2026-06-04T00:00:01.000Z'
    });
  });

  it('attaches a delayed restored direct agent terminal instead of recreating the command', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'session-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'gpt-5.5',
      context: 'workspace',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Agent: Codex gpt-5.5 [session-1]',
      commandLine: 'codex',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return new FakePtyProcess();
      },
      tmuxSessionExists: () => false
    });

    await manager.reconcileOnActivate();
    terminalApi.createTerminal({
      name: 'Agent: Codex gpt-5.5 [session-1]',
      location: 'editor',
      env: { MULTI_AGENT_SESSION_ID: 'session-1' }
    });
    const opened = await manager.openSession('session-1');

    expect(opened).toBe(true);
    expect(registry.get('session-1')).toMatchObject({
      status: 'running',
      updatedAt: '2026-06-04T00:00:01.000Z'
    });
    expect(terminalApi.terminals).toHaveLength(1);
    expect(terminalApi.terminals[0].shown).toBe(true);
    expect(spawns).toEqual([]);
  });

  it('does not rerun saved direct agent command lines when no terminal or tmux session exists', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'session-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'gpt-5.5',
      context: 'workspace',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Agent: Codex gpt-5.5 [session-1]',
      commandLine: 'codex',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return new FakePtyProcess();
      },
      tmuxSessionExists: () => false
    });

    await manager.reconcileOnActivate();
    const opened = await manager.openSession('session-1');

    expect(opened).toBe(false);
    expect(registry.get('session-1')).toBeUndefined();
    expect(terminalApi.terminals).toEqual([]);
    expect(spawns).toEqual([]);
  });

  it('reattaches a reconnecting direct agent to its existing tmux session', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'session-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'gpt-5.5',
      context: 'workspace',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Agent: Codex gpt-5.5 [session-1]',
      commandLine: 'codex',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return new FakePtyProcess();
      },
      tmuxSessionExists: () => true
    });

    const opened = await manager.openSession('session-1');

    expect(opened).toBe(true);
    expect(registry.get('session-1')).toMatchObject({ status: 'running' });
    expect(terminalApi.terminals).toHaveLength(1);
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('exec tmux attach-session -t multi-agent-session-1')
      ]
    });
    expect(spawns[0]?.args[1]).toContain('tmux has-session -t multi-agent-session-1');
    expect(spawns[0]?.args[1]).toContain('tmux new-session -d -s multi-agent-session-1');
  });

  it('keeps direct agent sessions as tmux-backed pseudoterminals with command output tracking', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return new FakePtyProcess();
      },
      tmuxSessionExists: () => true
    });

    await manager.startSession(codex, { cwd: '/repo' });

    expect(terminalApi.terminals).toHaveLength(1);
    expect(terminalApi.terminals[0].creationOptions.pty).toBeDefined();
    expect(terminalApi.terminals[0].creationOptions.shellPath).toBeUndefined();
    expect(terminalApi.terminals[0].creationOptions.shellArgs).toBeUndefined();
    expect(terminalApi.terminals[0].sentText).toEqual([]);
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('exec tmux attach-session -t multi-agent-session-1')
      ]
    });
    expect(spawns[0]?.args[1]).toContain('tmux set-option -t multi-agent-session-1 -q status off');
    expect(spawns[0]?.args[1]).toContain('tmux set-option -t multi-agent-session-1 -q mouse off');
    expect(registry.get('session-1')).toMatchObject({
      status: 'running'
    });
  });

  it('keeps direct agent sessions reconnecting when the terminal client closes but tmux is alive', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const killedSessions: string[] = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      ptyFactory: () => ptyProcess,
      tmuxSessionExists: () => true,
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      }
    });

    await manager.startSession(codex, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    await manager.handleTerminalClosed(terminalApi.terminals[0]);

    expect(registry.get('session-1')).toMatchObject({
      status: 'reconnecting'
    });
    expect(ptyProcess.killed).toBe(true);
    expect(killedSessions).toEqual([]);
  });

  it('removes direct agent sessions when the terminal closes and tmux is gone', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      ptyFactory: () => new FakePtyProcess(),
      tmuxSessionExists: () => false
    });

    await manager.startSession(codex, { cwd: '/repo' });

    await manager.handleTerminalClosed(terminalApi.terminals[0]);

    expect(registry.get('session-1')).toBeUndefined();
  });

  it('disposes exited direct agent terminals and removes their left-list item', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: false
    });
    await manager.startSession(codex, { cwd: '/repo' });

    terminalApi.terminals[0].exitStatus = { code: 0, reason: 'Process' };
    await manager.handleTerminalStateChanged(terminalApi.terminals[0]);

    expect(registry.get('session-1')).toBeUndefined();
    expect(terminalApi.terminals[0].exitStatus).toEqual({ code: undefined, reason: 'Extension' });
  });

  it('marks exited direct agent terminals reconnecting when tmux is still alive', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      tmuxSessionExists: () => true
    });
    await manager.startSession(codex, { cwd: '/repo' });

    terminalApi.terminals[0].exitStatus = { code: 0, reason: 'Process' };
    await manager.handleTerminalStateChanged(terminalApi.terminals[0]);

    expect(registry.get('session-1')).toMatchObject({
      status: 'reconnecting'
    });
  });

  it('opens an existing ready Codex session without forcing a transient running state', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: false
    });
    await manager.startSession(codex, { cwd: '/repo' });
    await manager.recordTerminalOutput('session-1', 'Ready');

    const opened = await manager.openSession('session-1');

    expect(opened).toBe(true);
    expect(registry.get('session-1')).toMatchObject({
      status: 'ready',
      lastOutput: 'Starting Codex'
    });
    expect(terminalApi.terminals[0].shown).toBe(true);
  });

  it('starts extension-created plain terminals as owned shell PTYs', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return ptyProcess;
      }
    });

    await manager.startTerminalSession({ cwd: '/repo' });

    expect(terminalApi.terminals[0].creationOptions.pty).toBeDefined();
    expect(terminalApi.terminals[0].creationOptions.shellPath).toBeUndefined();
    expect(terminalApi.terminals[0].creationOptions.shellArgs).toBeUndefined();
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    expect(spawns[0].options).toMatchObject({
      cwd: '/repo',
      cols: 100,
      rows: 30
    });
  });

  it('starts extension-created plain terminals through tmux when persistence is enabled', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return new FakePtyProcess();
      }
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('exec tmux attach-session -t multi-agent-terminal-1')
      ]
    });
    expect(spawns[0]?.args[1]).toContain('tmux new-session -d -s multi-agent-terminal-1');
  });

  it('keeps extension-created terminal agent commands reconnecting when tmux is alive', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const killedSessions: string[] = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: true,
      ptyFactory: () => ptyProcess,
      tmuxSessionExists: () => true,
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      }
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    await manager.handleTerminalClosed(terminalApi.terminals[0]);

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'reconnecting'
    });
    expect(ptyProcess.killed).toBe(true);
    expect(killedSessions).toEqual([]);
  });

  it('reattaches a reconnecting extension-created Codex terminal to its tmux shell', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'default',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Terminal [terminal-1]',
      commandLine: 'codex',
      lastOutput: 'Ready',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return new FakePtyProcess();
      },
      tmuxSessionExists: () => true
    });

    const opened = await manager.openSession('terminal-1');

    expect(opened).toBe(true);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
    expect(terminalApi.terminals).toHaveLength(1);
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('exec tmux attach-session -t multi-agent-terminal-1')
      ]
    });
    expect(spawns[0]?.args[1]).toContain('tmux has-session -t multi-agent-terminal-1');
  });

  it('resets reconnecting extension-created Codex terminals when their tmux shell is gone', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'default',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Terminal [terminal-1]',
      commandLine: 'codex',
      lastOutput: 'Ready',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return new FakePtyProcess();
      },
      tmuxSessionExists: () => false
    });

    const opened = await manager.openSession('terminal-1');

    expect(opened).toBe(true);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      commandLine: undefined,
      status: 'ready',
      lastOutput: 'Shell ready'
    });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('tmux new-session -d -s multi-agent-terminal-1')
      ]
    });
  });

  it('ignores VS Code shell integration source commands before detecting Codex in managed terminals', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });
    const sourceCommand = 'source "$(code --locate-shell-integration-path bash)"';

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.(`${sourceCommand}\r`);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      commandLine: undefined,
      status: 'ready'
    });

    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
  });

  it('ignores xterm protocol responses before detecting Codex in managed terminals', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('\u001b[>0;276;0c\u001bP>|xterm.js(6.1.0)\u001b\\');
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
    expect(ptyProcess.writes).toEqual([
      '\u001b[>0;276;0c\u001bP>|xterm.js(6.1.0)\u001b\\',
      'codex\r'
    ]);
  });

  it('detects Codex after a prior managed shell command never emits an end marker', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('echo ok\r');
    await waitForCondition(() => registry.get('terminal-1')?.lastOutput === 'Running echo ok');
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
  });

  it('detects Codex after an incomplete xterm protocol response in managed terminals', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('\u001bP>|xterm.js(6.1.0)');
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
  });

  it('does not reset active Codex when prompt input is submitted in managed terminals', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('please inspect this repo\r');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
  });

  it('detects Codex cwd from a managed shell command that changes directory before launching it', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('cd /repo/packages/app && codex --model gpt-5.5\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      model: 'gpt-5.5',
      cwd: '/repo/packages/app',
      commandLine: 'cd /repo/packages/app && codex --model gpt-5.5',
      status: 'running'
    });
  });

  it('does not restore stale shell integration source commands as active managed terminal commands', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const sourceCommand = 'source';
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'terminal',
      profileLabel: 'source',
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Terminal [terminal-1]',
      commandLine: sourceCommand,
      lastOutput: `Running ${sourceCommand}`,
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      ptyFactory: () => ptyProcess,
      tmuxSessionExists: () => true
    });

    const opened = await manager.openSession('terminal-1');
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    expect(opened).toBe(true);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
  });

  it('does not restore stale xterm protocol fragments as active managed terminal commands', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const protocolFragment = '[>0;276;0cP>|xterm.js(6.1.0)';
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'terminal',
      profileLabel: protocolFragment,
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Terminal [terminal-1]',
      commandLine: protocolFragment,
      lastOutput: `Running ${protocolFragment}`,
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      ptyFactory: () => ptyProcess,
      tmuxSessionExists: () => true
    });

    const opened = await manager.openSession('terminal-1');
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');

    expect(opened).toBe(true);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex',
      status: 'running'
    });
  });

  it('kills reconnecting extension-created terminal tmux sessions when the left-list item is closed', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'default',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: 'ssh-remote',
      terminalName: 'Terminal [terminal-1]',
      commandLine: 'codex',
      lastOutput: 'Reconnecting',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const killedSessions: string[] = [];
    const manager = new TerminalManager({
      registry,
      terminalApi: new FakeTerminalApi(),
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      }
    });

    await manager.removeSession('terminal-1');

    expect(registry.get('terminal-1')).toBeUndefined();
    expect(killedSessions).toEqual(['multi-agent-terminal-1']);
  });

  it('updates extension-created terminal command output and exit code from the owned shell PTY', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('npm test\r');
    await waitForCondition(() => registry.get('terminal-1')?.lastOutput === 'Running npm test');
    ptyProcess.emitData('npm test\r\ntest failed\r\n');
    ptyProcess.emitData('\u001b]633;MultiAgentEnd;1;/repo\u0007$ ');
    await waitForCondition(() => registry.get('terminal-1')?.status === 'ready');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      commandLine: undefined,
      status: 'ready',
      lastOutput: 'test failed · exit 1',
      exitCode: 1
    });
  });

  it('resets an extension-created terminal back to Terminal when Codex exits in the owned shell PTY', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: true,
      ptyFactory: () => ptyProcess,
      tmuxSessionExists: () => true
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex\r');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'codex');
    ptyProcess.emitData('Codex final answer\r\n');
    ptyProcess.emitData('\u001b]633;MultiAgentEnd;0;/repo\u0007$ ');
    await waitForCondition(() => registry.get('terminal-1')?.provider === 'terminal');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      model: 'shell',
      commandLine: undefined,
      status: 'ready',
      lastOutput: 'Codex final answer · exit 0',
      exitCode: 0
    });
  });

  it('uses the command line plus exit code when an extension-created terminal command has no output', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('true\r');
    ptyProcess.emitData('\u001b]633;MultiAgentEnd;0;/repo\u0007$ ');
    await waitForCondition(() => registry.get('terminal-1')?.exitCode === 0);

    expect(registry.get('terminal-1')).toMatchObject({
      status: 'ready',
      lastOutput: 'true · exit 0',
      exitCode: 0
    });
  });

  it('updates extension-created terminal cwd from managed shell markers without an active command', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    ptyProcess.emitData('\u001b]633;MultiAgentEnd;0;/repo/packages/app\u0007$ ');
    await waitForCondition(() => registry.get('terminal-1')?.cwd === '/repo/packages/app');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      cwd: '/repo/packages/app',
      status: 'ready'
    });
  });

  it('keeps Codex output from an extension-created terminal owned shell PTY instead of process-scan node wrappers', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const processInspector = new FakeProcessInspector();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      processInspector,
      ptyFactory: () => ptyProcess
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].processId = Promise.resolve(700);
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    terminalApi.terminals[0].creationOptions.pty?.handleInput?.('codex --model gpt-5.5\r');
    processInspector.descendantsByRootPid.set(700, [{
      pid: 701,
      parentPid: 700,
      commandLine: 'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js --model gpt-5.5',
      cwd: '/repo'
    }]);

    ptyProcess.emitData([
      '\u001b[2J\u001b[H',
      'Final answer from Codex',
      '\u001b[10;1H\u001b[2K',
      '· Ready · Context 6% used · 14.8K used'
    ].join(''));
    await manager.scanTerminalProcesses();
    await waitForCondition(() => registry.get('terminal-1')?.lastOutput === 'Final answer from Codex');

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex --model gpt-5.5',
      status: 'ready',
      lastOutput: 'Final answer from Codex'
    });
  });

  it('detects Codex in a plain terminal from process scanning when shell integration does not fire', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const externalTerminal = new FakeTerminal({ name: 'bash', cwd: '/repo' }, 100);
    terminalApi.terminals.push(externalTerminal);
    const processInspector = new FakeProcessInspector();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'adopted-1',
      useTmuxPersistence: false,
      processInspector
    });

    processInspector.descendantsByRootPid.set(100, [{
      pid: 101,
      parentPid: 100,
      commandLine: 'codex --model gpt-5.5',
      cwd: '/repo/packages/app'
    }]);

    await manager.scanTerminalProcesses();

    expect(registry.get('adopted-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      model: 'gpt-5.5',
      cwd: '/repo/packages/app',
      commandLine: 'codex --model gpt-5.5',
      status: 'running',
      lastOutput: 'Running codex --model gpt-5.5'
    });
  });

  it('uses a friendly Codex fallback when process scanning only sees the node wrapper', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const externalTerminal = new FakeTerminal({ name: 'bash', cwd: '/repo' }, 100);
    terminalApi.terminals.push(externalTerminal);
    const processInspector = new FakeProcessInspector();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'adopted-1',
      useTmuxPersistence: false,
      processInspector
    });

    processInspector.descendantsByRootPid.set(100, [{
      pid: 101,
      parentPid: 100,
      commandLine: 'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js --model gpt-5.5',
      cwd: '/repo/packages/app'
    }]);

    await manager.scanTerminalProcesses();

    expect(registry.get('adopted-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      status: 'running',
      lastOutput: 'Running Codex'
    });
  });

  it('detects Claude in a plain terminal from a node wrapper process', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const externalTerminal = new FakeTerminal({ name: 'bash', cwd: '/repo' }, 200);
    terminalApi.terminals.push(externalTerminal);
    const processInspector = new FakeProcessInspector();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'adopted-1',
      useTmuxPersistence: false,
      processInspector
    });

    processInspector.descendantsByRootPid.set(200, [{
      pid: 201,
      parentPid: 200,
      commandLine: 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --model sonnet',
      cwd: '/repo/agents'
    }]);

    await manager.scanTerminalProcesses();

    expect(registry.get('adopted-1')).toMatchObject({
      provider: 'claude',
      profileLabel: 'Claude',
      model: 'sonnet',
      cwd: '/repo/agents',
      status: 'running'
    });
  });

  it('adopts an unmanaged terminal from process scanning when an agent is running there', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const externalTerminal = new FakeTerminal({ name: 'zsh', cwd: '/repo' }, 300);
    terminalApi.terminals.push(externalTerminal);
    const processInspector = new FakeProcessInspector();
    processInspector.descendantsByRootPid.set(300, [{
      pid: 301,
      parentPid: 300,
      commandLine: 'claude --model sonnet',
      cwd: '/repo/tools'
    }]);
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'adopted-1',
      useTmuxPersistence: false,
      processInspector
    });

    await manager.scanTerminalProcesses();

    expect(registry.get('adopted-1')).toMatchObject({
      provider: 'claude',
      profileLabel: 'Claude',
      model: 'sonnet',
      context: 'manual',
      cwd: '/repo/tools',
      commandLine: 'claude --model sonnet',
      status: 'running'
    });
  });

  it('resets a process-detected manual agent session when the agent child process exits', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const externalTerminal = new FakeTerminal({ name: 'bash', cwd: '/repo' }, 400);
    terminalApi.terminals.push(externalTerminal);
    const processInspector = new FakeProcessInspector();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'adopted-1',
      useTmuxPersistence: false,
      processInspector
    });

    processInspector.descendantsByRootPid.set(400, [{
      pid: 401,
      parentPid: 400,
      commandLine: 'codex --model gpt-5.5',
      cwd: '/repo/app'
    }]);
    await manager.scanTerminalProcesses();

    processInspector.descendantsByRootPid.set(400, []);
    processInspector.cwdByPid.set(400, '/repo/app');
    await manager.scanTerminalProcesses();

    expect(registry.get('adopted-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      model: 'shell',
      cwd: '/repo/app',
      commandLine: undefined,
      status: 'ready',
      lastOutput: 'Shell ready'
    });
  });

  it('does not overwrite meaningful output or create duplicate sessions on repeated process scans', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const externalTerminal = new FakeTerminal({ name: 'bash', cwd: '/repo' }, 500);
    terminalApi.terminals.push(externalTerminal);
    const processInspector = new FakeProcessInspector();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'adopted-1',
      useTmuxPersistence: false,
      processInspector
    });

    processInspector.descendantsByRootPid.set(500, [{
      pid: 501,
      parentPid: 500,
      commandLine: 'codex --model gpt-5.5',
      cwd: '/repo'
    }]);
    await manager.scanTerminalProcesses();
    await registry.upsert({
      ...registry.get('adopted-1')!,
      lastOutput: 'Agent says done'
    });

    await manager.scanTerminalProcesses();

    expect(registry.list()).toHaveLength(1);
    expect(registry.get('adopted-1')).toMatchObject({
      provider: 'codex',
      lastOutput: 'Agent says done'
    });
  });

  it('does not let process scanning overwrite Codex shell output with the node wrapper while the shell execution is active', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const processInspector = new FakeProcessInspector();
    let finishExecution!: () => void;
    const executionFinished = new Promise<void>((resolve) => {
      finishExecution = resolve;
    });
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false,
      processInspector
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].processId = Promise.resolve(550);
    const execution = {
      commandLine: { value: 'codex --model gpt-5.5', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo' },
      read: async function* () {
        yield 'Final answer from Codex\nReady\n';
        await executionFinished;
      }
    };

    const runningExecution = manager.handleTerminalShellExecution(terminalApi.terminals[0], execution);
    await waitForCondition(() => registry.get('terminal-1')?.lastOutput === 'Final answer from Codex');
    processInspector.descendantsByRootPid.set(550, [{
      pid: 551,
      parentPid: 550,
      commandLine: 'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js --model gpt-5.5',
      cwd: '/repo'
    }]);

    await manager.scanTerminalProcesses();

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex --model gpt-5.5',
      status: 'ready',
      lastOutput: 'Final answer from Codex'
    });

    finishExecution();
    await runningExecution;
  });

  it('does not let process scanning take over direct pseudoterminal agent sessions', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const processInspector = new FakeProcessInspector();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: false,
      processInspector
    });

    await manager.startSession(codex, { cwd: '/repo' });
    terminalApi.terminals[0].processId = Promise.resolve(600);
    processInspector.descendantsByRootPid.set(600, [{
      pid: 601,
      parentPid: 600,
      commandLine: 'claude --model sonnet',
      cwd: '/repo'
    }]);

    await manager.scanTerminalProcesses();

    expect(registry.get('session-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex --no-alt-screen'
    });
  });

  it('starts a plain terminal session that can be classified as Codex from shell execution', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    const session = await manager.startTerminalSession({ cwd: '/repo' });
    await manager.handleTerminalShellExecution(terminalApi.terminals[0], {
      commandLine: { value: 'codex --model gpt-5.5', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo' },
      read: async function* () {
        yield 'Working\n';
        yield 'Running command: npm test\n';
      }
    });

    expect(session).toMatchObject({
      id: 'terminal-1',
      provider: 'terminal',
      profileLabel: 'Terminal',
      commandLine: undefined
    });
    expect(terminalApi.terminals[0].creationOptions.pty).toBeDefined();
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex --model gpt-5.5',
      status: 'running',
      lastOutput: 'Running command: npm test'
    });
  });

  it('adopts an unmanaged terminal when a Codex or Claude command starts there', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const externalTerminal = new FakeTerminal({
      name: 'bash',
      cwd: '/repo'
    });
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'adopted-1',
      useTmuxPersistence: false
    });

    await manager.handleTerminalShellExecution(externalTerminal, {
      commandLine: { value: 'claude --model sonnet', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo/tools' },
      read: async function* () {
        yield 'Reading files\n';
      }
    });

    expect(registry.get('adopted-1')).toMatchObject({
      provider: 'claude',
      profileLabel: 'Claude',
      model: 'sonnet',
      context: 'manual',
      cwd: '/repo/tools',
      commandLine: 'claude --model sonnet',
      status: 'running',
      lastOutput: 'Reading files'
    });
  });

  it('updates the original plain terminal when an agent execution event arrives with a different terminal object', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ids = ['terminal-1', 'adopted-1'];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => ids.shift() ?? 'unexpected',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].processId = Promise.resolve(4242);
    const eventTerminal = new FakeTerminal({ name: 'codex' }, 4242);

    await manager.handleTerminalShellExecution(eventTerminal, {
      commandLine: { value: 'codex --model gpt-5.5', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo/packages/app' },
      read: async function* () {
        yield 'Running command: npm test\n';
      }
    });

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      model: 'gpt-5.5',
      cwd: '/repo/packages/app',
      commandLine: 'codex --model gpt-5.5',
      status: 'running',
      lastOutput: 'Running command: npm test'
    });
    expect(registry.get('adopted-1')).toBeUndefined();
  });

  it('updates the original plain terminal when a Claude execution event arrives with a different terminal object', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ids = ['terminal-1', 'adopted-1'];
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => ids.shift() ?? 'unexpected',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].processId = Promise.resolve(5151);
    const eventTerminal = new FakeTerminal({ name: 'Claude' }, 5151);

    await manager.handleTerminalShellExecution(eventTerminal, {
      commandLine: { value: 'claude --model sonnet', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo/agents' },
      read: async function* () {
        yield 'Reading files\n';
      }
    });

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'claude',
      profileLabel: 'Claude',
      model: 'sonnet',
      cwd: '/repo/agents',
      commandLine: 'claude --model sonnet',
      status: 'running',
      lastOutput: 'Reading files'
    });
    expect(registry.get('adopted-1')).toBeUndefined();
  });

  it('updates a terminal session cwd from shell integration changes', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    await manager.handleTerminalShellIntegrationChanged(terminalApi.terminals[0], {
      cwd: { fsPath: '/repo/packages/app' }
    });

    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      cwd: '/repo/packages/app',
      status: 'ready'
    });
  });

  it('updates cwd from shell integration when the event terminal is a different object with the same process id', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    terminalApi.terminals[0].processId = Promise.resolve(6262);
    const eventTerminal = new FakeTerminal({ name: 'bash' }, 6262);

    await manager.handleTerminalShellIntegrationChanged(eventTerminal, {
      cwd: { fsPath: '/repo/packages/cli' }
    });

    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      cwd: '/repo/packages/cli',
      status: 'ready'
    });
  });

  it('updates cwd when a plain terminal cd command finishes with a new shell integration cwd', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    const execution = {
      commandLine: { value: 'cd /repo/packages/app', isTrusted: true, confidence: 2 },
      read: async function* () {}
    };

    await manager.handleTerminalShellExecution(terminalApi.terminals[0], execution);
    await manager.handleTerminalShellExecutionEnd(terminalApi.terminals[0], execution, {
      shellIntegration: { cwd: { fsPath: '/repo/packages/app' } }
    });

    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      cwd: '/repo/packages/app',
      status: 'ready'
    });
  });

  it('detects Codex when a plain terminal command changes directory before launching it', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    await manager.handleTerminalShellExecution(terminalApi.terminals[0], {
      commandLine: { value: 'cd /repo/packages/app && codex --model gpt-5.5', isTrusted: true, confidence: 2 },
      read: async function* () {
        yield 'Running command: npm test\n';
      }
    }, {
      shellIntegration: { cwd: { fsPath: '/repo/packages/app' } }
    });

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      model: 'gpt-5.5',
      cwd: '/repo/packages/app',
      status: 'running',
      lastOutput: 'Running command: npm test'
    });
  });

  it('detects Claude when a plain terminal command launches it through env', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    await manager.handleTerminalShellExecution(terminalApi.terminals[0], {
      commandLine: { value: 'env ANTHROPIC_MODEL=sonnet claude --model sonnet', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo/agents' },
      read: async function* () {
        yield 'Reading files\n';
      }
    });

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'claude',
      profileLabel: 'Claude',
      model: 'sonnet',
      cwd: '/repo/agents',
      status: 'running',
      lastOutput: 'Reading files'
    });
  });

  it('renames plain terminal sessions to the running process and resets after the command ends', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    const execution = {
      commandLine: { value: 'codex --model gpt-5.5', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo' },
      read: async function* () {
        yield 'Ready\n';
      }
    };
    await manager.handleTerminalShellExecution(terminalApi.terminals[0], execution);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      status: 'ready'
    });

    await manager.handleTerminalShellExecutionEnd(terminalApi.terminals[0], execution);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      model: 'shell',
      commandLine: undefined,
      status: 'ready'
    });

    const npmExecution = {
      commandLine: { value: 'npm test', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo' },
      read: async function* () {
        yield 'running tests\n';
      }
    };
    await manager.handleTerminalShellExecution(terminalApi.terminals[0], npmExecution);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'npm',
      status: 'running'
    });

    await manager.handleTerminalShellExecutionEnd(terminalApi.terminals[0], npmExecution);
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      status: 'ready'
    });
  });

  it('stores plain terminal command exit codes and appends them to the last output line', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    const failingExecution = {
      commandLine: { value: 'npm test', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo' },
      read: async function* () {
        yield 'test failed\n';
      }
    };

    await manager.handleTerminalShellExecution(terminalApi.terminals[0], failingExecution);
    await manager.handleTerminalShellExecutionEnd(terminalApi.terminals[0], failingExecution, {
      exitCode: 1
    });

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      status: 'ready',
      lastOutput: 'test failed · exit 1',
      exitCode: 1
    });
  });

  it('clears stale plain terminal exit codes when a new command starts', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    await registry.upsert({
      ...registry.get('terminal-1')!,
      exitCode: 1,
      lastOutput: 'previous failure'
    });
    const execution = {
      commandLine: { value: 'true', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo' },
      read: async function* () {}
    };

    await manager.handleTerminalShellExecution(terminalApi.terminals[0], execution);

    expect(registry.get('terminal-1')).toMatchObject({
      status: 'running',
      lastOutput: 'Running true'
    });
    expect(registry.get('terminal-1')?.exitCode).toBeUndefined();

    await manager.handleTerminalShellExecutionEnd(terminalApi.terminals[0], execution, {
      exitCode: 0
    });

    expect(registry.get('terminal-1')).toMatchObject({
      status: 'ready',
      lastOutput: 'true · exit 0',
      exitCode: 0
    });
  });

  it('keeps an idle plain terminal ready when switching away and opening it again', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      status: 'ready'
    });

    await manager.openSession('terminal-1');

    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      status: 'ready'
    });
  });

  it('recovers a stale idle plain terminal that was previously stuck running', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'terminal',
      profileLabel: 'Terminal',
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: undefined,
      terminalName: 'Terminal [terminal-1]',
      commandLine: undefined,
      lastOutput: 'Shell ready',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'running'
    });
    const terminalApi = new FakeTerminalApi();
    terminalApi.createTerminal({
      name: 'Terminal [terminal-1]',
      location: 'editor',
      env: { MULTI_AGENT_SESSION_ID: 'terminal-1' }
    });
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: false
    });

    await manager.openSession('terminal-1');

    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      commandLine: undefined,
      status: 'ready'
    });
  });

  it('attaches a delayed restored plain terminal after reload instead of showing unavailable', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'terminal',
      profileLabel: 'Terminal',
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: undefined,
      terminalName: 'Terminal [terminal-1]',
      commandLine: undefined,
      lastOutput: 'Shell ready',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'running'
    });
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: false
    });

    await manager.reconcileOnActivate();
    terminalApi.createTerminal({
      name: 'Terminal [terminal-1]',
      location: 'editor',
      env: { MULTI_AGENT_SESSION_ID: 'terminal-1' }
    });
    const opened = await manager.openSession('terminal-1');

    expect(opened).toBe(true);
    expect(terminalApi.terminals).toHaveLength(1);
    expect(terminalApi.terminals[0].shown).toBe(true);
    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      commandLine: undefined,
      status: 'ready'
    });
  });

  it('recreates a plain terminal shell when no restored terminal is available after reload', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'terminal-1',
      profileId: 'terminal',
      profileLabel: 'Terminal',
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: undefined,
      terminalName: 'Terminal [terminal-1]',
      commandLine: undefined,
      lastOutput: 'Shell ready',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: false
    });

    const opened = await manager.openSession('terminal-1');

    expect(opened).toBe(true);
    expect(terminalApi.terminals).toHaveLength(1);
    expect(terminalApi.terminals[0].creationOptions).toMatchObject({
      name: 'Terminal [terminal-1]',
      cwd: '/repo',
      env: { MULTI_AGENT_SESSION_ID: 'terminal-1' }
    });
    expect(terminalApi.terminals[0].creationOptions.pty).toBeDefined();
    expect(terminalApi.terminals[0].shown).toBe(true);
    expect(registry.get('terminal-1')).toMatchObject({
      profileLabel: 'Terminal',
      commandLine: undefined,
      status: 'ready'
    });
  });

  it('removes restored managed terminal tabs whose left-list item was already closed', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: false
    });
    const orphanAgent = terminalApi.createTerminal({
      name: 'Agent: Codex gpt-5.5 [session-1]',
      location: 'editor'
    });
    const orphanTerminal = terminalApi.createTerminal({
      name: 'Terminal [terminal-1]',
      location: 'editor',
      env: { MULTI_AGENT_SESSION_ID: 'terminal-1' }
    });

    await manager.handleTerminalOpened(orphanAgent);
    await manager.handleTerminalOpened(orphanTerminal);

    expect(orphanAgent.exitStatus).toEqual({ code: undefined, reason: 'Extension' });
    expect(orphanTerminal.exitStatus).toEqual({ code: undefined, reason: 'Extension' });
  });

  it('kills a reconnecting direct agent tmux session when its left-list item is closed', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'session-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      provider: 'codex',
      model: 'gpt-5.5',
      context: 'workspace',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: undefined,
      terminalName: 'Agent: Codex gpt-5.5 [session-1]',
      commandLine: 'codex',
      lastOutput: 'Reconnecting',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'reconnecting'
    });
    const killedSessions: string[] = [];
    const manager = new TerminalManager({
      registry,
      terminalApi: new FakeTerminalApi(),
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: true,
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      }
    });

    await manager.removeSession('session-1');

    expect(registry.get('session-1')).toBeUndefined();
    expect(killedSessions).toEqual(['multi-agent-session-1']);
  });

  it('does not treat a newly created direct agent terminal as an orphan', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    let manager: TerminalManager;
    const createTerminal = terminalApi.createTerminal.bind(terminalApi);
    terminalApi.createTerminal = (options) => {
      const terminal = createTerminal(options);
      void manager.handleTerminalOpened(terminal);
      return terminal;
    };
    manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: false
    });

    await manager.startSession(codex, { cwd: '/repo' });

    expect(terminalApi.terminals[0].exitStatus).toBeUndefined();
    expect(registry.get('session-1')).toMatchObject({
      status: 'running'
    });
  });

  it('updates session status and last output from terminal output chunks', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const ptyFactory: PtySpawnFactory = () => ptyProcess;
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      ptyFactory,
      useTmuxPersistence: true
    });
    await manager.startSession(codex, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    await manager.recordTerminalOutput('session-1', 'Ready');
    await manager.recordTerminalOutput('session-1', 'Working');
    await manager.recordTerminalOutput('session-1', 'Do you want to allow this command?');

    expect(registry.get('session-1')).toMatchObject({
      status: 'waiting',
      lastOutput: 'Do you want to allow this command?'
    });
  });

  it('does not keep a persisted Claude prompt placeholder as the session last output', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    await registry.upsert({
      id: 'session-1',
      profileId: 'claude',
      profileLabel: 'Claude',
      provider: 'claude',
      model: 'sonnet',
      context: 'workspace',
      workspaceFolderUri: 'file:///repo',
      cwd: '/repo',
      remoteName: undefined,
      terminalName: 'Agent: Claude sonnet [session-1]',
      commandLine: 'claude --model sonnet',
      lastOutput: '>',
      createdAt: '2026-06-04T00:00:00.000Z',
      updatedAt: '2026-06-04T00:00:00.000Z',
      status: 'ready'
    });
    const manager = new TerminalManager({
      registry,
      terminalApi: new FakeTerminalApi(),
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'unused',
      useTmuxPersistence: false
    });

    await manager.recordTerminalOutput('session-1', [
      '\u001b[2J\u001b[H',
      '╭────────────────────────────────────────────────────────────╮',
      '\u001b[2;1H',
      '│ >                                                        │',
      '\u001b[3;1H',
      '╰────────────────────────────────────────────────────────────╯'
    ].join(''));

    expect(registry.get('session-1')).toMatchObject({
      status: 'ready',
      lastOutput: ''
    });
  });

  it('does not let delayed output from a finished shell execution move a plain terminal back to running', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    let releaseLateOutput!: () => void;
    const lateOutput = new Promise<void>((resolve) => {
      releaseLateOutput = resolve;
    });
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'terminal-1',
      useTmuxPersistence: false
    });

    await manager.startTerminalSession({ cwd: '/repo' });
    const execution = {
      commandLine: { value: 'codex --model gpt-5.5', isTrusted: true, confidence: 2 },
      cwd: { fsPath: '/repo' },
      read: async function* () {
        yield 'Final answer from Codex\n';
        await lateOutput;
        yield 'Working\n';
      }
    };

    const runningExecution = manager.handleTerminalShellExecution(terminalApi.terminals[0], execution);
    await waitForCondition(() => registry.get('terminal-1')?.lastOutput === 'Final answer from Codex');

    await manager.handleTerminalShellExecutionEnd(terminalApi.terminals[0], execution);
    releaseLateOutput();
    await runningExecution;

    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'terminal',
      profileLabel: 'Terminal',
      status: 'ready',
      lastOutput: 'Final answer from Codex'
    });
  });

  it('tracks Codex raw TUI chunk order from running back to ready without footer last output', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      ptyFactory: () => ptyProcess,
      useTmuxPersistence: false
    });
    await manager.startSession(codex, { cwd: '/repo' });

    await manager.recordTerminalOutput('session-1', [
      '\u001b[2J\u001b[H',
      'Starting MCP servers',
      '\u001b[6;1H\u001b[2K',
      'Working (5s \u2022 esc to interrupt)'
    ].join(''));

    expect(registry.get('session-1')).toMatchObject({
      status: 'running'
    });

    await manager.recordTerminalOutput('session-1', [
      '\u001b[3;1H\u001b[2K',
      '\u2022 STATUS_OBSERVATION_ASSISTANT',
      '\u001b[8;1H\u001b[2K',
      '\u00b7 Ready \u00b7 Context 6% used \u00b7 14.8K used'
    ].join(''));

    expect(ptyProcess.resizes).toEqual([]);
    expect(registry.get('session-1')).toMatchObject({
      status: 'ready',
      lastOutput: '\u2022 STATUS_OBSERVATION_ASSISTANT'
    });
  });

  it('sends stop input once through the owned PTY', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: undefined,
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      ptyFactory: () => ptyProcess,
      useTmuxPersistence: true
    });
    await manager.startSession(codex, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    await manager.stopSession('session-1');

    expect(ptyProcess.writes).toEqual(['\x03']);
    expect(terminalApi.terminals[0].sentText).toEqual([]);
  });
});
