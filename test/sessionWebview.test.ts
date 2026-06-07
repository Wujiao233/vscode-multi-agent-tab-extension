import { describe, expect, it } from 'vitest';

import type { AgentSessionRecord } from '../src/domain/session.js';
import {
  renderSessionsHtml,
  toSessionWebviewItemModel
} from '../src/views/sessionWebview.js';

const session: AgentSessionRecord = {
  id: 'session-1',
  profileId: 'codex',
  profileLabel: 'Codex',
  provider: 'codex',
  model: 'gpt-5.5',
  context: 'workspace',
  workspaceKey: 'workspace-key',
  workspaceFolderUri: 'file:///repo',
  cwd: '/repo',
  remoteName: 'ssh-remote',
  terminalName: 'Agent: Codex gpt-5.5 [session-1]',
  createdAt: '2026-06-04T00:00:00.000Z',
  updatedAt: '2026-06-04T00:00:00.000Z',
  status: 'ready',
  lastOutput: 'Ready'
};

describe('session webview', () => {
  it('builds a three-line item model without codicon label literals', () => {
    expect(toSessionWebviewItemModel(session)).toEqual({
      id: 'session-1',
      provider: 'codex',
      providerIcon: 'codex.svg',
      status: 'ready',
      statusLabel: 'ready',
      profileLabel: 'Codex',
      title: 'ready · Codex',
      meta: '/repo',
      output: 'Ready',
      tooltip: 'Codex\nProvider: codex\nModel: gpt-5.5\nStatus: ready\nContext: workspace\nCWD: /repo\nRemote: ssh-remote\nLast output: Ready\nCreated: 2026-06-04T00:00:00.000Z'
    });
  });

  it('includes exit code in the tooltip without appending it to the third line', () => {
    expect(toSessionWebviewItemModel({
      ...session,
      lastOutput: 'test failed',
      exitCode: 1
    })).toMatchObject({
      output: 'test failed',
      tooltip: expect.stringContaining('Exit code: 1')
    });
  });

  it('renders themed three-line session cards with open and close actions', () => {
    const html = renderSessionsHtml({
      items: [toSessionWebviewItemModel(session)],
      codexIconUri: 'vscode-resource://codex.svg',
      claudeIconUri: 'vscode-resource://claude.svg',
      agentIconUri: 'vscode-resource://agent.svg',
      selectedSessionId: 'session-1',
      nonce: 'nonce-1'
    });

    expect(html).toContain('class="session-card status-ready selected"');
    expect(html).toContain('data-command="open" data-session-id="session-1"');
    expect(html).toContain('data-command="close" data-session-id="session-1"');
    expect(html).toContain('class="session-line session-title"');
    expect(html).toContain('class="session-line session-meta"');
    expect(html).toContain('class="session-line session-output"');
    expect(html).toContain('class="provider-icon provider-icon-codex"');
    expect(html).toContain('--provider-icon: url(&#39;vscode-resource://codex.svg&#39;)');
    expect(html).toContain('var(--vscode-font-family)');
    expect(html).toContain('-webkit-mask: var(--provider-icon) center / contain no-repeat');
    expect(html).not.toContain('<img class="provider-icon"');
    expect(html).not.toContain('class="toolbar"');
    expect(html).not.toContain('toolbar-button');
    expect(html).not.toContain('＋');
    expect(html).not.toContain('↻');
    expect(html).not.toContain('$(pass)');
  });

  it('renders running sessions as working with an animated loading indicator', () => {
    const html = renderSessionsHtml({
      items: [toSessionWebviewItemModel({
        ...session,
        status: 'running'
      })],
      codexIconUri: 'vscode-resource://codex.svg',
      claudeIconUri: 'vscode-resource://claude.svg',
      agentIconUri: 'vscode-resource://agent.svg',
      nonce: 'nonce-1'
    });

    expect(toSessionWebviewItemModel({
      ...session,
      status: 'running'
    })).toMatchObject({
      status: 'running',
      statusLabel: 'working',
      title: 'working · Codex'
    });
    expect(html).toContain('class="session-card status-running"');
    expect(html).toContain('animation: status-spin');
    expect(html).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('opens session cards on pointer down so refresh churn cannot swallow the click', () => {
    const html = renderSessionsHtml({
      items: [toSessionWebviewItemModel(session)],
      codexIconUri: 'vscode-resource://codex.svg',
      claudeIconUri: 'vscode-resource://claude.svg',
      agentIconUri: 'vscode-resource://agent.svg',
      nonce: 'nonce-1'
    });

    expect(html).toContain("const immediateOpenEvent = window.PointerEvent ? 'pointerdown' : 'mousedown';");
    expect(html).toContain('document.addEventListener(immediateOpenEvent, (event) => {');
    expect(html).toContain("target.dataset.command !== 'open'");
    expect(html).toContain('lastImmediateOpenSessionId = card.dataset.sessionId;');
    expect(html).toContain('if (target.dataset.command === \'open\' && target.dataset.sessionId === lastImmediateOpenSessionId)');
  });

  it('patches session output messages without replacing session cards', () => {
    const html = renderSessionsHtml({
      items: [toSessionWebviewItemModel(session)],
      codexIconUri: 'vscode-resource://codex.svg',
      claudeIconUri: 'vscode-resource://claude.svg',
      agentIconUri: 'vscode-resource://agent.svg',
      nonce: 'nonce-1'
    });

    expect(html).toContain("message.command !== 'patchSessionOutput'");
    expect(html).toContain("card.dataset.sessionId === update.id");
    expect(html).toContain("card.querySelector('.session-output')");
    expect(html).toContain("outputNode.textContent = update.output || 'No agent output yet';");
    expect(html).toContain('card.title = update.tooltip;');
    expect(html).not.toContain('outerHTML');
  });

  it('renders unread session markers', () => {
    const html = renderSessionsHtml({
      items: [toSessionWebviewItemModel({
        ...session,
        hasUnread: true
      })],
      codexIconUri: 'vscode-resource://codex.svg',
      claudeIconUri: 'vscode-resource://claude.svg',
      agentIconUri: 'vscode-resource://agent.svg',
      nonce: 'nonce-1'
    });

    expect(toSessionWebviewItemModel({
      ...session,
      hasUnread: true
    })).toMatchObject({
      hasUnread: true
    });
    expect(html).toContain('class="session-card status-ready unread"');
    expect(html).toContain('class="session-leading"');
    expect(html).toContain('class="unread-dot"');
    expect(html).toContain('Unread update');
    expect(html).not.toContain('right: 29px;');
    expect(html.indexOf('class="session-leading"')).toBeLessThan(html.indexOf('class="session-content"'));
    expect(html.indexOf('class="provider-icon provider-icon-codex"')).toBeLessThan(html.indexOf('class="unread-dot"'));
    expect(html.indexOf('class="unread-dot"')).toBeLessThan(html.indexOf('class="session-content"'));
  });

  it('groups session cards by working directory', () => {
    const html = renderSessionsHtml({
      items: [
        toSessionWebviewItemModel({ ...session, id: 'repo-a-1', cwd: '/repo-a' }),
        toSessionWebviewItemModel({ ...session, id: 'repo-b-1', cwd: '/repo-b' }),
        toSessionWebviewItemModel({ ...session, id: 'repo-a-2', cwd: '/repo-a' })
      ],
      codexIconUri: 'vscode-resource://codex.svg',
      claudeIconUri: 'vscode-resource://claude.svg',
      agentIconUri: 'vscode-resource://agent.svg',
      nonce: 'nonce-1'
    });

    expect(html).toContain('class="session-group-heading"');
    expect(html.indexOf('/repo-a')).toBeLessThan(html.indexOf('data-session-id="repo-a-1"'));
    expect(html.indexOf('data-session-id="repo-a-1"')).toBeLessThan(html.indexOf('data-session-id="repo-a-2"'));
    expect(html.indexOf('/repo-b')).toBeLessThan(html.indexOf('data-session-id="repo-b-1"'));
  });

  it('renders distinct provider icon masks for Codex and Claude', () => {
    const claudeSession: AgentSessionRecord = {
      ...session,
      id: 'session-2',
      profileId: 'claude',
      profileLabel: 'Claude',
      provider: 'claude',
      terminalName: 'Agent: Claude default [session-2]'
    };

    const html = renderSessionsHtml({
      items: [
        toSessionWebviewItemModel(session),
        toSessionWebviewItemModel(claudeSession)
      ],
      codexIconUri: 'vscode-resource://codex.svg',
      claudeIconUri: 'vscode-resource://claude.svg',
      agentIconUri: 'vscode-resource://agent.svg',
      nonce: 'nonce-1'
    });

    expect(html).toContain('class="provider-icon provider-icon-codex"');
    expect(html).toContain('aria-label="codex"');
    expect(html).toContain('class="provider-icon provider-icon-claude"');
    expect(html).toContain('aria-label="claude"');
    expect(html).toContain('--provider-icon: url(&#39;vscode-resource://claude.svg&#39;)');
  });

  it('infers provider icons from custom profile command lines', () => {
    expect(toSessionWebviewItemModel({
      ...session,
      provider: 'codex-auto',
      commandLine: 'codex --allow-all'
    }).providerIcon).toBe('codex.svg');

    expect(toSessionWebviewItemModel({
      ...session,
      provider: 'claude-code',
      commandLine: 'claude --continue'
    }).providerIcon).toBe('claude.svg');
  });
});
