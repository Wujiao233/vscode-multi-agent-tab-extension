import type { AgentSessionRecord } from '../domain/session.js';
import { normalizeStoredAgentOutput } from '../services/statusDetector.js';

export interface SessionWebviewItemModel {
  id: string;
  provider: string;
  providerIcon: string;
  status: string;
  statusLabel: string;
  profileLabel: string;
  hasUnread?: boolean;
  title: string;
  meta: string;
  output: string;
  tooltip: string;
}

export interface RenderSessionsHtmlOptions {
  items: SessionWebviewItemModel[];
  codexIconUri: string;
  claudeIconUri: string;
  agentIconUri: string;
  selectedSessionId?: string;
  nonce: string;
  cspSource?: string;
}

export function toSessionWebviewItemModel(session: AgentSessionRecord): SessionWebviewItemModel {
  const lastOutput = normalizeStoredAgentOutput(session.lastOutput, session.provider);
  const statusLabel = formatStatusLabel(session.status);
  return {
    id: session.id,
    provider: session.provider,
    providerIcon: providerIcon(session),
    status: session.status,
    statusLabel,
    profileLabel: session.profileLabel,
    ...(session.hasUnread ? { hasUnread: true } : {}),
    title: `${statusLabel} · ${session.profileLabel}`,
    meta: session.cwd,
    output: truncate(lastOutput, 140),
    tooltip: [
      session.profileLabel,
      `Provider: ${session.provider}`,
      `Model: ${session.model}`,
      `Status: ${statusLabel}`,
      ...(session.exitCode === undefined ? [] : [`Exit code: ${session.exitCode}`]),
      `Context: ${session.context}`,
      `CWD: ${session.cwd}`,
      `Remote: ${session.remoteName ?? 'local'}`,
      `Last output: ${lastOutput}`,
      `Created: ${session.createdAt}`
    ].join('\n')
  };
}

