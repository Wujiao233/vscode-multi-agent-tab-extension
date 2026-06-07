import * as vscode from 'vscode';

import type { AgentProfileDefinition } from './services/agentDefinitions.js';
import { loadAgentProfiles } from './services/agentDefinitions.js';
import { createWorkspaceKey, SessionRegistry } from './services/sessionRegistry.js';
import { TerminalManager, type ManagedTerminal, type ShellExecutionEventLike, type ShellExecutionLike, type ShellIntegrationLike, type TerminalApi, type TerminalOptions } from './services/terminalManager.js';
import { SessionWebviewProvider } from './views/sessionWebviewProvider.js';

type CommandArgument = string | { id?: string } | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const registry = new SessionRegistry(
    context.workspaceState,
    createWorkspaceKey(getWorkspaceIdentity(), vscode.env.remoteName)
  );
  let viewProvider: SessionWebviewProvider;
  const terminalManager = new TerminalManager({
    registry,
    terminalApi: createVsCodeTerminalApi(),
    workspaceFolderUri: getPrimaryWorkspaceUri(),
    remoteName: vscode.env.remoteName,
    terminalLocation: vscode.TerminalLocation.Editor,
    autoDetectTerminalAgents: getBooleanSetting('autoDetectTerminalAgents', true),
    onDidUpdateSession: () => viewProvider.refresh()
  });
  viewProvider = new SessionWebviewProvider({
    vscode,
    registry,
    extensionUri: context.extensionUri,
    onOpenSession: async (sessionId) => {
      const opened = await terminalManager.openSession(sessionId);
      if (!opened) {
        void vscode.window.showWarningMessage('Agent session terminal is not available.');
      }
      return opened;
    },
    onRemoveSession: async (sessionId) => {
      await terminalManager.removeSession(sessionId);
    },
    onNewSession: async () => {
      return newSession(terminalManager);
    },
    onRefresh: async () => {
      await terminalManager.reconcileOnActivate();
    }
  });

  context.subscriptions.push(
    terminalManager.startProcessMonitoring(),
    vscode.window.registerWebviewViewProvider('multiAgentSessions.sessions', viewProvider, {
      webviewOptions: {
        retainContextWhenHidden: true
      }
    }),
    vscode.window.onDidCloseTerminal((terminal) => {
      void terminalManager.handleTerminalClosed(terminal as ManagedTerminal)
        .then(() => viewProvider.refresh());
    }),
    vscode.window.onDidOpenTerminal((terminal) => {
      void terminalManager.handleTerminalOpened(terminal as ManagedTerminal)
        .then(() => terminalManager.scanTerminalProcesses())
        .then(() => viewProvider.refresh());
    }),
    vscode.window.onDidChangeTerminalState((terminal) => {
      void terminalManager.handleTerminalStateChanged(terminal as ManagedTerminal)
        .then(() => viewProvider.refresh());
    }),
    vscode.window.onDidStartTerminalShellExecution((event) => {
      void terminalManager.handleTerminalShellExecution(
        event.terminal as ManagedTerminal,
        event.execution as ShellExecutionLike,
        { shellIntegration: event.shellIntegration as ShellIntegrationLike } satisfies ShellExecutionEventLike
      );
    }),
    vscode.window.onDidEndTerminalShellExecution((event) => {
      void terminalManager.handleTerminalShellExecutionEnd(
        event.terminal as ManagedTerminal,
        event.execution as ShellExecutionLike,
        {
          shellIntegration: event.shellIntegration as ShellIntegrationLike,
          exitCode: event.exitCode
        } satisfies ShellExecutionEventLike
      );
    }),
    vscode.window.onDidChangeTerminalShellIntegration((event) => {
      void terminalManager.handleTerminalShellIntegrationChanged(
        event.terminal as ManagedTerminal,
        event.shellIntegration as ShellIntegrationLike
      )
        .then(() => terminalManager.scanTerminalProcesses())
        .then(() => viewProvider.refresh());
    }),
    vscode.commands.registerCommand('multiAgentSessions.focus', async () => {
      await vscode.commands.executeCommand('multiAgentSessions.sessions.focus');
    }),
    vscode.commands.registerCommand('multiAgentSessions.newSession', async () => {
      const session = await newSession(terminalManager);
      if (session) {
        viewProvider.selectSession(session.id);
        viewProvider.refresh();
      }
    }),
    vscode.commands.registerCommand('multiAgentSessions.openSession', async (arg?: CommandArgument) => {
      const id = extractSessionId(arg);
      const opened = await terminalManager.openSession(id);
      if (!opened) {
        void vscode.window.showWarningMessage('Agent session terminal is not available.');
      }
      if (opened) {
        viewProvider.selectSession(id);
        await registry.markRead(id);
      }
      viewProvider.refresh();
    }),
    vscode.commands.registerCommand('multiAgentSessions.stopSession', async (arg?: CommandArgument) => {
      await terminalManager.stopSession(extractSessionId(arg));
      viewProvider.refresh();
    }),
    vscode.commands.registerCommand('multiAgentSessions.restartSession', async (arg?: CommandArgument) => {
      const id = extractSessionId(arg);
      const session = registry.get(id);
      if (!session) {
        return;
      }
      const profile = getAgentProfiles().find((candidate) => candidate.id === session.profileId);
      if (!profile) {
        void vscode.window.showErrorMessage(`Agent profile "${session.profileId}" is not configured.`);
        return;
      }

      await terminalManager.restartSession(id, profile);
      viewProvider.refresh();
    }),
    vscode.commands.registerCommand('multiAgentSessions.removeSession', async (arg?: CommandArgument) => {
      const id = extractSessionId(arg);
      await terminalManager.removeSession(id);
      viewProvider.refresh();
    }),
    vscode.commands.registerCommand('multiAgentSessions.refresh', async () => {
      await terminalManager.reconcileOnActivate();
      await terminalManager.scanTerminalProcesses();
      viewProvider.refresh();
    })
  );

  if (getBooleanSetting('autoReconnectOnReload', true)) {
    await terminalManager.reconcileOnActivate();
    await terminalManager.scanTerminalProcesses();
  }
}

