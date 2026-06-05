import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as nodePty from 'node-pty';

export interface DisposableLike {
  dispose(): void;
}

export interface EventLike<T> {
  (listener: (event: T) => unknown, thisArgs?: unknown, disposables?: DisposableLike[]): DisposableLike;
}

export interface TerminalDimensionsLike {
  columns: number;
  rows: number;
}

export interface PseudoterminalLike {
  readonly onDidWrite: EventLike<string>;
  readonly onDidClose?: EventLike<void | number>;
  open(initialDimensions: TerminalDimensionsLike | undefined): void;
  close(options?: { killPersistentSession?: boolean }): void;
  handleInput?(data: string): void;
  setDimensions?(dimensions: TerminalDimensionsLike): void;
  write?(data: string): void;
}

export interface AgentCommand {
  executable: string;
  args: string[];
  commandLine: string;
}

export interface PtySpawnOptions {
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export interface PtyProcessExit {
  exitCode: number;
  signal?: number;
}

export interface PtyProcess {
  onData(listener: (data: string) => void): DisposableLike;
  onExit(listener: (exit: PtyProcessExit) => void): DisposableLike;
  write(data: string): void;
  resize(columns: number, rows: number): void;
  kill(signal?: string): void;
}

export type PtySpawnFactory = (
  executable: string,
  args: string[],
  options: PtySpawnOptions
) => PtyProcess;

export type PersistentSessionKiller = (sessionName: string) => void;

export interface AgentPseudoterminalOptions {
  sessionId: string;
  command: AgentCommand;
  cwd: string;
  env: Record<string, string>;
  persistentSessionName?: string;
  ptyFactory: PtySpawnFactory;
  persistentSessionKiller?: PersistentSessionKiller;
  onOutput: (sessionId: string, data: string) => void | Promise<void>;
  onDimensionsChange?: (sessionId: string, dimensions: TerminalDimensionsLike) => void;
  onExit: (sessionId: string, exit: PtyProcessExit) => void | Promise<void>;
}

export interface AgentPseudoterminalCloseOptions {
  killPersistentSession?: boolean;
}

export interface ManagedShellCommandStartEvent {
  commandLine: string;
}

export interface ManagedShellCommandEndEvent {
  commandLine: string;
  exitCode: number;
  cwd: string;
}

export interface ManagedShellPseudoterminalOptions {
  sessionId: string;
  cwd: string;
  env: Record<string, string>;
  shellPath?: string;
  ptyFactory: PtySpawnFactory;
  onOutput: (sessionId: string, data: string) => void | Promise<void>;
  onDimensionsChange?: (sessionId: string, dimensions: TerminalDimensionsLike) => void;
  onCommandStart: (sessionId: string, event: ManagedShellCommandStartEvent) => void | Promise<void>;
  onCommandEnd: (sessionId: string, event: ManagedShellCommandEndEvent) => void | Promise<void>;
  onExit: (sessionId: string, exit: PtyProcessExit) => void | Promise<void>;
}

const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const BLOCKED_TERMINAL_MODES = new Set([
  '47',
  '1047',
  '1048',
  '1049',
  '1000',
  '1002',
  '1003',
  '1006',
  '1007'
]);
const DEC_PRIVATE_MODE_PATTERN = /\u001b\[\?([0-9;]+)([hl])/g;
const MOUSE_INPUT_PATTERN = /\u001b\[M[\s\S]{3}|\u001b\[[<]?\d+(?:;\d+){0,2}[mM]/g;
const MANAGED_SHELL_END_MARKER_PATTERN = /\u001b\]633;MultiAgentEnd;(-?\d+);([^\u0007]*)\u0007/g;

export class AgentPseudoterminal implements PseudoterminalLike {
  private readonly writeEmitter = new SimpleEmitter<string>();
  private readonly closeEmitter = new SimpleEmitter<void | number>();
  private readonly disposables: DisposableLike[] = [];
  private process: PtyProcess | undefined;
  private closed = false;
  private persistentSessionKilled = false;

  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;

  constructor(private readonly options: AgentPseudoterminalOptions) {}

  open(initialDimensions: TerminalDimensionsLike | undefined): void {
    if (this.process || this.closed) {
      return;
    }

    const spawnTarget = this.getSpawnTarget();
    const dimensions = {
      columns: initialDimensions?.columns ?? DEFAULT_COLUMNS,
      rows: initialDimensions?.rows ?? DEFAULT_ROWS
    };
    const process = this.options.ptyFactory(spawnTarget.executable, spawnTarget.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      cols: dimensions.columns,
      rows: dimensions.rows
    });
    this.process = process;
    this.options.onDimensionsChange?.(this.options.sessionId, dimensions);

    this.disposables.push(
      process.onData((data) => {
        const displayData = sanitizeTerminalDisplayOutput(data);
        if (displayData) {
          this.writeEmitter.fire(displayData);
        }
        void this.options.onOutput(this.options.sessionId, data);
      }),
      process.onExit((exit) => {
        this.closed = true;
        void this.options.onExit(this.options.sessionId, exit);
        this.closeEmitter.fire(normalizeExitCode(exit.exitCode));
        this.disposeListeners();
      })
    );
  }

  close(options: AgentPseudoterminalCloseOptions = {}): void {
    if (options.killPersistentSession) {
      this.killPersistentSession();
    }
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.disposeListeners();
    this.process?.kill();
  }

  handleInput(data: string): void {
    const keyboardInput = stripMouseInput(data);
    if (keyboardInput) {
      this.write(keyboardInput);
    }
  }

  setDimensions(dimensions: TerminalDimensionsLike): void {
    this.process?.resize(dimensions.columns, dimensions.rows);
    this.options.onDimensionsChange?.(this.options.sessionId, dimensions);
  }

  write(data: string): void {
    this.process?.write(data);
  }

  private getSpawnTarget(): { executable: string; args: string[] } {
    if (!this.options.persistentSessionName) {
      return {
        executable: this.options.command.executable,
        args: this.options.command.args
      };
    }

    return {
      executable: 'sh',
      args: [
        '-lc',
        createTmuxBootstrapCommand(
          this.options.persistentSessionName,
          this.options.cwd,
          this.options.command.commandLine
        )
      ]
    };
  }

  private disposeListeners(): void {
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  private killPersistentSession(): void {
    if (!this.options.persistentSessionName || this.persistentSessionKilled) {
      return;
    }
    this.persistentSessionKilled = true;
    const killer = this.options.persistentSessionKiller ?? killTmuxSession;
    killer(this.options.persistentSessionName);
  }
}

export class ManagedShellPseudoterminal implements PseudoterminalLike {
  private readonly writeEmitter = new SimpleEmitter<string>();
  private readonly closeEmitter = new SimpleEmitter<void | number>();
  private readonly disposables: DisposableLike[] = [];
  private process: PtyProcess | undefined;
  private closed = false;
  private shellRuntimeDir: string | undefined;
  private inputBuffer = '';
  private pendingProcessData = '';
  private activeCommandLine: string | undefined;

  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;

  constructor(private readonly options: ManagedShellPseudoterminalOptions) {}

  open(initialDimensions: TerminalDimensionsLike | undefined): void {
    if (this.process || this.closed) {
      return;
    }

    const spawnTarget = this.createShellSpawnTarget();
    const dimensions = {
      columns: initialDimensions?.columns ?? DEFAULT_COLUMNS,
      rows: initialDimensions?.rows ?? DEFAULT_ROWS
    };
    const process = this.options.ptyFactory(spawnTarget.executable, spawnTarget.args, {
      cwd: this.options.cwd,
      env: {
        ...this.options.env,
        ...spawnTarget.env
      },
      cols: dimensions.columns,
      rows: dimensions.rows
    });
    this.process = process;
    this.options.onDimensionsChange?.(this.options.sessionId, dimensions);

    this.disposables.push(
      process.onData((data) => {
        const processedData = this.handleProcessData(data);
        const displayData = sanitizeTerminalDisplayOutput(processedData.displayData);
        if (displayData) {
          this.writeEmitter.fire(displayData);
        }
        const trackedData = sanitizeTerminalDisplayOutput(processedData.trackedData);
        const outputRecorded = trackedData
          ? Promise.resolve(this.options.onOutput(this.options.sessionId, trackedData))
          : Promise.resolve();
        if (trackedData) {
          void outputRecorded;
        }
        for (const event of processedData.commandEnds) {
          if (!trackedData) {
            this.finishActiveCommand(event.exitCode, event.cwd);
            continue;
          }
          void outputRecorded.then(() => {
            this.finishActiveCommand(event.exitCode, event.cwd);
          });
        }
      }),
      process.onExit((exit) => {
        this.closed = true;
        void this.options.onExit(this.options.sessionId, exit);
        this.closeEmitter.fire(normalizeExitCode(exit.exitCode));
        this.disposeListeners();
        this.cleanupShellRuntime();
      })
    );
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.disposeListeners();
    this.process?.kill();
    this.cleanupShellRuntime();
  }

  handleInput(data: string): void {
    const keyboardInput = stripMouseInput(data);
    if (!keyboardInput) {
      return;
    }
    this.trackKeyboardInput(keyboardInput);
    this.write(keyboardInput);
  }

  setDimensions(dimensions: TerminalDimensionsLike): void {
    this.process?.resize(dimensions.columns, dimensions.rows);
    this.options.onDimensionsChange?.(this.options.sessionId, dimensions);
  }

  write(data: string): void {
    this.process?.write(data);
  }

  private createShellSpawnTarget(): { executable: string; args: string[]; env: Record<string, string> } {
    const shellPath = this.options.shellPath ?? process.env.SHELL ?? '/bin/bash';
    const shellName = path.basename(shellPath).toLowerCase();
    if (shellName.includes('bash')) {
      const rcFile = this.createBashRcFile();
      return {
        executable: shellPath,
        args: ['--rcfile', rcFile, '-i'],
        env: {}
      };
    }

    return {
      executable: shellPath,
      args: ['-i'],
      env: {}
    };
  }

  private createBashRcFile(): string {
    const runtimeDir = mkdtempSync(path.join(tmpdir(), 'multi-agent-shell-'));
    this.shellRuntimeDir = runtimeDir;
    const rcFile = path.join(runtimeDir, 'bashrc');
    writeFileSync(rcFile, [
      'if [ -f ~/.bashrc ]; then . ~/.bashrc; fi',
      '__multi_agent_prompt_command() {',
      '  local __multi_agent_status=$?',
      "  printf '\\033]633;MultiAgentEnd;%s;%s\\007' \"$__multi_agent_status\" \"$PWD\"",
      '}',
      'PROMPT_COMMAND="__multi_agent_prompt_command${PROMPT_COMMAND:+;$PROMPT_COMMAND}"'
    ].join('\n'));
    return rcFile;
  }

  private handleProcessData(data: string): {
    displayData: string;
    trackedData: string;
    commandEnds: Array<{ exitCode: number; cwd: string }>;
  } {
    const combinedData = this.pendingProcessData + data;
    this.pendingProcessData = '';
    const processableData = this.extractProcessableData(combinedData);
    MANAGED_SHELL_END_MARKER_PATTERN.lastIndex = 0;
    let displayData = '';
    let trackedData = '';
    let lastIndex = 0;
    let matched = false;
    const commandEnds: Array<{ exitCode: number; cwd: string }> = [];
    let match: RegExpExecArray | null;
    while ((match = MANAGED_SHELL_END_MARKER_PATTERN.exec(processableData)) !== null) {
      matched = true;
      const beforeMarker = processableData.slice(lastIndex, match.index);
      displayData += beforeMarker;
      trackedData += beforeMarker;
      commandEnds.push({ exitCode: Number(match[1]), cwd: match[2] });
      lastIndex = match.index + match[0].length;
    }
    displayData += processableData.slice(lastIndex);
    if (!matched) {
      trackedData = displayData;
    }
    return { displayData, trackedData, commandEnds };
  }

  private extractProcessableData(data: string): string {
    const markerStart = data.lastIndexOf('\u001b]633;');
    if (markerStart < 0) {
      return data;
    }
    const markerEnd = data.indexOf('\u0007', markerStart);
    if (markerEnd >= 0) {
      return data;
    }
    this.pendingProcessData = data.slice(markerStart);
    return data.slice(0, markerStart);
  }

  private trackKeyboardInput(data: string): void {
    for (const char of data) {
      if (char === '\r' || char === '\n') {
        this.submitInputBuffer();
        continue;
      }
      if (char === '\u0003') {
        this.inputBuffer = '';
        continue;
      }
      if (char === '\u007f' || char === '\b') {
        this.inputBuffer = this.inputBuffer.slice(0, -1);
        continue;
      }
      if (char === '\u0015') {
        this.inputBuffer = '';
        continue;
      }
      if (!this.activeCommandLine && char >= ' ') {
        this.inputBuffer += char;
      }
    }
  }

  private submitInputBuffer(): void {
    const commandLine = this.inputBuffer.trim();
    this.inputBuffer = '';
    if (!commandLine || this.activeCommandLine) {
      return;
    }
    this.activeCommandLine = commandLine;
    void this.options.onCommandStart(this.options.sessionId, { commandLine });
  }

  private finishActiveCommand(exitCode: number, cwd: string): void {
    const commandLine = this.activeCommandLine;
    if (!commandLine) {
      return;
    }
    this.activeCommandLine = undefined;
    this.inputBuffer = '';
    void this.options.onCommandEnd(this.options.sessionId, {
      commandLine,
      exitCode,
      cwd: cwd || this.options.cwd
    });
  }

  private disposeListeners(): void {
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  private cleanupShellRuntime(): void {
    if (!this.shellRuntimeDir) {
      return;
    }
    rmSync(this.shellRuntimeDir, { recursive: true, force: true });
    this.shellRuntimeDir = undefined;
  }
}

function sanitizeTerminalDisplayOutput(data: string): string {
  return data.replace(DEC_PRIVATE_MODE_PATTERN, (sequence, modes: string, suffix: string) => {
    const keptModes = modes
      .split(';')
      .filter((mode) => !BLOCKED_TERMINAL_MODES.has(mode));
    return keptModes.length > 0
      ? `\u001b[?${keptModes.join(';')}${suffix}`
      : '';
  });
}

function stripMouseInput(data: string): string {
  return data.replace(MOUSE_INPUT_PATTERN, '');
}

function createTmuxBootstrapCommand(sessionName: string, cwd: string, commandLine: string): string {
  const target = shellQuote(sessionName);
  const configure = [
    `tmux set-option -t ${target} -q status off`,
    `tmux set-option -t ${target} -q mouse off`,
    `tmux set-option -t ${target} -q history-limit 100000`
  ].join('; ');

  return [
    `if tmux has-session -t ${target} 2>/dev/null; then`,
    `${configure};`,
    'else',
    `tmux new-session -d -s ${target} -c ${shellQuote(cwd)} ${shellQuote(commandLine)};`,
    `${configure};`,
    'fi;',
    `exec tmux attach-session -t ${target}`
  ].join(' ');
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function createNodePtyProcess(
  executable: string,
  args: string[],
  options: PtySpawnOptions
): PtyProcess {
  return nodePty.spawn(executable, args, {
    cwd: options.cwd,
    env: options.env,
    cols: options.cols,
    rows: options.rows,
    name: 'xterm-256color'
  });
}

export function isTmuxAvailable(): boolean {
  if (process.platform === 'win32') {
    return false;
  }

  const result = spawnSync('tmux', ['-V'], {
    stdio: 'ignore'
  });
  return result.status === 0;
}

export function hasTmuxSession(sessionName: string): boolean {
  if (process.platform === 'win32') {
    return false;
  }

  const result = spawnSync('tmux', ['has-session', '-t', sessionName], {
    stdio: 'ignore'
  });
  return result.status === 0;
}

export function killTmuxSession(sessionName: string): void {
  const child = spawnChild('tmux', ['kill-session', '-t', sessionName], {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();
}

function normalizeExitCode(exitCode: number): number | undefined {
  return exitCode > 0 ? exitCode : undefined;
}

class SimpleEmitter<T> {
  private readonly listeners = new Set<(event: T) => unknown>();

  readonly event: EventLike<T> = (listener, thisArgs, disposables) => {
    const wrapped = thisArgs === undefined
      ? listener
      : (event: T) => listener.call(thisArgs, event);
    this.listeners.add(wrapped);
    const disposable = {
      dispose: () => {
        this.listeners.delete(wrapped);
      }
    };
    disposables?.push(disposable);
    return disposable;
  };

  fire(event: T): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}
