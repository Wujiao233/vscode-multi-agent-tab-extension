import { describe, expect, it } from 'vitest';

import {
  loadAgentProfiles
} from '../src/services/agentDefinitions.js';

describe('agent profiles', () => {
  it('provides one-click codex and claude defaults', () => {
    const profiles = loadAgentProfiles({});

    expect(profiles.map((profile) => profile.id)).toEqual(
      expect.arrayContaining(['codex', 'claude'])
    );
    expect(profiles.find((profile) => profile.id === 'codex')).toMatchObject({
      provider: 'codex',
      commandLine: 'codex',
      model: 'default',
      context: 'workspace'
    });
    expect(profiles.find((profile) => profile.id === 'claude')).toMatchObject({
      provider: 'claude',
      commandLine: 'claude',
      model: 'default',
      context: 'workspace'
    });
  });

  it('lets users define custom one-click profiles with exact commands', () => {
    const profiles = loadAgentProfiles({
      profiles: [
        {
          id: 'codex-auto',
          label: 'Codex(Auto)',
          provider: 'codex',
          commandLine: 'codex --allow-all',
          model: 'gpt-5.5',
          context: 'full-auto',
          env: { CODEX_SAFE_MODE: '0' }
        }
      ]
    });

    expect(profiles.find((profile) => profile.id === 'codex-auto')).toMatchObject({
      label: 'Codex(Auto)',
      provider: 'codex',
      commandLine: 'codex --allow-all',
      model: 'gpt-5.5',
      context: 'full-auto',
      env: { CODEX_SAFE_MODE: '0' }
    });
  });

  it('rejects invalid profiles with a useful error', () => {
    expect(() => loadAgentProfiles({
      profiles: [
        {
          id: 'broken',
          label: 'Broken',
          provider: 'codex',
          commandLine: ''
        }
      ]
    })).toThrow(/command/i);
  });

  it('keeps legacy agent settings as profiles for backwards compatibility', () => {
    const profiles = loadAgentProfiles({
      agents: [
        {
          id: 'gemini',
          label: 'Gemini',
          executable: 'gemini',
          defaultModels: ['flash'],
          argsTemplate: ['--model', '${model}']
        }
      ]
    });

    expect(profiles.find((profile) => profile.id === 'gemini')).toMatchObject({
      commandLine: 'gemini --model flash',
      provider: 'gemini',
      model: 'flash'
    });
  });
});
