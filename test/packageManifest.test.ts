import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import packageJson from '../package.json';

describe('package manifest', () => {
  it('contributes the sessions view as a webview view', () => {
    expect(packageJson.contributes.views.multiAgentSessions[0]).toMatchObject({
      id: 'multiAgentSessions.sessions',
      name: 'Sessions',
      type: 'webview'
    });
  });

  it('keeps close as a command but lets the webview render item hover actions', () => {
    expect(packageJson.contributes.commands.find(
      (command) => command.command === 'multiAgentSessions.removeSession'
    )).toMatchObject({
      icon: '$(close)'
    });
    const menus = packageJson.contributes.menus as Record<string, unknown>;
    expect(menus['view/item/context']).toBeUndefined();
  });

  it('does not globally override terminal-focused shortcuts', () => {
    const keybindings = packageJson.contributes.keybindings;
    const configurationDefaults = (packageJson.contributes as {
      configurationDefaults?: Record<string, unknown>;
    }).configurationDefaults;

    expect(keybindings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: 'multiAgentSessions.newSession',
        mac: 'cmd+alt+a cmd+alt+n',
        when: '!terminalFocus'
      }),
      expect.objectContaining({
        command: 'multiAgentSessions.focus',
        mac: 'cmd+alt+a cmd+alt+s',
        when: '!terminalFocus'
      })
    ]));
    expect(keybindings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: 'workbench.action.terminal.copySelection',
        when: expect.stringContaining('terminalFocus')
      }),
      expect.objectContaining({
        command: 'workbench.action.showCommands',
        when: expect.stringContaining('terminalFocus')
      })
    ]));
    expect(configurationDefaults ?? {}).not.toHaveProperty('terminal.integrated.commandsToSkipShell');
    expect(configurationDefaults ?? {}).not.toHaveProperty('terminal.integrated.sendKeybindingsToShell');
  });

  it('activates after startup and enables terminal agent process detection by default', () => {
    expect(packageJson.activationEvents).toContain('onStartupFinished');
    expect(packageJson.contributes.configuration.properties).toMatchObject({
      'multiAgentSessions.autoDetectTerminalAgents': {
        type: 'boolean',
        default: true
      }
    });
  });

  it('includes public package metadata required for marketplace publishing', () => {
    const manifest = packageJson as typeof packageJson & {
      bugs?: {
        url?: string;
      };
      homepage?: string;
      icon?: string;
      keywords?: string[];
      private?: boolean;
      repository?: {
        type?: string;
        url?: string;
      };
    };
    const repository = manifest.repository;
    expect(repository).toEqual({
      type: 'git',
      url: 'https://github.com/Wujiao233/vscode-multi-agent-tab-extension.git'
    });
    expect(manifest.publisher).toBe('wujiao233');
    expect(manifest.private).toBe(false);
    expect(manifest.license).toBe('MIT');
    expect(manifest.homepage).toBe('https://github.com/Wujiao233/vscode-multi-agent-tab-extension#readme');
    expect(manifest.bugs).toEqual({
      url: 'https://github.com/Wujiao233/vscode-multi-agent-tab-extension/issues'
    });
    expect(manifest.keywords).toEqual(expect.arrayContaining([
      'ai',
      'agents',
      'codex',
      'claude',
      'terminal',
      'remote-ssh',
      'cursor'
    ]));
    expect(manifest.icon).toBe('resources/marketplace-icon.png');
    expect(existsSync('LICENSE')).toBe(true);
    expect(readFileSync('LICENSE', 'utf8')).toContain('MIT License');
    expect(existsSync('CHANGELOG.md')).toBe(true);
    expect(existsSync('resources/marketplace-icon.png')).toBe(true);
    expect(packageJson.scripts).toMatchObject({
      'vscode:prepublish': 'npm run compile',
      'package:vsix': 'vsce package --githubBranch main',
      'publish:vscode': 'vsce publish --pat "$VSCE_PAT" --skip-duplicate',
      'publish:openvsx': 'ovsx publish --pat "$OVSX_PAT" --skip-duplicate'
    });
  });
});
