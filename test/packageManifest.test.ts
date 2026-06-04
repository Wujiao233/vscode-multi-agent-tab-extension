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
});
