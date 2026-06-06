import { describe, expect, it } from 'vitest';

import {
  AgentOutputTracker,
  inferAgentStatus,
  normalizeStoredAgentOutput,
  summarizeAgentOutput
} from '../src/services/statusDetector.js';

describe('status detector', () => {
  it('detects waiting for user response from agent output', () => {
    expect(inferAgentStatus('Do you want to allow this command?')).toBe('waiting');
    expect(inferAgentStatus('Press Enter to continue')).toBe('waiting');
  });

  it('detects ready and running states from common agent output', () => {
    expect(inferAgentStatus('Ready. What would you like to do?')).toBe('ready');
    expect(inferAgentStatus('Ready\nWorking')).toBe('running');
    expect(inferAgentStatus('Working\nReady')).toBe('ready');
    expect(inferAgentStatus('Running command: npm test')).toBe('running');
  });

  it('strips ANSI/control output and truncates to one summary line', () => {
    expect(summarizeAgentOutput('\u001b[32mRunning command: npm test\u001b[0m\nsecond line', 20))
      .toBe('second line');
    expect(summarizeAgentOutput('x'.repeat(80), 12)).toBe('xxxxxxxxx...');
  });

  it('ignores terminal separators when selecting the last agent output', () => {
    expect(summarizeAgentOutput('I updated the file\n────────────────────────\n')).toBe('I updated the file');
    expect(summarizeAgentOutput('I updated the file\n------------------------\n')).toBe('I updated the file');
  });

  it('normalizes Codex TUI animation output into stable ready/running snapshots', async () => {
    const tracker = new AgentOutputTracker();

    await tracker.push('Ready');
    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: ''
    });

    await tracker.push('\r\u001b[2KWork\u001b(Bing\u001b)0');
    expect(tracker.snapshot()).toMatchObject({
      status: 'running',
      lastOutput: ''
    });

    await tracker.push('\r\u001b[2KReady');
    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: ''
    });
  });

  it('recovers working text from already-sanitized charset fragments', async () => {
    const tracker = new AgentOutputTracker();

    await tracker.push('Work(Bng(0');

    expect(tracker.snapshot()).toMatchObject({
      status: 'running',
      lastOutput: ''
    });
  });

  it('uses the visible Codex TUI screen to keep footer/status chrome out of last output', async () => {
    const TrackerWithOptions = AgentOutputTracker as unknown as new (options: unknown) => AgentOutputTracker;
    const tracker = new TrackerWithOptions({
      provider: 'codex',
      model: 'gpt-5.5',
      columns: 80,
      rows: 8
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '╭──────────────── Codex ────────────────╮',
      '\u001b[2;1H',
      '│ Starting MCP servers                  │',
      '\u001b[8;1H\u001b[2K',
      'Working (5s • esc to interrupt)'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'running'
    });

    await tracker.push([
      '\u001b[4;1H\u001b[2K',
      '• STATUS_OBSERVATION_ASSISTANT',
      '\u001b[8;1H\u001b[2K',
      '· Ready · Context 6% used · 14.8K used'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: '• STATUS_OBSERVATION_ASSISTANT'
    });
  });

  it('does not use a footer-only ready screen as the last output', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'codex',
      columns: 80,
      rows: 4
    });

    await tracker.push('\u001b[4;1H\u001b[2K· Ready · Context 6% used · 14.8K used');

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: ''
    });
  });

  it('keeps the last Codex agent output instead of the input placeholder', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'codex',
      columns: 100,
      rows: 10
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      'Updated the reconnect flow and added regression tests.',
      '\u001b[10;1H\u001b[2K',
      'Run /review on my current changes'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      lastOutput: 'Updated the reconnect flow and added regression tests.'
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '\u001b[10;1H\u001b[2K',
      'Run /review on my current changes'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      lastOutput: 'Updated the reconnect flow and added regression tests.'
    });
  });

  it('keeps the last Claude agent output instead of prompt input text', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 10
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      'The implementation is ready to test.',
      '\u001b[10;1H\u001b[2K',
      '> explain the reload bug'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      lastOutput: 'The implementation is ready to test.'
    });
  });

  it('keeps the last Claude agent output instead of boxed prompt input text', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 12
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● The reload fix is ready to verify.',
      '\u001b[9;1H',
      '╭────────────────────────────────────────────────────────────╮',
      '\u001b[10;1H',
      '│ > please fix the reload issue                              │',
      '\u001b[11;1H',
      '╰────────────────────────────────────────────────────────────╯',
      '\u001b[12;1H',
      '? for shortcuts · ← for agents'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: '● The reload fix is ready to verify.'
    });
  });

  it('keeps the last Claude agent output instead of a boxed empty prompt placeholder', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 12
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● I found the issue in the terminal session mapping.',
      '\u001b[9;1H',
      '╭────────────────────────────────────────────────────────────╮',
      '\u001b[10;1H',
      '│ >                                                        │',
      '\u001b[11;1H',
      '╰────────────────────────────────────────────────────────────╯'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: '● I found the issue in the terminal session mapping.'
    });
  });

  it('keeps assistant progress and tool calls as the last output instead of footer chrome', async () => {
    expect(summarizeAgentOutput([
      'Thinking through the implementation path...',
      '· Ready · Context 6% used · 14.8K used'
    ].join('\n'))).toBe('Thinking through the implementation path...');
    expect(summarizeAgentOutput([
      'Running command: npm test',
      'Working (5s • esc to interrupt)'
    ].join('\n'))).toBe('Running command: npm test');
    expect(summarizeAgentOutput([
      'Bash(npm test)',
      '· Ready · Context 6% used · 14.8K used'
    ].join('\n'))).toBe('Bash(npm test)');
  });

  it('ignores tmux status lines when summarizing the current agent progress', () => {
    expect(summarizeAgentOutput([
      'Running command: npm test',
      '[multi-agent-session-1] 0:codex* "repo" 2026-06-04 12:34'
    ].join('\n'))).toBe('Running command: npm test');
    expect(summarizeAgentOutput([
      'Reading src/extension.ts',
      '[multi-agent-session-1] 0:codex* "repo" Thu Jun 04 12:34'
    ].join('\n'))).toBe('Reading src/extension.ts');
  });

  it('prefers the visible ready footer over a stale working terminal title', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'codex',
      columns: 80,
      rows: 4
    });

    await tracker.push('\u001b]0;Working (2s)\u0007\u001b[4;1H\u001b[2KWorking (2s • esc to interrupt)');
    expect(tracker.snapshot().status).toBe('running');

    await tracker.push('\u001b[4;1H\u001b[2K· Ready · Context 6% used · 14.8K used');

    expect(tracker.snapshot().status).toBe('ready');
  });

  it('detects Claude as ready when the prompt returns after a response', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 80,
      rows: 6
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '✻ Thinking…',
      '\u001b[6;1H',
      'Esc to interrupt'
    ].join(''));
    expect(tracker.snapshot().status).toBe('running');

    await tracker.push([
      '\u001b[2J\u001b[H',
      'Hi! How can I help?',
      '\u001b[6;1H\u001b[2K',
      '> '
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: 'Hi! How can I help?'
    });
  });

  it('lets a returned Claude prompt override stale waiting text elsewhere on screen', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 10
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      'Do you want to allow this command?',
      '\u001b[3;1H',
      '● The command has completed.',
      '\u001b[10;1H\u001b[2K',
      '> '
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: '● The command has completed.'
    });
  });

  it('keeps a current permission prompt in waiting state', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 8
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● I need permission to continue.',
      '\u001b[8;1H',
      'Do you want to allow this command?'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'waiting',
      lastOutput: 'Do you want to allow this command?'
    });
  });

  it('detects the real Claude ready footer after a Hi response instead of stale interrupt chrome', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 12
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '❯ Hi',
      '\u001b[7;1H',
      '* Frolicking…',
      '\u001b[10;1H',
      'esc to interrupt                       ● high · /effort'
    ].join(''));
    expect(tracker.snapshot().status).toBe('running');

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● Hi! 👋 What can I help you with today?',
      '\u001b[2;1H',
      '  What would you like to do?',
      '\u001b[8;1H',
      '✻ Cogitated for 6s',
      '\u001b[12;1H',
      '? for shortcuts · ← for agents'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: 'What would you like to do?'
    });
  });

  it('keeps Claude interrupt chrome out of the last output line', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 10
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● I checked the current changes and found two issues.',
      '\u001b[9;1H',
      'esc to interrupt                       ● high · /effort'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'running',
      lastOutput: '● I checked the current changes and found two issues.'
    });
  });

  it('treats a Claude prompt with unsubmitted input as ready', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 10
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● The implementation is ready to test.',
      '\u001b[8;1H',
      'esc to interrupt                       ● high · /effort',
      '\u001b[10;1H',
      '> please keep this draft in the input box'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'ready',
      lastOutput: '● The implementation is ready to test.'
    });
  });

  it('keeps Claude plan mode footer out of the last output line', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 10
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● I switched into planning and will inspect the code first.',
      '\u001b[10;1H\u001b[2K',
      'Plan mode on'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      lastOutput: '● I switched into planning and will inspect the code first.'
    });
  });

  it('cleans a persisted Claude plan mode footer placeholder', () => {
    expect(normalizeStoredAgentOutput('Plan mode on', 'claude')).toBe('');
  });

  it('still treats a visible Claude permission prompt as waiting output', async () => {
    const tracker = new AgentOutputTracker({
      provider: 'claude',
      columns: 100,
      rows: 8
    });

    await tracker.push([
      '\u001b[2J\u001b[H',
      '● I need permission to continue.',
      '\u001b[8;1H',
      'Do you want to allow this command?'
    ].join(''));

    expect(tracker.snapshot()).toMatchObject({
      status: 'waiting',
      lastOutput: 'Do you want to allow this command?'
    });
  });
});
