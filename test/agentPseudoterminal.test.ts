import { describe, expect, it } from 'vitest';

import {
  AgentPseudoterminal,
  ManagedShellPseudoterminal,
  type AgentPseudoterminalOptions,
  type PtyProcess,
  type PtyProcessExit,
  type PtySpawnFactory,
  type PtySpawnOptions
} from '../src/services/agentPseudoterminal.js';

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

describe('agent pseudoterminal', () => {
  it('spawns the configured agent as an owned PTY and forwards IO both ways', () => {
    const process = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const ptyFactory: PtySpawnFactory = (executable, args, options) => {
      spawns.push({ executable, args, options });
      return process;
    };
    const writes: string[] = [];
    const outputs: Array<{ sessionId: string; data: string }> = [];
    const exits: Array<{ sessionId: string; exit: PtyProcessExit }> = [];
    const dimensions: Array<{ sessionId: string; columns: number; rows: number }> = [];
    const options: AgentPseudoterminalOptions = {
      sessionId: 'session-1',
      command: {
        executable: 'codex',
        args: ['--no-alt-screen'],
        commandLine: 'codex --no-alt-screen'
      },
      cwd: '/repo',
      env: { FOO: 'bar' },
      ptyFactory,
      onOutput: (sessionId, data) => {
        outputs.push({ sessionId, data });
      },
      onExit: (sessionId, exit) => {
        exits.push({ sessionId, exit });
      },
      onDimensionsChange: (sessionId: string, nextDimensions: { columns: number; rows: number }) => {
        dimensions.push({ sessionId, ...nextDimensions });
      }
    };
    const terminal = new AgentPseudoterminal(options);

    terminal.onDidWrite((data) => writes.push(data));
    terminal.open({ columns: 120, rows: 40 });
    process.emitData('\u001b[32mReady\u001b[0m');
    terminal.handleInput?.('hello');
    terminal.setDimensions?.({ columns: 100, rows: 30 });
    process.emitExit({ exitCode: 0 });

    expect(spawns).toEqual([{
      executable: 'codex',
      args: ['--no-alt-screen'],
      options: {
        cwd: '/repo',
        env: { FOO: 'bar' },
        cols: 120,
        rows: 40
      }
    }]);
    expect(writes).toEqual(['\u001b[32mReady\u001b[0m']);
    expect(outputs).toEqual([{ sessionId: 'session-1', data: '\u001b[32mReady\u001b[0m' }]);
    expect(process.writes).toEqual(['hello']);
    expect(process.resizes).toEqual([{ columns: 100, rows: 30 }]);
    expect(dimensions).toEqual([
      { sessionId: 'session-1', columns: 120, rows: 40 },
      { sessionId: 'session-1', columns: 100, rows: 30 }
    ]);
    expect(exits).toEqual([{ sessionId: 'session-1', exit: { exitCode: 0 } }]);
  });

  it('can attach through tmux so a Remote SSH reload can reconnect to the same agent session', () => {
    const process = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const ptyFactory: PtySpawnFactory = (executable, args, options) => {
      spawns.push({ executable, args, options });
      return process;
    };
    const terminal = new AgentPseudoterminal({
      sessionId: 'session-1',
      command: {
        executable: 'codex',
        args: ['--allow-all'],
        commandLine: 'codex --allow-all'
      },
      cwd: '/repo',
      env: {},
      persistentSessionName: 'multi-agent-session-1',
      ptyFactory,
      onOutput: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);

    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('exec tmux attach-session -t multi-agent-session-1')
      ],
      options: {
        cwd: '/repo',
        cols: 80,
        rows: 24
      }
    });
    expect(spawns[0]?.args[1]).toContain('tmux new-session -d -s multi-agent-session-1');
    expect(spawns[0]?.args[1]).toContain('codex --allow-all');
  });

  it('configures tmux status, native mouse selection, and history before attach', () => {
    const process = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const terminal = new AgentPseudoterminal({
      sessionId: 'session-1',
      command: {
        executable: 'codex',
        args: ['--profile', 'Full Auto'],
        commandLine: 'codex --profile "Full Auto"'
      },
      cwd: '/repo',
      env: {},
      persistentSessionName: 'multi-agent-session-1',
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return process;
      },
      onOutput: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);

    const script = spawns[0]?.args[1] ?? '';
    expect(script).toContain('tmux set-option -t multi-agent-session-1 -q status off');
    expect(script).toContain('tmux set-option -t multi-agent-session-1 -q mouse off');
    expect(script).toContain('tmux set-option -t multi-agent-session-1 -q history-limit 100000');
    expect(script).toContain('exec tmux attach-session -t multi-agent-session-1');
    expect(script).toContain('codex --profile "Full Auto"');
  });

  it('strips terminal mouse and alternate-screen mode switches from displayed output only', () => {
    const process = new FakePtyProcess();
    const writes: string[] = [];
    const outputs: string[] = [];
    const terminal = new AgentPseudoterminal({
      sessionId: 'session-1',
      command: {
        executable: 'claude',
        args: [],
        commandLine: 'claude'
      },
      cwd: '/repo',
      env: {},
      ptyFactory: () => process,
      onOutput: (_sessionId, data) => {
        outputs.push(data);
      },
      onExit: () => undefined
    });

    terminal.onDidWrite((data) => writes.push(data));
    terminal.open(undefined);
    process.emitData('before\u001b[?1049h\u001b[?1000;1006;1007hafter\u001b[?1049l');

    expect(writes).toEqual(['beforeafter']);
    expect(outputs).toEqual(['before\u001b[?1049h\u001b[?1000;1006;1007hafter\u001b[?1049l']);
  });

  it('does not forward mouse wheel escape sequences to the agent process', () => {
    const process = new FakePtyProcess();
    const terminal = new AgentPseudoterminal({
      sessionId: 'session-1',
      command: {
        executable: 'claude',
        args: [],
        commandLine: 'claude'
      },
      cwd: '/repo',
      env: {},
      ptyFactory: () => process,
      onOutput: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('hello\u001b[<64;10;5Mworld\u001b[Mabc');

    expect(process.writes).toEqual(['helloworld']);
  });

  it('detaches persistent tmux sessions on terminal disposal and kills them only for explicit session close', () => {
    const process = new FakePtyProcess();
    const killedSessions: string[] = [];
    const terminal = new AgentPseudoterminal({
      sessionId: 'session-1',
      command: {
        executable: 'codex',
        args: [],
        commandLine: 'codex'
      },
      cwd: '/repo',
      env: {},
      persistentSessionName: 'multi-agent-session-1',
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      },
      ptyFactory: () => process,
      onOutput: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.close();

    expect(process.killed).toBe(true);
    expect(killedSessions).toEqual([]);
  });

  it('kills persistent tmux sessions when close is explicitly told to remove the agent session', () => {
    const process = new FakePtyProcess();
    const killedSessions: string[] = [];
    const terminal = new AgentPseudoterminal({
      sessionId: 'session-1',
      command: {
        executable: 'codex',
        args: [],
        commandLine: 'codex'
      },
      cwd: '/repo',
      env: {},
      persistentSessionName: 'multi-agent-session-1',
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      },
      ptyFactory: () => process,
      onOutput: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.close({ killPersistentSession: true });

    expect(process.killed).toBe(true);
    expect(killedSessions).toEqual(['multi-agent-session-1']);
  });

  it('tracks managed shell command start and end while stripping internal markers from display', () => {
    const process = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const writes: string[] = [];
    const outputs: string[] = [];
    const starts: string[] = [];
    const ends: Array<{ commandLine: string; exitCode: number; cwd: string }> = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return process;
      },
      onOutput: (_sessionId, data) => {
        outputs.push(data);
      },
      onCommandStart: (_sessionId, event) => {
        starts.push(event.commandLine);
      },
      onCommandEnd: (_sessionId, event) => {
        ends.push(event);
      },
      onExit: () => undefined
    });

    terminal.onDidWrite((data) => writes.push(data));
    terminal.open({ columns: 100, rows: 30 });
    terminal.handleInput?.('echo ok\r');
    process.emitData('echo ok\r\nok\r\n');
    process.emitData('\u001b]633;MultiAgentEnd;0;/repo\u0007$ ');

    expect(spawns[0]).toMatchObject({
      executable: '/bin/bash',
      args: ['--rcfile', expect.any(String), '-i'],
      options: {
        cwd: '/repo',
        cols: 100,
        rows: 30
      }
    });
    expect(process.writes).toEqual(['echo ok\r']);
    expect(starts).toEqual(['echo ok']);
    expect(outputs).toEqual(['echo ok\r\nok\r\n']);
    expect(writes.join('')).toBe('echo ok\r\nok\r\n$ ');
    expect(ends).toEqual([{ commandLine: 'echo ok', exitCode: 0, cwd: '/repo' }]);
  });

  it('does not treat input submitted inside an active interactive shell command as a new shell command', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
    const ends: Array<{ commandLine: string; exitCode: number; cwd: string }> = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      ptyFactory: () => process,
      onOutput: () => undefined,
      onCommandStart: (_sessionId, event) => {
        starts.push(event.commandLine);
      },
      onCommandEnd: (_sessionId, event) => {
        ends.push(event);
      },
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('codex\r');
    terminal.handleInput?.('please inspect this repo\r');
    process.emitData('\u001b]633;MultiAgentEnd;0;/repo\u0007$ ');

    expect(starts).toEqual(['codex']);
    expect(ends).toEqual([{ commandLine: 'codex', exitCode: 0, cwd: '/repo' }]);
  });

  it('buffers split managed shell end markers so they are not shown as terminal output', () => {
    const process = new FakePtyProcess();
    const writes: string[] = [];
    const outputs: string[] = [];
    const ends: Array<{ commandLine: string; exitCode: number; cwd: string }> = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      ptyFactory: () => process,
      onOutput: (_sessionId, data) => {
        outputs.push(data);
      },
      onCommandStart: () => undefined,
      onCommandEnd: (_sessionId, event) => {
        ends.push(event);
      },
      onExit: () => undefined
    });

    terminal.onDidWrite((data) => writes.push(data));
    terminal.open(undefined);
    terminal.handleInput?.('echo ok\r');
    process.emitData('ok\r\n\u001b]633;Multi');
    process.emitData('AgentEnd;0;/repo\u0007$ ');

    expect(writes.join('')).toBe('ok\r\n$ ');
    expect(outputs).toEqual(['ok\r\n']);
    expect(ends).toEqual([{ commandLine: 'echo ok', exitCode: 0, cwd: '/repo' }]);
  });
});
