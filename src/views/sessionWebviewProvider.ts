import type * as vscode from 'vscode';

import type { AgentSessionRecord } from '../domain/session.js';
import { isActiveStatus } from '../domain/session.js';
import type { SessionRegistry } from '../services/sessionRegistry.js';
import {
  renderSessionsHtml,
  type SessionWebviewItemModel,
  toSessionWebviewItemModel
} from './sessionWebview.js';

export interface SessionWebviewProviderOptions {
  vscode: typeof vscode;
  registry: SessionRegistry;
  extensionUri: vscode.Uri;
  onOpenSession: (sessionId: string) => boolean | void | Promise<boolean | void>;
  onRemoveSession: (sessionId: string) => void | Promise<void>;
  onNewSession: () => AgentSessionRecord | undefined | void | Promise<AgentSessionRecord | undefined | void>;
  onRefresh: () => void | Promise<void>;
}

type WebviewMessage = {
  command?: string;
  sessionId?: string;
};

type SessionOutputPatch = {
  id: string;
  output: string;
  tooltip: string;
};

type RenderSnapshot = {
  structuralSignature: string;
  outputsBySessionId: Map<string, Pick<SessionOutputPatch, 'output' | 'tooltip'>>;
};

const REFRESH_THROTTLE_MS = 60;

export class SessionWebviewProvider implements vscode.WebviewViewProvider {
  private webviewView: vscode.WebviewView | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private hasPendingRefresh = false;
  private lastRenderSnapshot: RenderSnapshot | undefined;
  private selectedSessionId: string | undefined;

  constructor(private readonly options: SessionWebviewProviderOptions) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.webviewView = webviewView;
    this.lastRenderSnapshot = undefined;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        this.options.vscode.Uri.joinPath(this.options.extensionUri, 'resources')
      ]
    };
    webviewView.webview.onDidReceiveMessage((message: WebviewMessage) => {
      void this.handleMessage(message);
    });
    this.renderNow();
  }

  refresh(): void {
    if (!this.webviewView) {
      return;
    }
    if (this.refreshTimer) {
      this.hasPendingRefresh = true;
      return;
    }
    this.renderNow();
    this.scheduleRefreshWindow();
  }

  private scheduleRefreshWindow(): void {
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (!this.hasPendingRefresh) {
        return;
      }
      this.hasPendingRefresh = false;
      this.renderNow();
      this.scheduleRefreshWindow();
    }, REFRESH_THROTTLE_MS);
  }

  selectSession(sessionId: string | undefined): void {
    this.selectedSessionId = sessionId;
  }

  private renderNow(): void {
    if (!this.webviewView) {
      return;
    }

    const webview = this.webviewView.webview;
    const sessions = this.getSessions();
    const items = sessions.map(toSessionWebviewItemModel);
    const nextSnapshot = createRenderSnapshot(items, this.selectedSessionId);
    const outputPatch = createOutputPatch(this.lastRenderSnapshot, nextSnapshot);
    this.webviewView.badge = createUnreadBadge(sessions);
    if (outputPatch && typeof webview.postMessage === 'function') {
      this.lastRenderSnapshot = nextSnapshot;
      if (outputPatch.length > 0) {
        void webview.postMessage({
          command: 'patchSessionOutput',
          updates: outputPatch
        });
      }
      return;
    }

    webview.html = renderSessionsHtml({
      items,
      codexIconUri: this.iconUri(webview, 'codex.svg'),
      claudeIconUri: this.iconUri(webview, 'claude.svg'),
      agentIconUri: this.iconUri(webview, 'agent.svg'),
      selectedSessionId: this.selectedSessionId,
      nonce: createNonce(),
      cspSource: webview.cspSource
    });
    this.lastRenderSnapshot = nextSnapshot;
  }

  private getSessions(): AgentSessionRecord[] {
    return this.options.registry
      .list()
      .filter((session) => isActiveStatus(session.status))
      .sort((left, right) => (
        left.cwd.localeCompare(right.cwd)
        || left.createdAt.localeCompare(right.createdAt)
        || left.id.localeCompare(right.id)
      ));
  }

  private iconUri(webview: vscode.Webview, fileName: string): string {
    return webview.asWebviewUri(
      this.options.vscode.Uri.joinPath(
        this.options.extensionUri,
        'resources',
        'icons',
        fileName
      )
    ).toString();
  }

  private async handleMessage(message: WebviewMessage): Promise<void> {
    switch (message.command) {
      case 'open':
        this.selectedSessionId = message.sessionId;
        this.renderNow();
        {
          const sessionId = message.sessionId ?? '';
          const opened = await this.options.onOpenSession(sessionId);
          if (opened === false && this.selectedSessionId === message.sessionId) {
            this.selectedSessionId = undefined;
          } else if (sessionId) {
            await this.options.registry.markRead(sessionId);
          }
        }
        break;
      case 'close':
        if (this.selectedSessionId === message.sessionId) {
          this.selectedSessionId = undefined;
        }
        await this.options.onRemoveSession(message.sessionId ?? '');
        break;
      case 'new':
        {
          const session = await this.options.onNewSession();
          if (session?.id) {
            this.selectedSessionId = session.id;
          }
        }
        break;
      case 'refresh':
        await this.options.onRefresh();
        break;
      default:
        return;
    }
    this.renderNow();
  }
}

function createRenderSnapshot(
  items: SessionWebviewItemModel[],
  selectedSessionId: string | undefined
): RenderSnapshot {
  return {
    structuralSignature: JSON.stringify({
      selectedSessionId: selectedSessionId ?? null,
      items: items.map((item) => ({
        id: item.id,
        provider: item.provider,
        providerIcon: item.providerIcon,
        status: item.status,
        statusLabel: item.statusLabel,
        profileLabel: item.profileLabel,
        hasUnread: item.hasUnread === true,
        title: item.title,
        meta: item.meta
      }))
    }),
    outputsBySessionId: new Map(items.map((item) => [
      item.id,
      {
        output: item.output,
        tooltip: item.tooltip
      }
    ]))
  };
}

function createOutputPatch(
  previous: RenderSnapshot | undefined,
  next: RenderSnapshot
): SessionOutputPatch[] | undefined {
  if (!previous || previous.structuralSignature !== next.structuralSignature) {
    return undefined;
  }

  const updates: SessionOutputPatch[] = [];
  for (const [id, output] of next.outputsBySessionId.entries()) {
    const previousOutput = previous.outputsBySessionId.get(id);
    if (
      previousOutput
      && previousOutput.output === output.output
      && previousOutput.tooltip === output.tooltip
    ) {
      continue;
    }

    updates.push({
      id,
      output: output.output,
      tooltip: output.tooltip
    });
  }
  return updates;
}

function createNonce(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let value = '';
  for (let index = 0; index < 32; index += 1) {
    value += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return value;
}

function createUnreadBadge(sessions: AgentSessionRecord[]): vscode.ViewBadge | undefined {
  const unreadCount = sessions.filter((session) => session.hasUnread).length;
  if (unreadCount === 0) {
    return undefined;
  }

  return {
    value: unreadCount,
    tooltip: `${unreadCount} unread agent update${unreadCount === 1 ? '' : 's'}`
  };
}
