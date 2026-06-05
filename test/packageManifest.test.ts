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

  it('routes common macOS terminal shortcuts back to VS Code commands', () => {
    const keybindings = packageJson.contributes.keybindings;
    const configurationDefaults = packageJson.contributes.configurationDefaults;

    expect(keybindings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: 'workbench.action.terminal.copySelection',
        mac: 'cmd+c',
        when: 'terminalFocus && terminalTextSelected'
      }),
      expect.objectContaining({
        command: 'workbench.action.showCommands',
        mac: 'shift+cmd+p',
        when: 'terminalFocus'
      })
    ]));
    expect(configurationDefaults).toMatchObject({
      'terminal.integrated.commandsToSkipShell': expect.arrayContaining([
        'workbench.action.terminal.copySelection',
        'workbench.action.showCommands'
      ])
    });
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
});
