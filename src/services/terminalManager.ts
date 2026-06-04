import type { AgentSessionRecord } from '../domain/session.js';
import type { AgentProfileDefinition } from './agentDefinitions.js';
import {
  AgentPseudoterminal,
  createNodePtyProcess,
  hasTmuxSession,
  isTmuxAvailable,
  type PseudoterminalLike,
  type PtyProcessExit,
  type PtySpawnFactory
} from './agentPseudoterminal.js';
import type { SessionRegistry } from './sessionRegistry.js';
import {
  AgentOutputTracker,
  type AgentOutputDimensions
} from './statusDetector.js';

export interface TerminalOptions {
  name: string;
  pty?: PseudoterminalLike;
  shellPath?: string;
  shellArgs?: string[];
  cwd?: string;
  env?: Record<string, string>;
  location?: unknown;
  isTransient?: boolean;
}

export interface ManagedTerminal {
  readonly name: string;
  readonly creationOptions?: Readonly<TerminalOptions | { name: string; env?: Record<string, string> }>;
  readonly exitStatus?: { code: number | undefined; reason?: unknown };
  show(preserveFocus?: boolean): void;
  sendText?(text: string, shouldExecute?: boolean): void;
  dispose?(): void;
}

export interface TerminalApi {
  readonly terminals: readonly ManagedTerminal[];
  createTerminal(options: TerminalOptions): ManagedTerminal;
}

export interface StartSessionOptions {
  cwd: string;
}

export interface TerminalManagerOptions {
  registry: SessionRegistry;
  terminalApi: TerminalApi;
  workspaceFolderUri: string;
  remoteName: string | undefined;
  terminalLocation?: unknown;
  commandFallbackDelayMs?: number;
  onDidUpdateSession?: () => void;
  now?: () => string;
  idFactory?: () => string;
  ptyFactory?: PtySpawnFactory;
  useTmuxPersistence?: boolean;
  tmuxSessionExists?: (sessionName: string) => boolean;
}

export interface ShellExecutionLike {
  readonly commandLine: {
    readonly value: string;
    readonly isTrusted?: boolean;
    readonly confidence?: number;
  };
  readonly cwd?: {
    readonly fsPath?: string;
    toString?(): string;
  };
  read(): AsyncIterable<string>;
}

export class TerminalManager {
  private readonly terminalBySessionId = new Map<string, ManagedTerminal>();
  private readonly ptyBySessionId = new Map<string, AgentPseudoterminal>();
  private readonly outputTrackerBySessionId = new Map<string, AgentOutputTracker>();
  private readonly outputUpdateBySessionId = new Map<string, Promise<void>>();
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private readonly terminalLocation: unknown;
  private readonly ptyFactory: PtySpawnFactory;
  private readonly useTmuxPersistence: boolean;
  private readonly tmuxSessionExists: (sessionName: string) => boolean;
  private readonly removingSessionIds = new Set<string>();

  constructor(private readonly options: TerminalManagerOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? createSessionId;
    this.terminalLocation = options.terminalLocation ?? 'editor';
    this.ptyFactory = options.ptyFactory ?? createNodePtyProcess;
    this.useTmuxPersistence = options.useTmuxPersistence ?? isTmuxAvailable();
    this.tmuxSessionExists = options.tmuxSessionExists ?? hasTmuxSession;
  }

  async startSession(
    profile: AgentProfileDefinition,
    startOptions: StartSessionOptions
  ): Promise<AgentSessionRecord> {
    const id = this.idFactory();
    const timestamp = this.now();
    const terminalName = formatTerminalName(profile.label, profile.model, id);
    const env = {
      ...profile.env,
      MULTI_AGENT_SESSION_ID: id,
      MULTI_AGENT_PROFILE: profile.id,
      MULTI_AGENT_PROVIDER: profile.provider,
      MULTI_AGENT_MODEL: profile.model
    };
    const command = splitCommandLine(profile.commandLine);
    const pty = this.createAgentPty({
      sessionId: id,
      commandLine: profile.commandLine,
      executable: command.executable,
      args: command.args,
      cwd: startOptions.cwd,
      env
    });
    const terminal = this.options.terminalApi.createTerminal({
      name: terminalName,
      pty,
      cwd: startOptions.cwd,
      env,
      location: this.terminalLocation,
      isTransient: false
    });

    this.terminalBySessionId.set(id, terminal);
    const session = await this.options.registry.upsert({
      id,
      profileId: profile.id,
      profileLabel: profile.label,
      provider: profile.provider,
      model: profile.model,
      context: profile.context,
      workspaceFolderUri: this.options.workspaceFolderUri,
      cwd: startOptions.cwd,
      remoteName: this.options.remoteName,
      terminalName,
      commandLine: profile.commandLine,
      lastOutput: `Starting ${profile.label}`,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: 'running'
    });

    this.ptyBySessionId.set(id, pty);
    terminal.show();

    return session;
  }

