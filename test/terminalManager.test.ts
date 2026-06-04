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
  public exitStatus: { code: number | undefined; reason?: string } | undefined;
  public shown = false;
  public sentText: string[] = [];

  constructor(options: TerminalOptions) {
    this.name = options.name;
    this.creationOptions = options;
  }

  show(): void {
    this.shown = true;
  }

  sendText(text: string): void {
    this.sentText.push(text);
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
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    expect(terminalApi.terminals[0].creationOptions).toMatchObject({
      location: 'editor',
      cwd: '/repo'
    });
    expect(terminalApi.terminals[0].creationOptions.pty).toBeDefined();
    expect(terminalApi.terminals[0].creationOptions.shellPath).toBeUndefined();
    expect(terminalApi.terminals[0].creationOptions.env).toMatchObject({
      MULTI_AGENT_SESSION_ID: 'session-1',
      MULTI_AGENT_PROVIDER: 'codex',
      MULTI_AGENT_MODEL: 'gpt-5.5'
    });
    expect(terminalApi.terminals[0].shown).toBe(true);
    expect(terminalApi.terminals[0].sentText).toEqual([]);
    expect(registry.get('session-1')).toMatchObject({
      id: 'session-1',
      status: 'running',
      profileLabel: 'Codex',
      lastOutput: 'Starting Codex',
      remoteName: 'ssh-remote'
    });
    expect(session.status).toBe('running');
    expect(spawns[0]).toMatchObject({
      executable: 'tmux',
      args: [
        'new-session',
        '-A',
        '-s',
        'multi-agent-session-1',
        '-c',
        '/repo',
        'codex'
      ]
    });
  });

  it('starts custom profiles by splitting the configured command into shell path and args', async () => {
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

    expect(spawns[0].args.at(-1)).toBe('codex --allow-all --profile "Full Auto"');
    expect(terminalApi.terminals[0].sentText).toEqual([]);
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

  it('removes saved sessions when no VS Code terminal can be found', async () => {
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

    expect(registry.get('session-1')).toBeUndefined();
  });

  it('does not rerun saved command lines when neither a VS Code terminal nor tmux session exists', async () => {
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

  it('keeps persistent sessions after a terminal client exits so reload can reattach without dropping the list item', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcesses = [new FakePtyProcess(), new FakePtyProcess()];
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
        return ptyProcesses[spawns.length - 1];
      },
      tmuxSessionExists: () => true
    });

    await manager.startSession(codex, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });
    ptyProcesses[0].emitExit({ exitCode: 0 });
    await Promise.resolve();

    expect(registry.get('session-1')).toMatchObject({
      status: 'reconnecting'
    });

    await manager.openSession('session-1');
    terminalApi.terminals[1].creationOptions.pty?.open({ columns: 100, rows: 30 });

    expect(terminalApi.terminals).toHaveLength(2);
    expect(terminalApi.terminals[1].shown).toBe(true);
    expect(spawns).toHaveLength(2);
    expect(spawns[1]).toMatchObject({
      executable: 'tmux',
      args: [
        'new-session',
        '-A',
        '-s',
        'multi-agent-session-1',
        '-c',
        '/repo',
        'codex'
      ]
    });
  });

  it('removes and kills a persistent session immediately when the VS Code terminal tab closes', async () => {
    const registry = new SessionRegistry(new MemoryState(), 'workspace-key');
    const terminalApi = new FakeTerminalApi();
    const ptyProcess = new FakePtyProcess();
    const manager = new TerminalManager({
      registry,
      terminalApi,
      workspaceFolderUri: 'file:///repo',
      remoteName: 'ssh-remote',
      now: () => '2026-06-04T00:00:01.000Z',
      idFactory: () => 'session-1',
      useTmuxPersistence: true,
      ptyFactory: () => ptyProcess,
      tmuxSessionExists: () => true
    });

    await manager.startSession(codex, { cwd: '/repo' });
    terminalApi.terminals[0].creationOptions.pty?.open({ columns: 100, rows: 30 });

    await manager.handleTerminalClosed(terminalApi.terminals[0]);

    expect(registry.get('session-1')).toBeUndefined();
    expect(ptyProcess.killed).toBe(true);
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
    expect(terminalApi.terminals[0].creationOptions.pty).toBeUndefined();
    expect(registry.get('terminal-1')).toMatchObject({
      provider: 'codex',
      profileLabel: 'Codex',
      commandLine: 'codex --model gpt-5.5',
      status: 'running',
      lastOutput: 'Running command: npm test'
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
    const pty = terminalApi.terminals[0].creationOptions.pty;
    pty?.open({ columns: 80, rows: 6 });

    await manager.recordTerminalOutput('session-1', [
      '\u001b[2J\u001b[H',
      'Starting MCP servers',
      '\u001b[6;1H\u001b[2K',
      'Working (5s \u2022 esc to interrupt)'
    ].join(''));

    expect(registry.get('session-1')).toMatchObject({
      status: 'running'
    });

    pty?.setDimensions?.({ columns: 100, rows: 8 });
    await manager.recordTerminalOutput('session-1', [
      '\u001b[3;1H\u001b[2K',
      '\u2022 STATUS_OBSERVATION_ASSISTANT',
      '\u001b[8;1H\u001b[2K',
      '\u00b7 Ready \u00b7 Context 6% used \u00b7 14.8K used'
    ].join(''));

    expect(ptyProcess.resizes).toEqual([{ columns: 100, rows: 8 }]);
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