export function deactivate(): void {
  // VS Code owns terminal process persistence; metadata is kept in workspaceState.
}

async function newSession(terminalManager: TerminalManager) {
  const target = await pickSessionTarget();
  if (!target) {
    return undefined;
  }

  const cwd = pickCwd();
  if (!cwd) {
    void vscode.window.showWarningMessage('Open a workspace folder before starting an agent session.');
    return undefined;
  }

  try {
    if (target.kind === 'terminal') {
      return await terminalManager.startTerminalSession({ cwd });
    }
    return await terminalManager.startSession(target.profile, { cwd });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Failed to start ${target.label}: ${message}`);
    return undefined;
  }
}

type NewSessionTarget =
  | { kind: 'terminal'; label: string }
  | { kind: 'profile'; label: string; profile: AgentProfileDefinition };

async function pickSessionTarget(): Promise<NewSessionTarget | undefined> {
  const profiles = getAgentProfiles();
  const pick = await vscode.window.showQuickPick(
    [
      {
        label: 'Terminal',
        description: 'plain shell',
        detail: 'Start an ordinary terminal. If you run codex or claude later, this item will update to that agent.',
        target: { kind: 'terminal', label: 'Terminal' } satisfies NewSessionTarget
      },
      ...profiles.map((profile) => ({
        label: profile.label,
        description: profile.provider,
        detail: `${profile.commandLine}\nModel: ${profile.model} · Context: ${profile.context}`,
        target: { kind: 'profile', label: profile.label, profile } satisfies NewSessionTarget
      }))
    ],
    {
      title: 'Start Agent Session',
      placeHolder: 'Choose an agent profile or plain terminal'
    }
  );

  return pick?.target;
}

function pickCwd(): string | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    return undefined;
  }

  return resolveCwd(folders[0]);
}

function resolveCwd(folder: vscode.WorkspaceFolder): string {
  const configured = getStringSetting('defaultCwd', '${workspaceFolder}');
  return configured.replaceAll('${workspaceFolder}', folder.uri.fsPath);
}

function getAgentProfiles(): AgentProfileDefinition[] {
  const config = vscode.workspace.getConfiguration('multiAgentSessions');
  return loadAgentProfiles({
    profiles: config.get('profiles', []),
    agents: config.get('agents', []),
    agentEnv: config.get('agentEnv', {})
  });
}

function getWorkspaceIdentity(): string {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    return vscode.workspace.workspaceFile?.toString() ?? 'empty-workspace';
  }
  return folders.map((folder) => folder.uri.toString()).join('|');
}

function getPrimaryWorkspaceUri(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.toString()
    ?? vscode.workspace.workspaceFile?.toString()
    ?? 'empty-workspace';
}

function getBooleanSetting(key: string, defaultValue: boolean): boolean {
  return vscode.workspace.getConfiguration('multiAgentSessions').get(key, defaultValue);
}

function getStringSetting(key: string, defaultValue: string): string {
  return vscode.workspace.getConfiguration('multiAgentSessions').get(key, defaultValue);
}

function extractSessionId(arg: CommandArgument): string {
  if (typeof arg === 'string') {
    return arg;
  }
  return arg?.id ?? '';
}

function createVsCodeTerminalApi(): TerminalApi {
  return {
    get terminals() {
      return vscode.window.terminals as readonly ManagedTerminal[];
    },
    createTerminal(options: TerminalOptions): ManagedTerminal {
      if (options.pty) {
        return vscode.window.createTerminal({
          name: options.name,
          pty: options.pty as vscode.Pseudoterminal,
          location: options.location as vscode.TerminalLocation,
          isTransient: options.isTransient
        }) as ManagedTerminal;
      }

      return vscode.window.createTerminal({
        name: options.name,
        shellPath: options.shellPath,
        shellArgs: options.shellArgs,
        cwd: options.cwd,
        env: options.env,
        location: options.location as vscode.TerminalLocation,
        isTransient: options.isTransient
      }) as ManagedTerminal;
    }
  };
}
