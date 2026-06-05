import type * as vscode from 'vscode';

import type { AgentSessionRecord } from '../domain/session.js';
import { isActiveStatus } from '../domain/session.js';
import type { SessionRegistry } from '../services/sessionRegistry.js';
import {
  renderSessionsHtml,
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

export class SessionWebviewProvider implements vscode.WebviewViewProvider {
  private webviewView: vscode.WebviewView | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private selectedSessionId: string | undefined;

  constructor(private readonly options: SessionWebviewProviderOptions) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.webviewView = webviewView;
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
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.renderNow();
    }, 60);
  }

  selectSession(sessionId: string | undefined): void {
    this.selectedSessionId = sessionId;
  }

  private renderNow(): void {
    if (!this.webviewView) {
      return;
    }

    const webview = this.webviewView.webview;
    webview.html = renderSessionsHtml({
      items: this.getSessions().map(toSessionWebviewItemModel),
      codexIconUri: this.iconUri(webview, 'codex.svg'),
      claudeIconUri: this.iconUri(webview, 'claude.svg'),
      agentIconUri: this.iconUri(webview, 'agent.svg'),
      selectedSessionId: this.selectedSessionId,
      nonce: createNonce(),
      cspSource: webview.cspSource
    });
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
          const opened = await this.options.onOpenSession(message.sessionId ?? '');
          if (opened === false && this.selectedSessionId === message.sessionId) {
            this.selectedSessionId = undefined;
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

function createNonce(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let value = '';
  for (let index = 0; index < 32; index += 1) {
    value += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return value;
}
