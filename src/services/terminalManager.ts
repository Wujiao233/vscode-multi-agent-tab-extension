import * as path from 'node:path';

import type { AgentSessionRecord } from '../domain/session.js';
import {
  detectAgentCommand,
  detectAgentProcess,
  splitShellCommandSegments,
  type DetectedAgentProcess
} from './agentCommandDetector.js';
import type { AgentProfileDefinition } from './agentDefinitions.js';
import {
  AgentPseudoterminal,
  createNodePtyProcess,
  type DisposableLike,
  hasTmuxSession,
  isShellIntegrationBootstrapCommand,
  isShellSourceLikeCommand,
  isTerminalProtocolJunkCommand,
  isTmuxAvailable,
  killTmuxSession,
  ManagedShellPseudoterminal,
  type ManagedShellCommandEndEvent,
  type ManagedShellCommandStartEvent,
  type ManagedShellCwdChangeEvent,
  type PersistentSessionKiller,
  type PseudoterminalLike,
  type PtyProcessExit,
  type PtySpawnFactory
} from './agentPseudoterminal.js';
import {
  createDefaultProcessInspector,
  type ProcessInspector
} from './processInspector.js';
import type { SessionRegistry } from './sessionRegistry.js';
import {
  AgentOutputTracker,
  normalizeStoredAgentOutput,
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
  readonly shellIntegration?: ShellIntegrationLike;
  readonly processId?: Thenable<number | undefined>;
  readonly exitStatus?: { code: number | undefined; reason?: unknown };
  show(preserveFocus?: boolean): void;
  sendText?(text: string, shouldExecute?: boolean): void;
  dispose?(): void;
}

export interface ShellIntegrationLike {
  readonly cwd?: {
    readonly fsPath?: string;
    toString?(): string;
  };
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
  onDidUpdateSession?: () => void;
  now?: () => string;
  idFactory?: () => string;
  ptyFactory?: PtySpawnFactory;
  useTmuxPersistence?: boolean;
  tmuxSessionExists?: (sessionName: string) => boolean;
  persistentSessionKiller?: PersistentSessionKiller;
  processInspector?: ProcessInspector;
  processPollingIntervalMs?: number;
  autoDetectTerminalAgents?: boolean;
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

export interface ShellExecutionEventLike {
  readonly shellIntegration?: ShellIntegrationLike;
  readonly exitCode?: number;
}

export class TerminalManager {
  private readonly terminalBySessionId = new Map<string, ManagedTerminal>();
  private readonly sessionIdByTerminal = new WeakMap<ManagedTerminal, string>();
  private readonly sessionIdByProcessId = new Map<number, string>();
  private readonly processIdBySessionId = new Map<string, number>();
  private readonly ptyBySessionId = new Map<string, PseudoterminalLike>();
  private readonly outputTrackerBySessionId = new Map<string, AgentOutputTracker>();
  private readonly outputUpdateBySessionId = new Map<string, Promise<void>>();
  private readonly activeExecutionIdBySessionId = new Map<string, number>();
  private readonly executionIdByExecution = new WeakMap<object, number>();
  private readonly agentProcessPidBySessionId = new Map<string, number>();
  private readonly openSessionBySessionId = new Map<string, Promise<boolean>>();
  private processScanPromise: Promise<void> | undefined;
  private nextExecutionId = 1;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private readonly terminalLocation: unknown;
  private readonly ptyFactory: PtySpawnFactory;
  private readonly useTmuxPersistence: boolean;
  private readonly tmuxSessionExists: (sessionName: string) => boolean;
  private readonly persistentSessionKiller: PersistentSessionKiller;
  private readonly processInspector: ProcessInspector;
  private readonly processPollingIntervalMs: number;
  private readonly autoDetectTerminalAgents: boolean;
  private readonly removingSessionIds = new Set<string>();

  constructor(private readonly options: TerminalManagerOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? createSessionId;
    this.terminalLocation = options.terminalLocation ?? 'editor';
    this.ptyFactory = options.ptyFactory ?? createNodePtyProcess;
    this.useTmuxPersistence = options.useTmuxPersistence ?? isTmuxAvailable();
    this.tmuxSessionExists = options.tmuxSessionExists ?? hasTmuxSession;
    this.persistentSessionKiller = options.persistentSessionKiller ?? killTmuxSession;
    this.processInspector = options.processInspector ?? createDefaultProcessInspector();
    this.processPollingIntervalMs = options.processPollingIntervalMs ?? 1000;
    this.autoDetectTerminalAgents = options.autoDetectTerminalAgents ?? true;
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
    const commandLine = normalizeDirectAgentCommandLine(profile.provider, profile.commandLine);
    const command = splitCommandLine(commandLine);
    const pty = this.createAgentPty({
      sessionId: id,
      commandLine,
      executable: command.executable,
      args: command.args,
      cwd: startOptions.cwd,
      env
    });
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
      commandLine,
      lastOutput: `Starting ${profile.label}`,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: 'running'
    });
    let terminal: ManagedTerminal;
    try {
      terminal = this.options.terminalApi.createTerminal({
        name: terminalName,
        pty,
        cwd: startOptions.cwd,
        env,
        location: this.terminalLocation,
        isTransient: false
      });
    } catch (error) {
      await this.options.registry.remove(id);
      throw error;
    }