  async startTerminalSession(startOptions: StartSessionOptions): Promise<AgentSessionRecord> {
    const id = this.idFactory();
    const timestamp = this.now();
    const terminalName = `Terminal [${id}]`;
    const env = {
      MULTI_AGENT_SESSION_ID: id,
      MULTI_AGENT_PROFILE: 'terminal',
      MULTI_AGENT_PROVIDER: 'terminal',
      MULTI_AGENT_MODEL: 'shell'
    };
    const terminal = this.options.terminalApi.createTerminal({
      name: terminalName,
      cwd: startOptions.cwd,
      env,
      location: this.terminalLocation,
      isTransient: false
    });

    this.terminalBySessionId.set(id, terminal);
    const session = await this.options.registry.upsert({
      id,
      profileId: 'terminal',
      profileLabel: 'Terminal',
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      workspaceFolderUri: this.options.workspaceFolderUri,
      cwd: startOptions.cwd,
      remoteName: this.options.remoteName,
      terminalName,
      commandLine: undefined,
      lastOutput: 'Shell ready',
      createdAt: timestamp,
      updatedAt: timestamp,
      status: 'running'
    });

    terminal.show();
    return session;
  }

  async reconcileOnActivate(): Promise<void> {
    for (const session of this.options.registry.list()) {
      let terminal = this.findTerminal(session);
      if (!terminal || terminal.exitStatus) {
        if (!this.canRecreateSavedTerminal(session)) {
          await this.options.registry.remove(session.id);
          continue;
        }
        terminal = this.recreateTerminal(session);
        if (!terminal) {
          await this.options.registry.remove(session.id);
          continue;
        }
      }

      this.terminalBySessionId.set(session.id, terminal);
      await this.options.registry.upsert({
        ...session,
        status: 'running',
        updatedAt: this.now()
      });
    }
  }