export function renderSessionsHtml(options: RenderSessionsHtmlOptions): string {
  const iconUris: Record<string, string> = {
    'codex.svg': options.codexIconUri,
    'claude.svg': options.claudeIconUri,
    'agent.svg': options.agentIconUri
  };
  const csp = options.cspSource
    ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${escapeHtml(options.cspSource)}; style-src ${escapeHtml(options.cspSource)} 'unsafe-inline'; script-src 'nonce-${escapeAttribute(options.nonce)}';">`
    : '';
  const body = options.items.length > 0
    ? renderGroups(options.items, iconUris, options.selectedSessionId)
    : renderEmptyState();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${csp}
  <style>
    :root {
      color-scheme: light dark;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 6px 4px 10px;
      overflow-x: hidden;
      background: var(--vscode-sideBar-background);
    }
    .close-button {
      appearance: none;
      border: 0;
      border-radius: 4px;
      color: var(--vscode-icon-foreground);
      background: transparent;
      cursor: pointer;
      height: 22px;
      min-width: 22px;
      padding: 0 5px;
      font: inherit;
    }
    .close-button:hover {
      background: var(--vscode-toolbar-hoverBackground);
    }
    .session-list {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .session-group {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .session-group-heading {
      padding: 8px 8px 3px;
      color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-descriptionForeground));
      font-size: 0.82em;
      font-weight: 600;
      letter-spacing: 0.02em;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .session-card {
      position: relative;
      display: grid;
      grid-template-columns: 18px 1fr 22px;
      gap: 7px;
      min-height: 58px;
      padding: 7px 5px 7px 8px;
      border-radius: 5px;
      cursor: pointer;
      outline: none;
      color: var(--vscode-foreground);
    }
    .session-card:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .session-card:focus,
    .session-card.selected {
      background: var(--vscode-list-activeSelectionBackground);
      color: var(--vscode-list-activeSelectionForeground);
    }
    .session-leading {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-self: center;
      gap: 4px;
      width: 18px;
    }
    .provider-icon {
      display: inline-block;
      width: 16px;
      height: 16px;
      margin-top: 2px;
      background-color: currentColor;
      -webkit-mask: var(--provider-icon) center / contain no-repeat;
      mask: var(--provider-icon) center / contain no-repeat;
      opacity: 0.92;
    }
    .session-content {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .session-line {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: 1.35;
    }
    .session-title {
      font-weight: 600;
      color: inherit;
    }
    .session-meta {
      color: var(--vscode-descriptionForeground);
      font-size: 0.92em;
    }
    .session-output {
      color: var(--vscode-descriptionForeground);
      font-size: 0.92em;
    }
    .status-dot {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 999px;
      margin-right: 5px;
      vertical-align: 1px;
      background: var(--vscode-charts-blue);
    }
    .status-ready .status-dot { background: var(--vscode-testing-iconPassed); }
    .status-running .status-dot {
      width: 8px;
      height: 8px;
      background: transparent;
      border: 1.5px solid var(--vscode-progressBar-background);
      border-top-color: transparent;
      animation: status-spin 0.9s linear infinite;
    }
    .status-waiting .status-dot { background: var(--vscode-testing-iconQueued); }
    .status-stopping .status-dot { background: var(--vscode-testing-iconErrored); }
    .unread-dot {
      width: 7px;
      height: 7px;
      flex: 0 0 auto;
      border-radius: 999px;
      background: var(--vscode-badge-background);
      box-shadow: 0 0 0 2px var(--vscode-sideBar-background);
    }
    .session-card:hover .unread-dot {
      box-shadow: 0 0 0 2px var(--vscode-list-hoverBackground, var(--vscode-sideBar-background));
    }
    .session-card:focus .unread-dot,
    .session-card.selected .unread-dot {
      box-shadow: 0 0 0 2px var(--vscode-list-activeSelectionBackground, var(--vscode-sideBar-background));
    }
    @keyframes status-spin {
      to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
      .status-running .status-dot {
        animation: none;
        background: var(--vscode-progressBar-background);
        border: 0;
      }
    }
    .close-button {
      opacity: 0;
      align-self: start;
      font-size: 14px;
      line-height: 20px;
    }
    .session-card:hover .close-button,
    .session-card:focus-within .close-button {
      opacity: 1;
    }
    .empty {
      padding: 12px 8px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.4;
    }
    .empty button {
      margin-top: 8px;
      color: var(--vscode-textLink-foreground);
      background: transparent;
      border: 0;
      padding: 0;
      font: inherit;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <main class="session-list" role="listbox" aria-label="Agent Sessions">
    ${body}
  </main>
  <script nonce="${escapeAttribute(options.nonce)}">
    const vscode = acquireVsCodeApi();
    let selectedId = undefined;
    let lastImmediateOpenSessionId = undefined;

    function post(command, sessionId) {
      vscode.postMessage({ command, sessionId });
    }

    function select(card) {
      document.querySelectorAll('.session-card.selected').forEach((node) => {
        node.classList.remove('selected');
      });
      if (card) {
        card.classList.add('selected');
        selectedId = card.dataset.sessionId;
      }
    }

    window.addEventListener('message', (event) => {
      const message = event.data;
      if (!message || message.command !== 'patchSessionOutput' || !Array.isArray(message.updates)) {
        return;
      }

      for (const update of message.updates) {
        if (!update || typeof update.id !== 'string') {
          continue;
        }
        const card = Array.from(document.querySelectorAll('.session-card')).find((card) => (
          card.dataset.sessionId === update.id
        ));
        if (!card) {
          continue;
        }

        const outputNode = card.querySelector('.session-output');
        if (outputNode && typeof update.output === 'string') {
          outputNode.textContent = update.output || 'No agent output yet';
        }
        if (typeof update.tooltip === 'string') {
          card.title = update.tooltip;
        }
      }
    });

    const immediateOpenEvent = window.PointerEvent ? 'pointerdown' : 'mousedown';
    document.addEventListener(immediateOpenEvent, (event) => {
      const target = event.target.closest('[data-command]');
      if (!target || target.dataset.command !== 'open') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const card = target.closest('.session-card');
      if (!card) {
        return;
      }
      select(card);
      lastImmediateOpenSessionId = card.dataset.sessionId;
      post('open', card.dataset.sessionId);
    });

    document.addEventListener('click', (event) => {
      const target = event.target.closest('[data-command]');
      if (!target) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (target.dataset.command === 'open' && target.dataset.sessionId === lastImmediateOpenSessionId) {
        lastImmediateOpenSessionId = undefined;
        return;
      }
      lastImmediateOpenSessionId = undefined;
      const card = target.closest('.session-card');
      if (card) {
        select(card);
      }
      post(target.dataset.command, target.dataset.sessionId);
    });

    document.addEventListener('keydown', (event) => {
      const card = event.target.closest('.session-card');
      if (!card) {
        return;
      }
      select(card);
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        post('open', card.dataset.sessionId);
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        post('close', card.dataset.sessionId);
      }
    });
  </script>
</body>
</html>`;
}

function renderGroups(
  items: SessionWebviewItemModel[],
  iconUris: Record<string, string>,
  selectedSessionId: string | undefined
): string {
  const groups = new Map<string, SessionWebviewItemModel[]>();
  for (const item of items) {
    const group = groups.get(item.meta) ?? [];
    group.push(item);
    groups.set(item.meta, group);
  }

  return [...groups.entries()].map(([cwd, groupItems]) => (
    `<section class="session-group" aria-label="${escapeAttribute(cwd)}">
  <div class="session-group-heading" title="${escapeAttribute(cwd)}">${escapeHtml(cwd)}</div>
  ${groupItems.map((item) => renderItem(item, iconUris, item.id === selectedSessionId)).join('\n')}
</section>`
  )).join('\n');
}

function renderItem(item: SessionWebviewItemModel, iconUris: Record<string, string>, selected: boolean): string {
  const iconUri = iconUris[item.providerIcon] ?? iconUris['agent.svg'];
  const selectedClass = selected ? ' selected' : '';
  const unreadClass = item.hasUnread ? ' unread' : '';
  const iconClass = `provider-icon-${providerIconClass(item.providerIcon)}`;
  const iconStyle = `--provider-icon: url('${iconUri}')`;
  const unreadMarker = item.hasUnread
    ? '<span class="unread-dot" role="img" aria-label="Unread update" title="Unread update"></span>'
    : '';
  return `<article class="session-card status-${escapeAttribute(item.status)}${unreadClass}${selectedClass}" role="option" tabindex="0" title="${escapeAttribute(item.tooltip)}" data-command="open" data-session-id="${escapeAttribute(item.id)}">
  <span class="session-leading">
    <span class="provider-icon ${escapeAttribute(iconClass)}" style="${escapeAttribute(iconStyle)}" role="img" aria-label="${escapeAttribute(item.provider)}"></span>
    ${unreadMarker}
  </span>
  <div class="session-content">
    <div class="session-line session-title"><span class="status-dot" aria-hidden="true"></span>${escapeHtml(item.title)}</div>
    <div class="session-line session-meta">${escapeHtml(item.meta)}</div>
    <div class="session-line session-output">${escapeHtml(item.output || 'No agent output yet')}</div>
  </div>
  <button class="close-button" type="button" title="Close Session" aria-label="Close ${escapeAttribute(item.profileLabel)}" data-command="close" data-session-id="${escapeAttribute(item.id)}">×</button>
</article>`;
}

function renderEmptyState(): string {
  return `<section class="empty">
  <div>No agent sessions in this workspace.</div>
  <button type="button" data-command="new">Start Agent Session</button>
</section>`;
}

function providerIcon(session: AgentSessionRecord): string {
  const provider = session.provider.toLowerCase();
  const command = session.commandLine?.trim().toLowerCase() ?? '';
  const profile = `${session.profileId} ${session.profileLabel}`.toLowerCase();
  if (/^codex(?:\s|$)/.test(command)) {
    return 'codex.svg';
  }
  if (/^claude(?:\s|$)/.test(command)) {
    return 'claude.svg';
  }
  if (
    provider === 'codex'
    || /\bcodex\b/.test(profile)
  ) {
    return 'codex.svg';
  }
  if (
    provider === 'claude'
    || /\bclaude\b/.test(profile)
  ) {
    return 'claude.svg';
  }
  return 'agent.svg';
}

function formatStatusLabel(status: AgentSessionRecord['status']): string {
  return status === 'running' ? 'working' : status;
}

function providerIconClass(iconFileName: string): string {
  return iconFileName.replace(/\.svg$/i, '').replace(/[^a-z0-9_-]/gi, '-').toLowerCase();
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replaceAll('\n', '&#10;');
}
