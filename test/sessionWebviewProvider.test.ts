import { describe, expect, it } from 'vitest';

import type { AgentSessionRecord } from '../src/domain/session.js';
import { SessionWebviewProvider } from '../src/views/sessionWebviewProvider.js';

function makeSession(id: string, createdAt: string, updatedAt: string): AgentSessionRecord {
  return {
    id,
    profileId: 'codex',
    profileLabel: `Codex ${id}`,
    provider: 'codex',
    model: 'gpt-5.5',
    context: 'workspace',
    workspaceKey: 'workspace-key',
    workspaceFolderUri: 'file:///repo',
    cwd: '/repo',
    remoteName: undefined,
    terminalName: `Agent: Codex gpt-5.5 [${id}]`,
    createdAt,
    updatedAt,
    status: 'ready',
    lastOutput: id
  };
}

describe('session webview provider', () => {
  it('renders active sessions in created-time order even when updatedAt moves in reverse', () => {
    const sessions = [
      makeSession('third', '2026-06-04T00:00:03.000Z', '2026-06-04T00:00:03.000Z'),
      makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
      makeSession('second', '2026-06-04T00:00:02.000Z', '2026-06-04T00:00:02.000Z')
    ];
    const provider = new SessionWebviewProvider({
      vscode: {
        Uri: {
          joinPath: (...parts: unknown[]) => ({
            toString: () => parts.map((part) => String(part)).join('/')
          })
        }
      } as never,
      registry: {
        list: () => sessions
      } as never,
      extensionUri: { toString: () => 'file:///extension' } as never,
      onOpenSession: () => undefined,
      onRemoveSession: () => undefined,
      onNewSession: () => undefined,
      onRefresh: () => undefined
    });
    const webview = {
      options: {},
      cspSource: 'vscode-resource:',
      html: '',
      onDidReceiveMessage: () => ({ dispose: () => undefined }),
      asWebviewUri: (uri: { toString(): string }) => ({
        toString: () => `webview:${uri.toString()}`
      })
    };

    provider.resolveWebviewView({ webview } as never);

    expect(webview.html.indexOf('data-session-id="first"'))
      .toBeLessThan(webview.html.indexOf('data-session-id="second"'));
    expect(webview.html.indexOf('data-session-id="second"'))
      .toBeLessThan(webview.html.indexOf('data-session-id="third"'));
  });

  it('selects the newly created session after the webview start action returns it', async () => {
    const sessions = [
      makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
      makeSession('new-session', '2026-06-04T00:00:02.000Z', '2026-06-04T00:00:02.000Z')
    ];
    let messageHandler: ((message: unknown) => void) | undefined;
    const provider = new SessionWebviewProvider({
      vscode: {
        Uri: {
          joinPath: (...parts: unknown[]) => ({
            toString: () => parts.map((part) => String(part)).join('/')
          })
        }
      } as never,
      registry: {
        list: () => sessions
      } as never,
      extensionUri: { toString: () => 'file:///extension' } as never,
      onOpenSession: () => undefined,
      onRemoveSession: () => undefined,
      onNewSession: () => sessions[1],
      onRefresh: () => undefined
    });
    const webview = {
      options: {},
      cspSource: 'vscode-resource:',
      html: '',
      onDidReceiveMessage: (handler: (message: unknown) => void) => {
        messageHandler = handler;
        return { dispose: () => undefined };
      },
      asWebviewUri: (uri: { toString(): string }) => ({
        toString: () => `webview:${uri.toString()}`
      })
    };

    provider.resolveWebviewView({ webview } as never);
    messageHandler?.({ command: 'new' });
    await Promise.resolve();

    expect(webview.html).toContain('class="session-card status-ready selected"');
    expect(webview.html).toContain('data-session-id="new-session"');
    expect(webview.html.indexOf('class="session-card status-ready selected"'))
      .toBeLessThan(webview.html.indexOf('data-session-id="new-session"'));
  });

  it('optimistically selects a clicked session before opening the terminal finishes', () => {
    const sessions = [
      makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
      makeSession('second', '2026-06-04T00:00:02.000Z', '2026-06-04T00:00:02.000Z')
    ];
    let messageHandler: ((message: unknown) => void) | undefined;
    let resolveOpen: ((opened: boolean) => void) | undefined;
    const provider = new SessionWebviewProvider({
      vscode: {
        Uri: {
          joinPath: (...parts: unknown[]) => ({
            toString: () => parts.map((part) => String(part)).join('/')
          })
        }
      } as never,
      registry: {
        list: () => sessions
      } as never,
      extensionUri: { toString: () => 'file:///extension' } as never,
      onOpenSession: () => new Promise<boolean>((resolve) => {
        resolveOpen = resolve;
      }),
      onRemoveSession: () => undefined,
      onNewSession: () => undefined,
      onRefresh: () => undefined
    });
    const webview = {
      options: {},
      cspSource: 'vscode-resource:',
      html: '',
      onDidReceiveMessage: (handler: (message: unknown) => void) => {
        messageHandler = handler;
        return { dispose: () => undefined };
      },
      asWebviewUri: (uri: { toString(): string }) => ({
        toString: () => `webview:${uri.toString()}`
      })
    };

    provider.resolveWebviewView({ webview } as never);
    messageHandler?.({ command: 'open', sessionId: 'second' });

    expect(webview.html).toContain('class="session-card status-ready selected"');
    expect(webview.html.indexOf('class="session-card status-ready selected"'))
      .toBeLessThan(webview.html.indexOf('data-session-id="second"'));

    resolveOpen?.(true);
  });
});
