import { describe, expect, it } from 'vitest';

import {
  detectAgentCommand,
  detectAgentProcess,
  splitShellCommandSegments
} from '../src/services/agentCommandDetector.js';

describe('agent command detector', () => {
  it('detects agent commands after shell control operators', () => {
    expect(detectAgentCommand('cd packages/app && codex --model gpt-5.5')).toMatchObject({
      provider: 'codex',
      label: 'Codex',
      model: 'gpt-5.5'
    });
    expect(splitShellCommandSegments('echo "a && b"; env FOO=1 claude')).toEqual([
      'echo "a && b"',
      'env FOO=1 claude'
    ]);
  });

  it('detects Claude from node package process command lines', () => {
    expect(detectAgentProcess({
      pid: 102,
      parentPid: 101,
      commandLine: 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --model sonnet',
      cwd: '/repo'
    })).toMatchObject({
      provider: 'claude',
      label: 'Claude',
      model: 'sonnet',
      commandLine: 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --model sonnet'
    });
  });

  it('detects Codex from npm and npx process command lines', () => {
    expect(detectAgentProcess({
      pid: 202,
      parentPid: 201,
      commandLine: 'npx codex --model gpt-5.5',
      cwd: '/repo'
    })).toMatchObject({
      provider: 'codex',
      model: 'gpt-5.5'
    });

    expect(detectAgentProcess({
      pid: 203,
      parentPid: 201,
      commandLine: 'npm exec codex -- --model gpt-5.5',
      cwd: '/repo'
    })).toMatchObject({
      provider: 'codex',
      model: 'gpt-5.5'
    });
  });

  it('does not treat unrelated process arguments that mention agent names as agents', () => {
    expect(detectAgentProcess({
      pid: 302,
      parentPid: 301,
      commandLine: 'grep codex package.json',
      cwd: '/repo'
    })).toBeUndefined();
  });
});