    this.registerTerminalSession(terminal, id);
    this.ptyBySessionId.set(id, pty);
    terminal.show(false);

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
    const pty = this.createManagedShellPty({
      sessionId: id,
      cwd: startOptions.cwd,
      env
    });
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
      status: 'ready'
    });
    let terminal: ManagedTerminal;
    try {
      terminal = this.options.terminalApi.createTerminal({
        name: terminalName,
        pty,
        cwd: startOptions.cwd,
        env,
        location: this.terminalLocation,
        isTransient: false
      });
    } catch (error) {
      await this.options.registry.remove(id);
      throw error;
    }

    this.registerTerminalSession(terminal, id);
    this.ptyBySessionId.set(id, pty);
    terminal.show(false);
    return session;
  }

  async reconcileOnActivate(): Promise<void> {
    for (const session of this.options.registry.list()) {
      let terminal = this.findTerminal(session);
      if (!terminal || terminal.exitStatus) {
        await this.options.registry.upsert({
          ...session,
          status: 'reconnecting',
          updatedAt: this.now()
        });
        continue;
      }

      this.registerTerminalSession(terminal, session.id);
      await this.options.registry.upsert({
        ...session,
        status: statusForAvailableTerminal(session),
        updatedAt: this.now()
      });
    }
  }

  startProcessMonitoring(): DisposableLike {
    if (!this.autoDetectTerminalAgents) {
      return { dispose: () => undefined };
    }

    let disposed = false;
    const scan = () => {
      if (!disposed) {
        void this.scanTerminalProcesses();
      }
    };
    scan();
    const timer = setInterval(scan, this.processPollingIntervalMs);
    return {
      dispose: () => {
        disposed = true;
        clearInterval(timer);
      }
    };
  }

  async scanTerminalProcesses(): Promise<void> {
    if (!this.autoDetectTerminalAgents) {
      return;
    }
    if (this.processScanPromise) {
      return this.processScanPromise;
    }

    const scan = this.scanTerminalProcessesNow()
      .finally(() => {
        if (this.processScanPromise === scan) {
          this.processScanPromise = undefined;
        }
      });
    this.processScanPromise = scan;
    return scan;
  }

  async openSession(sessionId: string): Promise<boolean> {
    const existing = this.openSessionBySessionId.get(sessionId);
    if (existing) {
      return existing;
    }

    const pending = this.openSessionNow(sessionId).finally(() => {
      this.openSessionBySessionId.delete(sessionId);
    });
    this.openSessionBySessionId.set(sessionId, pending);
    return pending;
  }

  private async openSessionNow(sessionId: string): Promise<boolean> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return false;
    }

    let terminal = this.terminalBySessionId.get(sessionId) ?? this.findTerminal(session);
    const willRecreate = !terminal || terminal.exitStatus;
    const shouldRestorePlainCommand = isPlainTerminalSession(session)
      && isRestorableManagedShellCommand(session.commandLine)
      && this.shouldKeepPersistentSession(session.id);
    if (willRecreate) {
      if (isPlainTerminalSession(session)) {
        terminal = this.recreatePlainTerminal(
          session,
          shouldRestorePlainCommand ? session.commandLine : undefined
        );
      } else {
        if (!this.canRecreateSavedTerminal(session)) {
          await this.options.registry.remove(sessionId);
          return false;
        }
        terminal = this.recreateTerminal(session);
      }
    }
    if (!terminal || terminal.exitStatus) {
      return false;
    }

    const nextSession = willRecreate && isPlainTerminalSession(session)
      ? shouldRestorePlainCommand
        ? session
        : resetPlainTerminalSession(session)
      : session;
    this.registerTerminalSession(terminal, sessionId);
    await this.options.registry.upsert({
      ...nextSession,
      status: willRecreate
        ? statusForRecreatedTerminal(nextSession)
        : statusForAvailableTerminal(nextSession),
      updatedAt: this.now()
    });
    terminal.show(false);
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
    if (pty?.write) {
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
      const pty = this.ptyBySessionId.get(sessionId);
      if (pty) {
        pty.close({ killPersistentSession: this.useTmuxPersistence });
      } else {
        this.killPersistentSession(session);
      }
      terminal?.dispose?.();
      this.clearRuntimeSessionState(sessionId);
      if (terminal) {
        this.sessionIdByTerminal.delete(terminal);
      }
      await this.options.registry.remove(sessionId);
      return true;
    } finally {
      this.removingSessionIds.delete(sessionId);
    }
  }

  async handleTerminalClosed(terminal: ManagedTerminal): Promise<void> {
    const session = await this.findSessionForTerminalAsync(terminal);

    if (!session) {
      return;
    }

    if (this.shouldKeepPersistentTerminalSession(session)) {
      await this.detachPersistentTerminalSession(session);
      return;
    }

    this.removingSessionIds.add(session.id);
    try {
      const pty = this.ptyBySessionId.get(session.id);
      if (pty) {
        pty.close({ killPersistentSession: this.useTmuxPersistence });
      } else {
        this.killPersistentSession(session);
      }
      this.clearRuntimeSessionState(session.id);
      this.sessionIdByTerminal.delete(terminal);
      await this.options.registry.remove(session.id);
    } finally {
      this.removingSessionIds.delete(session.id);
    }
  }

  async handleTerminalOpened(terminal: ManagedTerminal): Promise<void> {
    const session = await this.findSessionForTerminalAsync(terminal);
    if (!session) {
      if (isManagedTerminal(terminal)) {
        terminal.dispose?.();
      }
      return;
    }

    this.registerTerminalSession(terminal, session.id);
    await this.options.registry.upsert({
      ...session,
      status: statusForAvailableTerminal(session),
      updatedAt: this.now()
    });
    this.options.onDidUpdateSession?.();
  }

  async handleTerminalStateChanged(terminal: ManagedTerminal): Promise<void> {
    if (!terminal.exitStatus) {
      return;
    }
    const session = await this.findSessionForTerminalAsync(terminal);
    if (!session) {
      return;
    }
    if (this.shouldKeepPersistentTerminalSession(session)) {
      await this.detachPersistentTerminalSession(session);
      return;
    }
    if (session.profileId === 'terminal') {
      return;
    }
    await this.removeSession(session.id);
  }

  async handleTerminalShellExecution(
    terminal: ManagedTerminal,
    execution: ShellExecutionLike,
    event: ShellExecutionEventLike = {}
  ): Promise<void> {
    const commandLine = execution.commandLine.value.trim();
    const agent = detectAgentCommand(commandLine);
    let session = await this.findSessionForTerminalAsync(terminal);
    if (session && isShellIntegrationBootstrapCommand(commandLine)) {
      return;
    }
    if (!session && agent) {
      session = await this.adoptAgentTerminal(terminal, execution, commandLine, agent);
    }
    if (!session) {
      return;
    }

    const processName = agent?.label ?? readCommandName(commandLine);
    const cwd = readCwd(execution.cwd)
      ?? readCwd(event.shellIntegration?.cwd)
      ?? readCwd(terminal.shellIntegration?.cwd)
      ?? session.cwd;
    const executionId = this.nextExecutionId++;
    const nextSession = await this.options.registry.upsert({
      ...session,
      profileId: agent?.provider ?? session.profileId,
      profileLabel: processName,
      provider: agent?.provider ?? 'terminal',
      model: agent?.model ?? session.model,
      context: session.profileId === 'terminal' || session.context === 'manual'
        ? 'manual'
        : session.context,
      cwd,
      commandLine,
      lastOutput: `Running ${commandLine}`,
      exitCode: undefined,
      exitReason: undefined,
      status: 'running',
      updatedAt: this.now()
    });
    this.activeExecutionIdBySessionId.set(nextSession.id, executionId);
    this.executionIdByExecution.set(execution as object, executionId);
    this.options.onDidUpdateSession?.();

    for await (const output of execution.read()) {
      await this.recordTerminalOutput(nextSession.id, output, executionId);
    }
  }

  async handleTerminalShellIntegrationChanged(
    terminal: ManagedTerminal,
    shellIntegration: ShellIntegrationLike
  ): Promise<void> {
    const session = await this.findSessionForTerminalAsync(terminal);
    const cwd = readCwd(shellIntegration.cwd);
    if (!session || !cwd || cwd === session.cwd) {
      return;
    }

    this.registerTerminalSession(terminal, session.id);
    await this.options.registry.upsert({
      ...session,
      cwd,
      updatedAt: this.now()
    });
    this.options.onDidUpdateSession?.();
  }

  async handleTerminalShellExecutionEnd(
    terminal: ManagedTerminal,
    execution: ShellExecutionLike,
    event: ShellExecutionEventLike = {}
  ): Promise<void> {
    const session = await this.findSessionForTerminalAsync(terminal);
    if (!session) {
      return;
    }

    const executionId = this.executionIdByExecution.get(execution as object);
    const activeExecutionId = this.activeExecutionIdBySessionId.get(session.id);
    if (executionId !== undefined && activeExecutionId !== undefined && executionId !== activeExecutionId) {
      return;
    }
    await (this.outputUpdateBySessionId.get(session.id) ?? Promise.resolve()).catch(() => undefined);
    if (executionId === undefined || this.activeExecutionIdBySessionId.get(session.id) === executionId) {
      this.activeExecutionIdBySessionId.delete(session.id);
    }
    this.agentProcessPidBySessionId.delete(session.id);

    const latestSession = this.options.registry.get(session.id) ?? session;
    const commandLine = execution.commandLine.value.trim();
    const resetManualTerminal = latestSession.context === 'manual';
    const cwd = readCwd(event.shellIntegration?.cwd)
      ?? readCwd(execution.cwd)
      ?? readCwd(terminal.shellIntegration?.cwd)
      ?? latestSession.cwd;
    const currentOutput = normalizeStoredAgentOutput(latestSession.lastOutput, latestSession.provider);
    const baseOutput = currentOutput && currentOutput !== `Running ${commandLine}`
      ? currentOutput
      : resetManualTerminal ? commandLine || 'Shell ready' : currentOutput;
    const lastOutput = resetManualTerminal
      ? formatCommandResultOutput(baseOutput || commandLine || 'Shell ready', event.exitCode)
      : baseOutput;
    await this.options.registry.upsert({
      ...latestSession,
      profileId: resetManualTerminal ? 'terminal' : latestSession.profileId,
      profileLabel: resetManualTerminal ? 'Terminal' : latestSession.profileLabel,
      provider: resetManualTerminal ? 'terminal' : latestSession.provider,
      model: resetManualTerminal ? 'shell' : latestSession.model,
      cwd,
      commandLine: resetManualTerminal ? undefined : latestSession.commandLine,
      lastOutput,
      exitCode: event.exitCode,
      exitReason: undefined,
      status: 'ready',
      updatedAt: this.now()
    });
    this.outputTrackerBySessionId.delete(session.id);
    this.outputUpdateBySessionId.delete(session.id);
    this.options.onDidUpdateSession?.();
  }

  private async scanTerminalProcessesNow(): Promise<void> {
    for (const terminal of this.options.terminalApi.terminals) {
      if (terminal.exitStatus || hasExtensionPseudoterminal(terminal)) {
        continue;
      }

      const shellPid = await readTerminalProcessId(terminal);
      if (shellPid === undefined) {
        continue;
      }

      const descendants = await this.processInspector.listDescendantProcesses(shellPid).catch(() => []);
      const detected = descendants
        .map((process) => detectAgentProcess(process))
        .find((process): process is DetectedAgentProcess => Boolean(process));
      const session = await this.findSessionForTerminalAsync(terminal);

      if (detected) {
        if (session) {
          await this.updateSessionFromDetectedProcess(session, terminal, shellPid, detected);
        } else {
          await this.adoptProcessDetectedTerminal(terminal, shellPid, detected);
        }
        continue;
      }

      if (session && this.agentProcessPidBySessionId.has(session.id)) {
        await this.resetProcessDetectedSession(session, terminal, shellPid);
      }
    }
  }

  private async updateSessionFromDetectedProcess(
    session: AgentSessionRecord,
    terminal: ManagedTerminal,
    shellPid: number,
    detected: DetectedAgentProcess
  ): Promise<void> {
    const latestSession = this.options.registry.get(session.id) ?? session;
    const hasActiveShellExecution = this.activeExecutionIdBySessionId.has(latestSession.id);
    const cwd = detected.cwd
      ?? await this.processInspector.readProcessCwd(detected.pid).catch(() => undefined)
      ?? readCwd(terminal.shellIntegration?.cwd)
      ?? await this.processInspector.readProcessCwd(shellPid).catch(() => undefined)
      ?? readCwd((terminal.creationOptions as { cwd?: unknown } | undefined)?.cwd)
      ?? latestSession.cwd;
    const currentOutput = normalizeStoredAgentOutput(latestSession.lastOutput, latestSession.provider);
    const runningOutput = formatDetectedProcessRunningOutput(detected);
    const lastOutput = hasActiveShellExecution
      ? currentOutput || runningOutput
      : shouldPreserveProcessScanOutput(currentOutput, latestSession.commandLine, detected.label)
      ? currentOutput
      : runningOutput;
    const nextSession = await this.options.registry.upsert({
      ...latestSession,
      profileId: detected.provider,
      profileLabel: detected.label,
      provider: detected.provider,
      model: detected.model,
      context: 'manual',
      cwd,
      commandLine: hasActiveShellExecution && latestSession.commandLine
        ? latestSession.commandLine
        : detected.commandLine,
      lastOutput,
      terminalPid: shellPid,
      status: hasActiveShellExecution ? latestSession.status : 'running',
      updatedAt: this.now()
    });
    this.agentProcessPidBySessionId.set(nextSession.id, detected.pid);
    this.registerTerminalSession(terminal, nextSession.id);
    this.options.onDidUpdateSession?.();
  }

  private async adoptProcessDetectedTerminal(
    terminal: ManagedTerminal,
    shellPid: number,
    detected: DetectedAgentProcess
  ): Promise<AgentSessionRecord> {
    const id = this.idFactory();
    const timestamp = this.now();
    const cwd = detected.cwd
      ?? await this.processInspector.readProcessCwd(detected.pid).catch(() => undefined)
      ?? readCwd(terminal.shellIntegration?.cwd)
      ?? await this.processInspector.readProcessCwd(shellPid).catch(() => undefined)
      ?? readCwd((terminal.creationOptions as { cwd?: unknown } | undefined)?.cwd)
      ?? uriToFsPath(this.options.workspaceFolderUri)
      ?? this.options.workspaceFolderUri;
    const session = await this.options.registry.upsert({
      id,
      profileId: detected.provider,
      profileLabel: detected.label,
      provider: detected.provider,
      model: detected.model,
      context: 'manual',
      workspaceFolderUri: this.options.workspaceFolderUri,
      cwd,
      remoteName: this.options.remoteName,
      terminalName: terminal.name,
      commandLine: detected.commandLine,
      lastOutput: formatDetectedProcessRunningOutput(detected),
      terminalPid: shellPid,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: 'running'
    });
    this.agentProcessPidBySessionId.set(session.id, detected.pid);
    this.registerTerminalSession(terminal, session.id);
    this.options.onDidUpdateSession?.();
    return session;
  }

  private async resetProcessDetectedSession(
    session: AgentSessionRecord,
    terminal: ManagedTerminal,
    shellPid: number
  ): Promise<void> {
    this.agentProcessPidBySessionId.delete(session.id);
    const latestSession = this.options.registry.get(session.id) ?? session;
    if (latestSession.context !== 'manual') {
      return;
    }

    const cwd = readCwd(terminal.shellIntegration?.cwd)
      ?? await this.processInspector.readProcessCwd(shellPid).catch(() => undefined)
      ?? readCwd((terminal.creationOptions as { cwd?: unknown } | undefined)?.cwd)
      ?? latestSession.cwd;
    const currentOutput = normalizeStoredAgentOutput(latestSession.lastOutput, latestSession.provider);
    const lastOutput = shouldPreserveProcessScanOutput(
      currentOutput,
      latestSession.commandLine,
      latestSession.profileLabel
    )
      ? currentOutput
      : 'Shell ready';
    await this.options.registry.upsert({
      ...latestSession,
      profileId: 'terminal',
      profileLabel: 'Terminal',
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      cwd,
      commandLine: undefined,
      lastOutput,
      terminalPid: shellPid,
      status: 'ready',
      updatedAt: this.now()
    });
    this.outputTrackerBySessionId.delete(session.id);
    this.outputUpdateBySessionId.delete(session.id);
    this.options.onDidUpdateSession?.();
  }

  async recordTerminalOutput(sessionId: string, output: string, executionId?: number): Promise<void> {
    if (!this.isCurrentExecution(sessionId, executionId)) {
      return;
    }
    const previous = this.outputUpdateBySessionId.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.applyTerminalOutput(sessionId, output, executionId));
    this.outputUpdateBySessionId.set(sessionId, next);
    await next;
  }

  private async applyTerminalOutput(sessionId: string, output: string, executionId?: number): Promise<void> {
    if (!this.isCurrentExecution(sessionId, executionId)) {
      return;
    }
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return;
    }

    const snapshot = await this.getOutputTracker(session).push(output);
    await this.options.registry.upsert({
      ...session,
      status: snapshot.status,
      lastOutput: snapshot.lastOutput || normalizeStoredAgentOutput(session.lastOutput, session.provider),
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

    if (this.shouldKeepPersistentTerminalSession(session)) {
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
      persistentSessionKiller: this.persistentSessionKiller,
      onOutput: (sessionId, data) => this.recordTerminalOutput(sessionId, data),
      onDimensionsChange: (sessionId, dimensions) => this.resizeOutputTracker(sessionId, dimensions),
      onExit: (sessionId, exit) => this.handlePtyExit(sessionId, exit)
    });
  }

  private createManagedShellPty(options: {
    sessionId: string;
    cwd: string;
    env: Record<string, string>;
    initialActiveCommandLine?: string;
  }): ManagedShellPseudoterminal {
    return new ManagedShellPseudoterminal({
      sessionId: options.sessionId,
      cwd: options.cwd,
      env: mergeProcessEnv(options.env),
      persistentSessionName: this.useTmuxPersistence
        ? createPersistentSessionName(options.sessionId)
        : undefined,
      persistentSessionKiller: this.persistentSessionKiller,
      initialActiveCommandLine: options.initialActiveCommandLine,
      ptyFactory: this.ptyFactory,
      onOutput: (sessionId, data) => this.recordTerminalOutput(sessionId, data),
      onDimensionsChange: (sessionId, dimensions) => this.resizeOutputTracker(sessionId, dimensions),
      onCommandStart: (sessionId, event) => this.handleManagedShellCommandStart(sessionId, event),
      onCommandEnd: (sessionId, event) => this.handleManagedShellCommandEnd(sessionId, event),
      onCwdChange: (sessionId, event) => this.handleManagedShellCwdChange(sessionId, event),
      onExit: (sessionId, exit) => this.handlePtyExit(sessionId, exit)
    });
  }

  private async handleManagedShellCommandStart(
    sessionId: string,
    event: ManagedShellCommandStartEvent
  ): Promise<void> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return;
    }

    const commandLine = event.commandLine.trim();
    if (
      !commandLine
      || isShellIntegrationBootstrapCommand(commandLine)
      || isTerminalProtocolJunkCommand(commandLine)
    ) {
      return;
    }

    await (this.outputUpdateBySessionId.get(sessionId) ?? Promise.resolve()).catch(() => undefined);
    this.outputTrackerBySessionId.delete(sessionId);
    this.outputUpdateBySessionId.delete(sessionId);

    const agent = detectAgentCommand(commandLine);
    const processName = agent?.label ?? readCommandName(commandLine);
    const cwd = inferCwdFromCommandLine(commandLine, session.cwd) ?? session.cwd;
    const executionId = this.nextExecutionId++;
    const nextSession = await this.options.registry.upsert({
      ...session,
      profileId: agent?.provider ?? 'terminal',
      profileLabel: processName,
      provider: agent?.provider ?? 'terminal',
      model: agent?.model ?? 'shell',
      context: 'manual',
      cwd,
      commandLine,
      lastOutput: `Running ${commandLine}`,
      exitCode: undefined,
      exitReason: undefined,
      status: 'running',
      updatedAt: this.now()
    });
    this.activeExecutionIdBySessionId.set(nextSession.id, executionId);
    this.options.onDidUpdateSession?.();
  }

  private async handleManagedShellCwdChange(
    sessionId: string,
    event: ManagedShellCwdChangeEvent
  ): Promise<void> {
    const session = this.options.registry.get(sessionId);
    if (!session || !event.cwd || event.cwd === session.cwd) {
      return;
    }

    await this.options.registry.upsert({
      ...session,
      cwd: event.cwd,
      updatedAt: this.now()
    });
    this.options.onDidUpdateSession?.();
  }

  private async handleManagedShellCommandEnd(
    sessionId: string,
    event: ManagedShellCommandEndEvent
  ): Promise<void> {
    const session = this.options.registry.get(sessionId);
    if (!session) {
      return;
    }

    await (this.outputUpdateBySessionId.get(session.id) ?? Promise.resolve()).catch(() => undefined);
    this.activeExecutionIdBySessionId.delete(session.id);
    this.agentProcessPidBySessionId.delete(session.id);

    const latestSession = this.options.registry.get(session.id) ?? session;
    const currentOutput = normalizeStoredAgentOutput(latestSession.lastOutput, latestSession.provider);
    const baseOutput = currentOutput && currentOutput !== `Running ${event.commandLine}`
      ? currentOutput
      : event.commandLine || 'Shell ready';
    await this.options.registry.upsert({
      ...latestSession,
      profileId: 'terminal',
      profileLabel: 'Terminal',
      provider: 'terminal',
      model: 'shell',
      context: 'manual',
      cwd: event.cwd || latestSession.cwd,
      commandLine: undefined,
      lastOutput: formatCommandResultOutput(baseOutput, event.exitCode),
      exitCode: event.exitCode,
      exitReason: undefined,
      status: 'ready',
      updatedAt: this.now()
    });
    this.outputTrackerBySessionId.delete(session.id);
    this.outputUpdateBySessionId.delete(session.id);
    this.options.onDidUpdateSession?.();
  }

  private recreateTerminal(session: AgentSessionRecord): ManagedTerminal | undefined {
    if (!session.commandLine) {
      return undefined;
    }

    const env = {
      MULTI_AGENT_SESSION_ID: session.id,
      MULTI_AGENT_PROFILE: session.profileId,
      MULTI_AGENT_PROVIDER: session.provider,
      MULTI_AGENT_MODEL: session.model
    };
    const commandLine = normalizeDirectAgentCommandLine(session.provider, session.commandLine);
    const command = splitCommandLine(commandLine);
    const pty = this.createAgentPty({
      sessionId: session.id,
      commandLine,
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
    this.registerTerminalSession(terminal, session.id);
    return terminal;
  }

  private recreatePlainTerminal(
    session: AgentSessionRecord,
    initialActiveCommandLine?: string
  ): ManagedTerminal {
    const env = {
      MULTI_AGENT_SESSION_ID: session.id,
      MULTI_AGENT_PROFILE: 'terminal',
      MULTI_AGENT_PROVIDER: 'terminal',
      MULTI_AGENT_MODEL: 'shell'
    };
    const pty = this.createManagedShellPty({
      sessionId: session.id,
      cwd: session.cwd,
      env,
      initialActiveCommandLine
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
    this.registerTerminalSession(terminal, session.id);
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

  private isCurrentExecution(sessionId: string, executionId: number | undefined): boolean {
    return executionId === undefined
      || this.activeExecutionIdBySessionId.get(sessionId) === executionId;
  }

  private registerTerminalSession(terminal: ManagedTerminal, sessionId: string): void {
    this.terminalBySessionId.set(sessionId, terminal);
    this.sessionIdByTerminal.set(terminal, sessionId);
    void this.rememberTerminalProcessId(terminal, sessionId);
  }

  private async rememberTerminalProcessId(
    terminal: ManagedTerminal,
    sessionId: string
  ): Promise<void> {
    const processId = await readTerminalProcessId(terminal);
    if (processId === undefined) {
      return;
    }
    this.processIdBySessionId.set(sessionId, processId);
    this.sessionIdByProcessId.set(processId, sessionId);
    const session = this.options.registry.get(sessionId);
    if (session && session.terminalPid !== processId) {
      await this.options.registry.upsert({
        ...session,
        terminalPid: processId
      });
    }
  }

  private clearRuntimeSessionState(sessionId: string): void {
    const processId = this.processIdBySessionId.get(sessionId);
    if (processId !== undefined && this.sessionIdByProcessId.get(processId) === sessionId) {
      this.sessionIdByProcessId.delete(processId);
    }
    this.processIdBySessionId.delete(sessionId);
    this.activeExecutionIdBySessionId.delete(sessionId);
    this.agentProcessPidBySessionId.delete(sessionId);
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

  private shouldKeepPersistentAgentSession(session: AgentSessionRecord): boolean {
    return !isPlainTerminalSession(session)
      && Boolean(session.commandLine)
      && isExtensionManagedTerminalSession(session)
      && this.shouldKeepPersistentSession(session.id);
  }

  private shouldKeepPersistentManagedShellSession(session: AgentSessionRecord): boolean {
    return isPlainTerminalSession(session)
      && isRestorableManagedShellCommand(session.commandLine)
      && this.shouldKeepPersistentSession(session.id);
  }

  private shouldKeepPersistentTerminalSession(session: AgentSessionRecord): boolean {
    return this.shouldKeepPersistentAgentSession(session)
      || this.shouldKeepPersistentManagedShellSession(session);
  }

  private async detachPersistentTerminalSession(session: AgentSessionRecord): Promise<void> {
    this.ptyBySessionId.get(session.id)?.close();
    this.clearRuntimeSessionState(session.id);
    await this.markSessionReconnecting(session);
  }

  private canRecreateSavedTerminal(session: AgentSessionRecord): boolean {
    return Boolean(
      session.commandLine
      && !isPlainTerminalSession(session)
      && isExtensionManagedTerminalSession(session)
      && this.shouldKeepPersistentSession(session.id)
    );
  }

  private killPersistentSession(session: AgentSessionRecord): void {
    if (!this.useTmuxPersistence || !isExtensionManagedTerminalSession(session)) {
      return;
    }
    this.persistentSessionKiller(createPersistentSessionName(session.id));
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

  private async adoptAgentTerminal(
    terminal: ManagedTerminal,
    execution: ShellExecutionLike,
    commandLine: string,
    agent: { provider: string; label: string; model: string }
  ): Promise<AgentSessionRecord> {
    const id = this.idFactory();
    const timestamp = this.now();
    const cwd = readCwd(execution.cwd)
      ?? readCwd(terminal.shellIntegration?.cwd)
      ?? readCwd((terminal.creationOptions as { cwd?: unknown } | undefined)?.cwd)
      ?? uriToFsPath(this.options.workspaceFolderUri)
      ?? this.options.workspaceFolderUri;
    const session = await this.options.registry.upsert({
      id,
      profileId: agent.provider,
      profileLabel: agent.label,
      provider: agent.provider,
      model: agent.model,
      context: 'manual',
      workspaceFolderUri: this.options.workspaceFolderUri,
      cwd,
      remoteName: this.options.remoteName,
      terminalName: terminal.name,
      commandLine,
      lastOutput: `Running ${commandLine}`,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: 'running'
    });
    this.registerTerminalSession(terminal, id);
    return session;
  }

  private findTerminal(session: AgentSessionRecord): ManagedTerminal | undefined {
    return this.options.terminalApi.terminals.find((terminal) => {
      const sessionId = getTerminalSessionId(terminal);
      return sessionId === session.id || terminal.name === session.terminalName;
    });
  }

  private async findSessionForTerminalAsync(terminal: ManagedTerminal): Promise<AgentSessionRecord | undefined> {
    const directSession = this.findSessionForTerminal(terminal);
    if (directSession) {
      return directSession;
    }

    const processId = await readTerminalProcessId(terminal);
    if (processId === undefined) {
      return undefined;
    }

    const mappedSessionId = this.sessionIdByProcessId.get(processId);
    if (mappedSessionId) {
      const mappedSession = this.options.registry.get(mappedSessionId);
      if (mappedSession) {
        this.registerTerminalSession(terminal, mappedSession.id);
        return mappedSession;
      }
    }

    const persistedSession = this.options.registry.list().find((candidate) => candidate.terminalPid === processId);
    if (persistedSession) {
      this.registerTerminalSession(terminal, persistedSession.id);
      return persistedSession;
    }

    for (const [sessionId, sessionTerminal] of this.terminalBySessionId.entries()) {
      const sessionProcessId = this.processIdBySessionId.get(sessionId)
        ?? await readTerminalProcessId(sessionTerminal);
      if (sessionProcessId !== processId) {
        continue;
      }
      const session = this.options.registry.get(sessionId);
      if (!session) {
        continue;
      }
      this.processIdBySessionId.set(sessionId, processId);
      this.registerTerminalSession(terminal, session.id);
      return session;
    }

    return undefined;
  }

  private findSessionForTerminal(terminal: ManagedTerminal): AgentSessionRecord | undefined {
    const sessionId = getTerminalSessionId(terminal) ?? this.sessionIdByTerminal.get(terminal);
    return sessionId
      ? this.options.registry.get(sessionId)
      : undefined;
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
  if (options && 'env' in options && options.env?.MULTI_AGENT_SESSION_ID) {
    return options.env.MULTI_AGENT_SESSION_ID;
  }
  return parseManagedTerminalSessionId(terminal.name);
}

function parseManagedTerminalSessionId(name: string): string | undefined {
  const match = /^(?:Agent: .+|Terminal) \[([^\]]+)\]$/.exec(name);
  return match?.[1];
}

function isManagedTerminal(terminal: ManagedTerminal): boolean {
  return getTerminalSessionId(terminal) !== undefined;
}

function isExtensionManagedTerminalSession(session: AgentSessionRecord): boolean {
  return isPlainTerminalSession(session)
    || /^Agent: .+ \[[^\]]+\]$/.test(session.terminalName);
}

function isRestorableManagedShellCommand(commandLine: string | undefined): commandLine is string {
  return Boolean(
    commandLine
    && !isShellSourceLikeCommand(commandLine)
    && !isTerminalProtocolJunkCommand(commandLine)
  );
}

function hasExtensionPseudoterminal(terminal: ManagedTerminal): boolean {
  const options = terminal.creationOptions as TerminalOptions | undefined;
  return Boolean(options && 'pty' in options && options.pty);
}

function isPlainTerminalSession(session: AgentSessionRecord): boolean {
  return /^Terminal \[[^\]]+\]$/.test(session.terminalName)
    || session.profileId === 'terminal';
}

function shouldPreserveProcessScanOutput(
  output: string,
  commandLine: string | undefined,
  profileLabel?: string
): boolean {
  return Boolean(
    output
    && output !== 'Shell ready'
    && !isProcessScanRunningOutput(output, commandLine, profileLabel)
  );
}

function isProcessScanRunningOutput(
  output: string,
  commandLine: string | undefined,
  profileLabel?: string
): boolean {
  if (commandLine && output === `Running ${commandLine}`) {
    return true;
  }
  if (profileLabel && output === `Running ${profileLabel}`) {
    return true;
  }
  return false;
}

function inferCwdFromCommandLine(commandLine: string, currentCwd: string): string | undefined {
  let inferredCwd = currentCwd;
  let changed = false;
  for (const segment of splitShellCommandSegments(commandLine)) {
    let executable: string;
    let args: string[];
    try {
      ({ executable, args } = splitCommandLine(segment));
    } catch {
      return changed ? inferredCwd : undefined;
    }

    const binary = executable.split(/[\\/]/).at(-1)?.toLowerCase() ?? executable.toLowerCase();
    if (binary !== 'cd') {
      return changed ? inferredCwd : undefined;
    }

    const nextCwd = resolveCdTarget(inferredCwd, args[0]);
    if (!nextCwd) {
      return changed ? inferredCwd : undefined;
    }
    inferredCwd = nextCwd;
    changed = true;
  }
  return changed ? inferredCwd : undefined;
}

function resolveCdTarget(currentCwd: string, target: string | undefined): string | undefined {
  if (!target || target === '-' || target.startsWith('~')) {
    return undefined;
  }
  return path.isAbsolute(target)
    ? path.normalize(target)
    : path.normalize(path.join(currentCwd, target));
}

function formatDetectedProcessRunningOutput(detected: DetectedAgentProcess): string {
  return `Running ${isNodeAgentWrapperCommand(detected.commandLine) ? detected.label : detected.commandLine}`;
}

function isNodeAgentWrapperCommand(commandLine: string): boolean {
  let executable = '';
  try {
    ({ executable } = splitCommandLine(commandLine));
  } catch {
    return false;
  }
  const binary = executable.split(/[\\/]/).at(-1)?.toLowerCase() ?? executable.toLowerCase();
  return binary === 'node' || binary === 'nodejs';
}

function formatCommandResultOutput(output: string, exitCode: number | undefined): string {
  if (exitCode === undefined) {
    return output;
  }
  return `${stripExistingExitSuffix(output || 'Shell ready')} · exit ${exitCode}`;
}

function stripExistingExitSuffix(output: string): string {
  return output.replace(/\s+·\s+exit\s+-?\d+$/i, '');
}

function resetPlainTerminalSession(session: AgentSessionRecord): AgentSessionRecord {
  return {
    ...session,
    profileId: 'terminal',
    profileLabel: 'Terminal',
    provider: 'terminal',
    model: 'shell',
    context: 'manual',
    commandLine: undefined,
    lastOutput: 'Shell ready'
  };
}

function statusForAvailableTerminal(session: AgentSessionRecord): AgentSessionRecord['status'] {
  if (isPlainTerminalSession(session) && !session.commandLine) {
    return 'ready';
  }
  if (session.status === 'reconnecting') {
    return 'running';
  }
  if (session.profileId === 'terminal' && !session.commandLine) {
    return 'ready';
  }
  return session.status;
}

function statusForRecreatedTerminal(session: AgentSessionRecord): AgentSessionRecord['status'] {
  return isPlainTerminalSession(session) && !session.commandLine ? 'ready' : 'running';
}

function normalizeDirectAgentCommandLine(provider: string, commandLine: string): string {
  let executable: string;
  let args: string[];
  try {
    ({ executable, args } = splitCommandLine(commandLine));
  } catch {
    return commandLine;
  }

  if (!isCodexCommand(provider, executable) || args.includes('--no-alt-screen')) {
    return commandLine;
  }

  return insertFlagAfterExecutable(commandLine, '--no-alt-screen');
}

function isCodexCommand(provider: string, executable: string): boolean {
  const binary = executable.split(/[\\/]/).at(-1)?.toLowerCase() ?? executable.toLowerCase();
  return provider.toLowerCase() === 'codex' || binary === 'codex';
}

function insertFlagAfterExecutable(commandLine: string, flag: string): string {
  const trimmed = commandLine.trim();
  const executableEnd = findExecutableTokenEnd(trimmed);
  const executable = trimmed.slice(0, executableEnd);
  const rest = trimmed.slice(executableEnd).trimStart();
  return rest ? `${executable} ${flag} ${rest}` : `${executable} ${flag}`;
}

function findExecutableTokenEnd(commandLine: string): number {
  let quote: '"' | "'" | undefined;
  let escaping = false;

  for (let index = 0; index < commandLine.length; index += 1) {
    const char = commandLine[index];
    if (escaping) {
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
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      return index;
    }
  }

  return commandLine.length;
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

async function readTerminalProcessId(terminal: ManagedTerminal): Promise<number | undefined> {
  if (!terminal.processId) {
    return undefined;
  }
  try {
    const processId = await terminal.processId;
    return typeof processId === 'number' ? processId : undefined;
  } catch {
    return undefined;
  }
}

function readCwd(value: unknown): string | undefined {
  if (!value) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value || undefined;
  }
  if (typeof value === 'object') {
    const candidate = value as {
      fsPath?: unknown;
      path?: unknown;
      toString?: () => string;
    };
    if (typeof candidate.fsPath === 'string' && candidate.fsPath) {
      return candidate.fsPath;
    }
    if (typeof candidate.path === 'string' && candidate.path) {
      return candidate.path;
    }
    const stringValue = candidate.toString?.();
    if (stringValue && stringValue !== '[object Object]') {
      return uriToFsPath(stringValue) ?? stringValue;
    }
  }
  return undefined;
}

function uriToFsPath(uri: string): string | undefined {
  if (!uri.startsWith('file://')) {
    return undefined;
  }
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return uri.replace(/^file:\/\//, '');
  }
}

function readCommandName(commandLine: string): string {
  try {
    const { executable } = splitCommandLine(commandLine);
    return executable.split(/[\\/]/).at(-1) || executable || 'Terminal';
  } catch {
    return 'Terminal';
  }
}