  async openSession(sessionId: string): Promise<boolean> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return false;
    }

    let terminal = session.status === 'reconnecting'
      ? undefined
      : this.terminalBySessionId.get(sessionId) ?? this.findTerminal(session);
    if (!terminal || terminal.exitStatus) {
      if (!this.canRecreateSavedTerminal(session)) {
        await this.options.registry.remove(sessionId);
        return false;
      }
      terminal = this.recreateTerminal(session);
    }
    if (!terminal || terminal.exitStatus) {
      await this.options.registry.remove(sessionId);
      return false;
    }

    this.terminalBySessionId.set(sessionId, terminal);
    await this.options.registry.upsert({
      ...session,
      updatedAt: this.now()
    });
    terminal.show();
    return true;
  }

  async stopSession(sessionId: string): Promise<boolean> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return false;
    }

    const terminal = this.terminalBySessionId.get(sessionId) ?? this.findTerminal(session);
    if (!terminal || terminal.exitStatus) {
      await this.options.registry.remove(sessionId);
      return false;
    }

    const pty = this.ptyBySessionId.get(sessionId);
    if (pty) {
      pty.write('\x03');
    } else {
      terminal.sendText?.('\x03', false);
    }
    await this.options.registry.updateStatus(sessionId, 'stopping', {
      updatedAt: this.now()
    });
    return true;
  }

  async restartSession(sessionId: string, profile: AgentProfileDefinition): Promise<AgentSessionRecord | undefined> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return undefined;
    }

    await this.removeSession(sessionId);

    return this.startSession(profile, {
      cwd: session.cwd
    });
  }

  async removeSession(sessionId: string): Promise<boolean> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return false;
    }

    const terminal = this.terminalBySessionId.get(sessionId) ?? this.findTerminal(session);
    this.removingSessionIds.add(sessionId);
    try {
      this.ptyBySessionId.get(sessionId)?.close({
        killPersistentSession: this.useTmuxPersistence
      });
      terminal?.dispose?.();
      this.ptyBySessionId.delete(sessionId);
      this.outputTrackerBySessionId.delete(sessionId);
      this.outputUpdateBySessionId.delete(sessionId);
      this.terminalBySessionId.delete(sessionId);
      await this.options.registry.remove(sessionId);
      return true;
    } finally {
      this.removingSessionIds.delete(sessionId);
    }
  }

  async handleTerminalClosed(terminal: ManagedTerminal): Promise<void> {
    const sessionId = getTerminalSessionId(terminal);
    const session = sessionId
      ? this.options.registry.get(sessionId)
      : this.options.registry.list().find((candidate) => candidate.terminalName === terminal.name);

    if (!session) {
      return;
    }

    this.removingSessionIds.add(session.id);
    try {
      this.ptyBySessionId.get(session.id)?.close({
        killPersistentSession: this.useTmuxPersistence
      });
      this.clearRuntimeSessionState(session.id);
      await this.options.registry.remove(session.id);
    } finally {
      this.removingSessionIds.delete(session.id);
    }
  }

  async handleTerminalShellExecution(
    terminal: ManagedTerminal,
    execution: ShellExecutionLike
  ): Promise<void> {
    const session = this.findSessionForTerminal(terminal);
    if (!session) {
      return;
    }

    const commandLine = execution.commandLine.value.trim();
    const agent = detectAgentCommand(commandLine);
    if (agent) {
      await this.options.registry.upsert({
        ...session,
        profileId: agent.provider,
        profileLabel: agent.label,
        provider: agent.provider,
        model: agent.model,
        context: 'manual',
        cwd: execution.cwd?.fsPath ?? session.cwd,
        commandLine,
        lastOutput: `Running ${commandLine}`,
        status: 'running',
        updatedAt: this.now()
      });
      this.options.onDidUpdateSession?.();
    }

    for await (const output of execution.read()) {
      await this.recordTerminalOutput(session.id, output);
    }
  }

  async recordTerminalOutput(sessionId: string, output: string): Promise<void> {
    const previous = this.outputUpdateBySessionId.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.applyTerminalOutput(sessionId, output));
    this.outputUpdateBySessionId.set(sessionId, next);
    await next;
  }

  private async applyTerminalOutput(sessionId: string, output: string): Promise<void> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return;
    }

    const snapshot = await this.getOutputTracker(session).push(output);
    await this.options.registry.upsert({
      ...session,
      status: snapshot.status,
      lastOutput: snapshot.lastOutput || session.lastOutput,
      updatedAt: this.now()
    });
    this.options.onDidUpdateSession?.();
  }

  private async handlePtyExit(sessionId: string, exit: PtyProcessExit): Promise<void> {
    const session = this.options.registry.get(sessionId);
    this.clearRuntimeSessionState(sessionId);
    if (!session) {
      return;
    }

    if (this.shouldKeepPersistentSession(sessionId)) {
      await this.markSessionReconnecting(session, exit);
      return;
    }

    await this.options.registry.remove(sessionId);
    this.options.onDidUpdateSession?.();
    void exit;
  }

  private createAgentPty(options: {
    sessionId: string;
    commandLine: string;
    executable: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
  }): AgentPseudoterminal {
    return new AgentPseudoterminal({
      sessionId: options.sessionId,
      command: {
        executable: options.executable,
        args: options.args,
        commandLine: options.commandLine
      },
      cwd: options.cwd,
      env: mergeProcessEnv(options.env),
      persistentSessionName: this.useTmuxPersistence
        ? createPersistentSessionName(options.sessionId)
        : undefined,
      ptyFactory: this.ptyFactory,
      onOutput: (sessionId, data) => this.recordTerminalOutput(sessionId, data),
      onDimensionsChange: (sessionId, dimensions) => this.resizeOutputTracker(sessionId, dimensions),
      onExit: (sessionId, exit) => this.handlePtyExit(sessionId, exit)
    });
  }

  private recreateTerminal(session: AgentSessionRecord): ManagedTerminal | undefined {
    if (!session.commandLine) {
      return undefined;
    }

    const command = splitCommandLine(session.commandLine);
    const env = {
      MULTI_AGENT_SESSION_ID: session.id,
      MULTI_AGENT_PROFILE: session.profileId,
      MULTI_AGENT_PROVIDER: session.provider,
      MULTI_AGENT_MODEL: session.model
    };
    const pty = this.createAgentPty({
      sessionId: session.id,
      commandLine: session.commandLine,
      executable: command.executable,
      args: command.args,
      cwd: session.cwd,
      env
    });
    const terminal = this.options.terminalApi.createTerminal({
      name: session.terminalName,
      pty,
      cwd: session.cwd,
      env,
      location: this.terminalLocation,
      isTransient: false
    });
    this.ptyBySessionId.set(session.id, pty);
    this.terminalBySessionId.set(session.id, terminal);
    return terminal;
  }

  private getOutputTracker(sessionOrId: AgentSessionRecord | string): AgentOutputTracker {
    const sessionId = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId.id;
    let tracker = this.outputTrackerBySessionId.get(sessionId);
    if (!tracker) {
      const session = typeof sessionOrId === 'string'
        ? this.options.registry.get(sessionOrId)
        : sessionOrId;
      tracker = new AgentOutputTracker({
        provider: session?.provider,
        model: session?.model
      });
      this.outputTrackerBySessionId.set(sessionId, tracker);
    }
    return tracker;
  }

  private resizeOutputTracker(sessionId: string, dimensions: AgentOutputDimensions): void {
    this.getOutputTracker(sessionId).setDimensions(dimensions);
  }

  private clearRuntimeSessionState(sessionId: string): void {
    this.ptyBySessionId.delete(sessionId);
    this.outputTrackerBySessionId.delete(sessionId);
    this.outputUpdateBySessionId.delete(sessionId);
    this.terminalBySessionId.delete(sessionId);
  }

  private shouldKeepPersistentSession(sessionId: string): boolean {
    if (!this.useTmuxPersistence || this.removingSessionIds.has(sessionId)) {
      return false;
    }
    try {
      return this.tmuxSessionExists(createPersistentSessionName(sessionId));
    } catch {
      // A failed probe should not make reload cleanup destructive.
      return true;
    }
  }

  private canRecreateSavedTerminal(session: AgentSessionRecord): boolean {
    if (!session.commandLine || !this.useTmuxPersistence) {
      return false;
    }
    return this.shouldKeepPersistentSession(session.id);
  }

  private async markSessionReconnecting(
    session: AgentSessionRecord,
    exit?: PtyProcessExit
  ): Promise<void> {
    await this.options.registry.upsert({
      ...session,
      status: 'reconnecting',
      exitCode: exit?.exitCode,
      exitReason: exit?.signal === undefined ? session.exitReason : String(exit.signal),
      updatedAt: this.now()
    });
    this.options.onDidUpdateSession?.();
  }

  private findTerminal(session: AgentSessionRecord): ManagedTerminal | undefined {
    return this.options.terminalApi.terminals.find((terminal) => {
      const sessionId = getTerminalSessionId(terminal);
      return sessionId === session.id || terminal.name === session.terminalName;
    });
  }

  private findSessionForTerminal(terminal: ManagedTerminal): AgentSessionRecord | undefined {
    const sessionId = getTerminalSessionId(terminal);
    return sessionId
      ? this.options.registry.get(sessionId)
      : this.options.registry.list().find((candidate) => candidate.terminalName === terminal.name);
  }
}

