import { afterEach, describe, expect, it, vi } from 'vitest';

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
  afterEach(() => {
    vi.useRealTimers();
  });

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
        list: () => sessions,
        markRead: () => undefined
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
        list: () => sessions,
        markRead: () => undefined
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
        list: () => sessions,
        markRead: () => undefined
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

  it('allows switching to another session while a previous open is still pending', () => {
    const sessions = [
      makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
      makeSession('second', '2026-06-04T00:00:02.000Z', '2026-06-04T00:00:02.000Z')
    ];
    const openedSessionIds: string[] = [];
    let messageHandler: ((message: unknown) => void) | undefined;
    let resolveFirstOpen: ((opened: boolean) => void) | undefined;
    const provider = new SessionWebviewProvider({
      vscode: {
        Uri: {
          joinPath: (...parts: unknown[]) => ({
            toString: () => parts.map((part) => String(part)).join('/')
          })
        }
      } as never,
      registry: {
        list: () => sessions,
        markRead: () => undefined
      } as never,
      extensionUri: { toString: () => 'file:///extension' } as never,
      onOpenSession: (sessionId) => {
        openedSessionIds.push(sessionId);
        if (sessionId === 'first') {
          return new Promise<boolean>((resolve) => {
            resolveFirstOpen = resolve;
          });
        }
        return true;
      },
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
    messageHandler?.({ command: 'open', sessionId: 'first' });
    messageHandler?.({ command: 'open', sessionId: 'second' });

    const selectedIndex = webview.html.indexOf('class="session-card status-ready selected"');
    expect(openedSessionIds).toEqual(['first', 'second']);
    expect(webview.html.indexOf('data-session-id="first"')).toBeLessThan(selectedIndex);
    expect(selectedIndex).toBeLessThan(webview.html.indexOf('data-session-id="second"'));

    resolveFirstOpen?.(true);
  });

  it('sets a view badge for unread active sessions', () => {
    const sessions = [
      {
        ...makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
        hasUnread: true
      },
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
        list: () => sessions,
        markRead: () => undefined
      } as never,
      extensionUri: { toString: () => 'file:///extension' } as never,
      onOpenSession: () => undefined,
      onRemoveSession: () => undefined,
      onNewSession: () => undefined,
      onRefresh: () => undefined
    });
    const webviewView = {
      badge: undefined,
      webview: {
        options: {},
        cspSource: 'vscode-resource:',
        html: '',
        onDidReceiveMessage: () => ({ dispose: () => undefined }),
        asWebviewUri: (uri: { toString(): string }) => ({
          toString: () => `webview:${uri.toString()}`
        })
      }
    };

    provider.resolveWebviewView(webviewView as never);

    expect(webviewView.badge).toEqual({
      value: 1,
      tooltip: '1 unread agent update'
    });
  });

  it('clears unread state after opening a session succeeds', async () => {
    let sessions: AgentSessionRecord[] = [
      {
        ...makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
        hasUnread: true
      }
    ];
    const clearedSessionIds: string[] = [];
    let messageHandler: ((message: unknown) => void | Promise<void>) | undefined;
    const provider = new SessionWebviewProvider({
      vscode: {
        Uri: {
          joinPath: (...parts: unknown[]) => ({
            toString: () => parts.map((part) => String(part)).join('/')
          })
        }
      } as never,
      registry: {
        list: () => sessions,
        markRead: (sessionId: string) => {
          clearedSessionIds.push(sessionId);
          sessions = sessions.map((session) => (
            session.id === sessionId
              ? { ...session, hasUnread: false }
              : session
          ));
        }
      } as never,
      extensionUri: { toString: () => 'file:///extension' } as never,
      onOpenSession: () => true,
      onRemoveSession: () => undefined,
      onNewSession: () => undefined,
      onRefresh: () => undefined
    });
    const webviewView = {
      badge: undefined as { value: number; tooltip: string } | undefined,
      webview: {
        options: {},
        cspSource: 'vscode-resource:',
        html: '',
        onDidReceiveMessage: (handler: (message: unknown) => void | Promise<void>) => {
          messageHandler = handler;
          return { dispose: () => undefined };
        },
        asWebviewUri: (uri: { toString(): string }) => ({
          toString: () => `webview:${uri.toString()}`
        })
      }
    };

    provider.resolveWebviewView(webviewView as never);
    await messageHandler?.({ command: 'open', sessionId: 'first' });
    await Promise.resolve();

    expect(clearedSessionIds).toEqual(['first']);
    expect(webviewView.badge).toBeUndefined();
    expect(webviewView.webview.html).not.toContain('class="unread-dot"');
  });

  it('patches the first output-only refresh immediately instead of replacing the webview HTML', () => {
    vi.useFakeTimers();
    const postedMessages: unknown[] = [];
    let htmlValue = '';
    let htmlWrites = 0;
    let sessions: AgentSessionRecord[] = [
      {
        ...makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
        status: 'running' as const,
        lastOutput: 'initial output'
      }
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
        list: () => sessions,
        markRead: () => undefined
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
      get html() {
        return htmlValue;
      },
      set html(value: string) {
        htmlWrites += 1;
        htmlValue = value;
      },
      postMessage: (message: unknown) => {
        postedMessages.push(message);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: () => ({ dispose: () => undefined }),
      asWebviewUri: (uri: { toString(): string }) => ({
        toString: () => `webview:${uri.toString()}`
      })
    };

    provider.resolveWebviewView({ webview } as never);
    sessions = [
      {
        ...sessions[0],
        lastOutput: 'streamed output'
      }
    ];
    provider.refresh();

    expect(htmlWrites).toBe(1);
    expect(webview.html).toContain('initial output');
    expect(webview.html).not.toContain('streamed output');
    expect(postedMessages).toHaveLength(1);
    expect(postedMessages[0]).toMatchObject({
      command: 'patchSessionOutput',
      updates: [{
        id: 'first',
        output: 'streamed output',
        tooltip: expect.stringContaining('Last output: streamed output')
      }]
    });
  });

  it('renders the full webview when output changes also change session structure', () => {
    let htmlValue = '';
    let htmlWrites = 0;
    const postedMessages: unknown[] = [];
    let sessions: AgentSessionRecord[] = [
      {
        ...makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
        status: 'running' as const,
        lastOutput: 'initial output'
      }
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
        list: () => sessions,
        markRead: () => undefined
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
      get html() {
        return htmlValue;
      },
      set html(value: string) {
        htmlWrites += 1;
        htmlValue = value;
      },
      postMessage: (message: unknown) => {
        postedMessages.push(message);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: () => ({ dispose: () => undefined }),
      asWebviewUri: (uri: { toString(): string }) => ({
        toString: () => `webview:${uri.toString()}`
      })
    };

    provider.resolveWebviewView({ webview } as never);
    sessions = [
      {
        ...sessions[0],
        status: 'ready',
        lastOutput: 'finished output'
      }
    ];
    provider.refresh();

    expect(htmlWrites).toBe(2);
    expect(postedMessages).toEqual([]);
    expect(webview.html).toContain('class="session-card status-ready"');
    expect(webview.html).toContain('finished output');
  });

  it('coalesces burst output-only refresh patches at the throttle boundary', () => {
    vi.useFakeTimers();
    let renderCount = 0;
    const postedMessages: unknown[] = [];
    let htmlValue = '';
    let htmlWrites = 0;
    let sessions = [
      {
        ...makeSession('first', '2026-06-04T00:00:01.000Z', '2026-06-04T00:00:01.000Z'),
        status: 'running' as const,
        lastOutput: 'initial output'
      }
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
        list: () => {
          renderCount += 1;
          return sessions;
        },
        markRead: () => undefined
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
      get html() {
        return htmlValue;
      },
      set html(value: string) {
        htmlWrites += 1;
        htmlValue = value;
      },
      postMessage: (message: unknown) => {
        postedMessages.push(message);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: () => ({ dispose: () => undefined }),
      asWebviewUri: (uri: { toString(): string }) => ({
        toString: () => `webview:${uri.toString()}`
      })
    };

    provider.resolveWebviewView({ webview } as never);
    sessions = [
      {
        ...sessions[0],
        lastOutput: 'first streamed output'
      }
    ];
    provider.refresh();
    sessions = [
      {
        ...sessions[0],
        lastOutput: 'latest pending output'
      }
    ];
    provider.refresh();
    provider.refresh();

    expect(renderCount).toBe(2);
    expect(htmlWrites).toBe(1);
    expect(webview.html).toContain('initial output');
    expect(postedMessages).toHaveLength(1);
    expect(postedMessages[0]).toMatchObject({
      command: 'patchSessionOutput',
      updates: [{
        id: 'first',
        output: 'first streamed output'
      }]
    });

    vi.advanceTimersByTime(59);
    expect(renderCount).toBe(2);
    expect(postedMessages).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(renderCount).toBe(3);
    expect(htmlWrites).toBe(1);
    expect(postedMessages).toHaveLength(2);
    expect(postedMessages[1]).toMatchObject({
      command: 'patchSessionOutput',
      updates: [{
        id: 'first',
        output: 'latest pending output'
      }]
    });
  });
});
