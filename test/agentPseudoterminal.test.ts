import { readFileSync } from 'node:fs';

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

  it('tracks a later command when a prior non-agent command never emits an end marker', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('echo ok\r');
    terminal.handleInput?.('codex\r');

    expect(starts).toEqual(['echo ok', 'codex']);
  });

  it('ignores xterm protocol responses before tracking the user command', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('\u001b[>0;276;0c\u001bP>|xterm.js(6.1.0)\u001b\\');
    terminal.handleInput?.('codex\r');

    expect(starts).toEqual(['codex']);
    expect(process.writes).toEqual([
      '\u001b[>0;276;0c\u001bP>|xterm.js(6.1.0)\u001b\\',
      'codex\r'
    ]);
  });

  it('buffers split xterm protocol responses while tracking input', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('\u001b[>0;');
    terminal.handleInput?.('276;0c');
    terminal.handleInput?.('codex\r');

    expect(starts).toEqual(['codex']);
    expect(process.writes).toEqual(['\u001b[>0;', '276;0c', 'codex\r']);
  });

  it('recovers tracking when an incomplete xterm string is followed by a command submit', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('\u001bP>|xterm.js(6.1.0)');
    terminal.handleInput?.('codex\r');

    expect(starts).toEqual(['codex']);
    expect(process.writes).toEqual(['\u001bP>|xterm.js(6.1.0)', 'codex\r']);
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

  it('reports cwd markers even when no command is active', () => {
    const process = new FakePtyProcess();
    const cwdChanges: string[] = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      ptyFactory: () => process,
      onOutput: () => undefined,
      onCommandStart: () => undefined,
      onCommandEnd: () => undefined,
      onCwdChange: (_sessionId, event) => {
        cwdChanges.push(event.cwd);
      },
      onExit: () => undefined
    });

    terminal.open(undefined);
    process.emitData('\u001b]633;MultiAgentEnd;0;/repo/packages/app\u0007$ ');

    expect(cwdChanges).toEqual(['/repo/packages/app']);
  });

  it('can attach managed shell sessions through tmux for reload recovery', () => {
    const process = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      persistentSessionName: 'multi-agent-terminal-1',
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return process;
      },
      onOutput: () => undefined,
      onCommandStart: () => undefined,
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);

    expect(spawns[0]).toMatchObject({
      executable: 'sh',
      args: [
        '-lc',
        expect.stringContaining('exec tmux attach-session -t multi-agent-terminal-1')
      ],
      options: {
        cwd: '/repo',
        cols: 80,
        rows: 24
      }
    });
    expect(spawns[0]?.args[1]).toContain('tmux new-session -d -s multi-agent-terminal-1');
    expect(spawns[0]?.args[1]).toContain('/bin/bash --rcfile');
    const rcFile = spawns[0]?.args[1].match(/--rcfile ([^ ]+)/)?.[1];
    expect(rcFile).toBeDefined();
    const bashrc = readFileSync(rcFile!, 'utf8');
    expect(bashrc).toContain('$TMUX');
    expect(bashrc).toContain('\\033Ptmux;\\033\\033]633;MultiAgentEnd');
    expect(bashrc).toContain('\\007\\033\\\\');
  });

  it('injects cwd markers into zsh shells through a temporary zshrc', () => {
    const process = new FakePtyProcess();
    const spawns: Array<{ executable: string; args: string[]; options: PtySpawnOptions }> = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: { HOME: '/home/me', ZDOTDIR: '/home/me/.config/zsh' },
      shellPath: '/bin/zsh',
      ptyFactory: (executable, args, options) => {
        spawns.push({ executable, args, options });
        return process;
      },
      onOutput: () => undefined,
      onCommandStart: () => undefined,
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);

    expect(spawns[0]).toMatchObject({
      executable: '/bin/zsh',
      args: ['-i']
    });
    expect(spawns[0]?.options.env.ZDOTDIR).toMatch(/multi-agent-shell-/);
    expect(spawns[0]?.options.env.MULTI_AGENT_ORIGINAL_ZDOTDIR).toBe('/home/me/.config/zsh');
    const zshrc = readFileSync(`${spawns[0]?.options.env.ZDOTDIR}/.zshrc`, 'utf8');
    expect(zshrc).toContain('MultiAgentEnd');
    expect(zshrc).toContain('$TMUX');
    expect(zshrc).toContain('\\033Ptmux;\\033\\033]633;MultiAgentEnd');
    expect(zshrc).toContain('\\007\\033\\\\');
    expect(zshrc).toContain('add-zsh-hook precmd __multi_agent_precmd');
  });

  it('detaches persistent managed shell sessions unless explicitly asked to kill them', () => {
    const process = new FakePtyProcess();
    const killedSessions: string[] = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      persistentSessionName: 'multi-agent-terminal-1',
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      },
      ptyFactory: () => process,
      onOutput: () => undefined,
      onCommandStart: () => undefined,
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.close();

    expect(process.killed).toBe(true);
    expect(killedSessions).toEqual([]);

    const removableTerminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-2',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      persistentSessionName: 'multi-agent-terminal-2',
      persistentSessionKiller: (sessionName) => {
        killedSessions.push(sessionName);
      },
      ptyFactory: () => new FakePtyProcess(),
      onOutput: () => undefined,
      onCommandStart: () => undefined,
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    removableTerminal.open(undefined);
    removableTerminal.close({ killPersistentSession: true });

    expect(killedSessions).toEqual(['multi-agent-terminal-2']);
  });

  it('keeps restored interactive commands active until the shell marker ends them', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
    const ends: Array<{ commandLine: string; exitCode: number; cwd: string }> = [];
    const terminal = new ManagedShellPseudoterminal({
      sessionId: 'terminal-1',
      cwd: '/repo',
      env: {},
      shellPath: '/bin/bash',
      initialActiveCommandLine: 'codex',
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
    terminal.handleInput?.('continue the previous task\r');
    process.emitData('\u001b]633;MultiAgentEnd;0;/repo\u0007$ ');

    expect(starts).toEqual([]);
    expect(ends).toEqual([{ commandLine: 'codex', exitCode: 0, cwd: '/repo' }]);
  });

  it('ignores VS Code shell integration source commands before tracking the user command', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('source /home/me/.cursor-server/bin/abc/out/vs/workbench/contrib/terminal/common/scripts/shellIntegration-bash.sh\r');
    terminal.handleInput?.('codex\r');

    expect(starts).toEqual(['codex']);
    expect(process.writes).toEqual([
      'source /home/me/.cursor-server/bin/abc/out/vs/workbench/contrib/terminal/common/scripts/shellIntegration-bash.sh\r',
      'codex\r'
    ]);
  });

  it('ignores locate-shell-integration and VSCODE_SHELL_INTEGRATION source bootstraps', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('source "$(code --locate-shell-integration-path bash)"\r');
    terminal.handleInput?.('source "$VSCODE_SHELL_INTEGRATION"\r');
    terminal.handleInput?.('codex\r');

    expect(starts).toEqual(['codex']);
  });

  it('ignores builtin source shell integration bootstraps and a startup bare source command', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('source\r');
    terminal.handleInput?.('builtin source /tmp/vscode-shell-integration.sh\r');
    terminal.handleInput?.('codex\r');

    expect(starts).toEqual(['codex']);
  });

  it('ignores dot-sourced VS Code shell integration commands', () => {
    const process = new FakePtyProcess();
    const starts: string[] = [];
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
      onCommandEnd: () => undefined,
      onExit: () => undefined
    });

    terminal.open(undefined);
    terminal.handleInput?.('. /home/me/.vscode-server/bin/abc/out/vs/workbench/contrib/terminal/common/scripts/shellIntegration-bash.sh\r');
    terminal.handleInput?.('claude\r');

    expect(starts).toEqual(['claude']);
  });

  it('still tracks ordinary user source commands after a real command has run', () => {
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
    terminal.handleInput?.('echo ok\r');
    process.emitData('\u001b]633;MultiAgentEnd;0;/repo\u0007$ ');
    terminal.handleInput?.('source ./env.sh\r');

    expect(starts).toEqual(['echo ok', 'source ./env.sh']);
    expect(ends).toEqual([{ commandLine: 'echo ok', exitCode: 0, cwd: '/repo' }]);
  });
});