function createSessionId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatTerminalName(profileLabel: string, model: string, sessionId: string): string {
  return `Agent: ${profileLabel} ${model} [${sessionId}]`;
}

function createPersistentSessionName(sessionId: string): string {
  return `multi-agent-${sessionId}`.replace(/[^A-Za-z0-9_-]/g, '_');
}

function mergeProcessEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  return {
    ...env,
    ...overrides
  };
}

function getTerminalSessionId(terminal: ManagedTerminal): string | undefined {
  const options = terminal.creationOptions;
  if (!options || !('env' in options)) {
    return undefined;
  }
  return options.env?.MULTI_AGENT_SESSION_ID;
}

function splitCommandLine(commandLine: string): { executable: string; args: string[] } {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let escaping = false;

  for (const char of commandLine.trim()) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }

    if (char === '\\') {
      escaping = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current.length > 0) {
        parts.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (escaping) {
    current += '\\';
  }
  if (current.length > 0) {
    parts.push(current);
  }
  if (parts.length === 0) {
    throw new Error('Profile commandLine must include an executable');
  }

  const [executable, ...args] = parts;
  return { executable, args };
}

function detectAgentCommand(commandLine: string): { provider: string; label: string; model: string } | undefined {
  let executable: string;
  let args: string[];
  try {
    ({ executable, args } = splitCommandLine(commandLine));
  } catch {
    return undefined;
  }

  const binary = executable.split(/[\\/]/).at(-1)?.toLowerCase() ?? executable.toLowerCase();
  if (binary === 'codex') {
    return {
      provider: 'codex',
      label: 'Codex',
      model: readModelArg(args) ?? 'default'
    };
  }
  if (binary === 'claude') {
    return {
      provider: 'claude',
      label: 'Claude',
      model: readModelArg(args) ?? 'default'
    };
  }
  return undefined;
}

function readModelArg(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if ((arg === '--model' || arg === '-m') && args[index + 1]) {
      return args[index + 1];
    }
    if (arg.startsWith('--model=')) {
      return arg.slice('--model='.length);
    }
  }
  return undefined;
}
