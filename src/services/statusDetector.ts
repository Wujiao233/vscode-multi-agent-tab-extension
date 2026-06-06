import { Terminal } from '@xterm/headless';

import type { SessionStatus } from '../domain/session.js';

export interface AgentOutputSnapshot {
  status: Extract<SessionStatus, 'ready' | 'running' | 'waiting'>;
  lastOutput: string;
}

export interface AgentOutputTrackerOptions {
  provider?: string;
  model?: string;
  columns?: number;
  rows?: number;
}

export interface AgentOutputDimensions {
  columns: number;
  rows: number;
}

const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const MAX_TRACKED_LINES = 120;
const CLEAR_LINE_MARKER = '\uE000';
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_PATTERN = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
const ANSI_SINGLE_PATTERN = /\u001b[@-Z\\-_]/g;
const ANSI_CHARSET_PATTERN = /\u001b[()#][0-9A-Za-z]/g;
const CONTROL_PATTERN = /[\u0000-\u0007\u000B\u000C\u000E-\u001F\u007F]/g;
const BOX_LINE_PATTERN = /^[\s╭╮╰╯│┃┌┐└┘├┤┬┴┼─━═_\-+|]+$/;
const SEPARATOR_PATTERN = /^[-─━═_]{6,}$/;
const SPINNER_PATTERN = /^[⠁⠂⠄⡀⢀⠠⠐⠈⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\\-·. ]+$/;
const WAITING_PATTERN = /\b(do you trust|repair codex local data|do you want|allow this|approve|approval|press enter|continue\?|waiting for|y\/n|yes\/no|confirm|permission|action required)\b/i;
const WAITING_EXTRACT_PATTERN = /(do you trust|repair codex local data|do you want|allow this|approve|approval|press enter|continue\?|waiting for|y\/n|yes\/no|confirm|permission|action required)\b/i;
const RUNNING_PATTERN = /\b(starting|working|thinking|running|executing|editing|applying|processing|searching|reading|writing|calling|analyzing|esc to interrupt)\b/i;
const READY_PATTERN = /(?:^|[\s·•])ready\b|\?\s*for\s*shortcuts\b|\b(what would you like|how can i help|awaiting|enter a prompt|type your request|idle)\b/i;

type StatusCandidate = Extract<SessionStatus, 'ready' | 'running' | 'waiting'>;

export class AgentOutputTracker {
  private terminal: Terminal;
  private dimensions: AgentOutputDimensions;
  private terminalTitle = '';
  private lastMeaningfulOutput = '';
  private currentStatus: AgentOutputSnapshot['status'] = 'running';
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: AgentOutputTrackerOptions = {}) {
    this.dimensions = normalizeDimensions({
      columns: options.columns,
      rows: options.rows
    });
    this.terminal = this.createTerminal();
  }

  async push(output: string): Promise<AgentOutputSnapshot> {
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.writeToTerminal(output))
      .then(() => {
        this.refreshFromScreen();
      });
    await this.writeChain;
    return this.snapshot();
  }

  setDimensions(dimensions: AgentOutputDimensions): void {
    const nextDimensions = normalizeDimensions(dimensions);
    this.dimensions = nextDimensions;
    this.terminal.resize(nextDimensions.columns, nextDimensions.rows);
    this.refreshFromScreen();
  }

  snapshot(): AgentOutputSnapshot {
    return {
      status: this.currentStatus,
      lastOutput: this.lastMeaningfulOutput
    };
  }

  private createTerminal(): Terminal {
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: this.dimensions.columns,
      rows: this.dimensions.rows,
      scrollback: MAX_TRACKED_LINES,
      // PTY streams already include the CR/LF behavior the agent emitted.
      convertEol: false,
      logLevel: 'off'
    });
    terminal.onTitleChange((title) => {
      this.terminalTitle = normalizeAgentLine(title);
      this.refreshFromScreen();
    });
    return terminal;
  }

  private writeToTerminal(output: string): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        resolve();
      };
      this.terminal.write(output, finish);
      timer = setTimeout(finish, 100);
    });
  }

  private refreshFromScreen(): void {
    const visibleRows = this.readVisibleRows();
    const trackedRows = this.readTrackedRows();
    const normalizedVisibleRows = visibleRows.flatMap(normalizeScreenLine).filter(Boolean);
    const normalizedTrackedRows = trackedRows.flatMap(normalizeScreenLine).filter(Boolean);
    const visibleStatusText = normalizedVisibleRows.join('\n');
    const meaningful = normalizedTrackedRows.filter((line) => isMeaningfulAgentLine(line, this.options.provider));

    if (meaningful.length > 0) {
      this.lastMeaningfulOutput = meaningful.at(-1) ?? this.lastMeaningfulOutput;
    }
    this.currentStatus = inferVisibleAgentStatus(
      normalizedVisibleRows,
      visibleStatusText,
      this.terminalTitle,
      this.options.provider
    );
  }

  private readVisibleRows(): string[] {
    const buffer = this.terminal.buffer.active;
    const start = buffer.baseY;
    return this.readBufferRows(start, start + this.terminal.rows);
  }

  private readTrackedRows(): string[] {
    const buffer = this.terminal.buffer.active;
    const start = Math.max(0, buffer.length - MAX_TRACKED_LINES);
    return this.readBufferRows(start, buffer.length);
  }

  private readBufferRows(start: number, end: number): string[] {
    const buffer = this.terminal.buffer.active;
    const rows: string[] = [];
    for (let index = start; index < end; index += 1) {
      const line = buffer.getLine(index);
      if (!line) {
        continue;
      }
      const text = line.translateToString(true);
      if (line.isWrapped && rows.length > 0) {
        rows[rows.length - 1] += text;
      } else {
        rows.push(text);
      }
    }
    return rows;
  }
}

export function inferAgentStatus(output: string): Extract<SessionStatus, 'ready' | 'running' | 'waiting'> {
  const text = sanitizeTerminalOutput(output).toLowerCase();
  const latest = latestStatusCandidate([
    { status: 'waiting', index: findLastMatchIndex(text, WAITING_PATTERN) },
    { status: 'running', index: findLastMatchIndex(text, RUNNING_PATTERN) },
    { status: 'ready', index: findLastMatchIndex(text, READY_PATTERN) }
  ]);

  return latest ?? 'running';
}

function inferVisibleAgentStatus(
  visibleRows: string[],
  visibleOutput: string,
  terminalTitle: string,
  provider?: string
): Extract<SessionStatus, 'ready' | 'running' | 'waiting'> {
  const visibleText = sanitizeTerminalOutput(visibleOutput).toLowerCase();
  const titleText = sanitizeTerminalOutput(terminalTitle).toLowerCase();
  const claudePromptIndex = isClaudeProvider(provider)
    ? findLastRowStartIndex(visibleRows, isClaudeEditablePromptLine)
    : -1;

  const visibleCandidate = latestStatusCandidate([
    { status: 'waiting', index: findLastMatchIndex(visibleText, WAITING_PATTERN) },
    { status: 'running', index: findLastMatchIndex(visibleText, RUNNING_PATTERN) },
    { status: 'ready', index: findLastMatchIndex(visibleText, READY_PATTERN) },
    { status: 'ready', index: claudePromptIndex }
  ]);
  if (visibleCandidate) {
    return visibleCandidate;
  }

  const titleCandidate = latestStatusCandidate([
    { status: 'waiting', index: findLastMatchIndex(titleText, WAITING_PATTERN) },
    { status: 'running', index: findLastMatchIndex(titleText, RUNNING_PATTERN) },
    { status: 'ready', index: findLastMatchIndex(titleText, READY_PATTERN) }
  ]);
  return titleCandidate ?? 'running';
}

export function summarizeAgentOutput(output: string, maxLength = 140): string {
  const lines = normalizeControlOutput(output)
    .split(/\r?\n/)
    .flatMap((line) => line.split(CLEAR_LINE_MARKER))
    .map(normalizeAgentLine)
    .filter((line) => isMeaningfulAgentLine(line));
  const summary = lines.at(-1) ?? '';

  if (summary.length <= maxLength) {
    return summary;
  }

  return `${summary.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function normalizeStoredAgentOutput(output: string | undefined, provider?: string): string {
  const normalized = normalizeAgentLine(output ?? '');
  return isStoredOutputChromeLine(normalized, provider) ? '' : normalized;
}

export function sanitizeTerminalOutput(output: string): string {
  return normalizeControlOutput(output)
    .replaceAll(CLEAR_LINE_MARKER, '')
    .replace(/\r/g, '\n');
}

function normalizeDimensions(dimensions: Partial<AgentOutputDimensions>): AgentOutputDimensions {
  return {
    columns: Math.max(2, Math.floor(dimensions.columns ?? DEFAULT_COLUMNS)),
    rows: Math.max(2, Math.floor(dimensions.rows ?? DEFAULT_ROWS))
  };
}

function normalizeControlOutput(output: string): string {
  return output
    .replace(/\u001b\[[0-9;?]*[12]?K/g, CLEAR_LINE_MARKER)
    .replace(ANSI_OSC_PATTERN, '')
    .replace(ANSI_CHARSET_PATTERN, '')
    .replace(ANSI_PATTERN, '')
    .replace(ANSI_SINGLE_PATTERN, '')
    .replace(CONTROL_PATTERN, '')
    .replaceAll('(B', '')
    .replaceAll(')0', '')
    .replaceAll('(0', '')
    .replaceAll(')B', '');
}

function normalizeAgentLine(line: string): string {
  return repairKnownTuiFragments(line)
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeScreenLine(line: string): string[] {
  const normalized = normalizeAgentLine(line);
  if (!normalized) {
    return [];
  }

  const waitingMatch = WAITING_EXTRACT_PATTERN.exec(normalized);
  if (waitingMatch && waitingMatch.index > 0) {
    return [normalized.slice(waitingMatch.index).trim()];
  }

  return [normalized];
}

function repairKnownTuiFragments(line: string): string {
  return line.replace(/\bWork(?:\([A-Za-z0-9])?i?ng?(?:\([A-Za-z0-9])?\b/gi, 'Working');
}

function isMeaningfulAgentLine(line: string, provider?: string): boolean {
  if (!line) {
    return false;
  }
  if (isWaitingPrompt(line)) {
    return true;
  }
  if (isTerminalChromeLine(line, provider)) {
    return false;
  }
  return true;
}

function isWaitingPrompt(line: string): boolean {
  return WAITING_PATTERN.test(line);
}

function isStoredOutputChromeLine(line: string, provider?: string): boolean {
  if (!line) {
    return true;
  }
  const lower = line.toLowerCase();
  if (isClaudeProvider(provider) && isClaudeFooterChromeLine(line)) {
    return true;
  }
  if (isClaudeProvider(provider) && isClaudePromptChromeLine(line)) {
    return true;
  }
  if (/^>\s*$/.test(line)) {
    return true;
  }
  if (/^(?:press\s+)?esc to interrupt\b/.test(lower)) {
    return true;
  }
  if (lower === 'run /review on my current changes') {
    return true;
  }
  if (/^\[multi-agent-[^\]]+\]\s+\d+:[^\s]+/.test(lower)) {
    return true;
  }
  return false;
}

function isTerminalChromeLine(line: string, provider?: string): boolean {
  const lower = line.toLowerCase();
  if (isClaudeProvider(provider) && isClaudeFooterChromeLine(line)) {
    return true;
  }
  if (isClaudeProvider(provider) && isClaudePromptChromeLine(line)) {
    return true;
  }
  if (/^(?:press\s+)?esc to interrupt\b/.test(lower)) {
    return true;
  }
  if (SEPARATOR_PATTERN.test(line)) {
    return true;
  }
  if (BOX_LINE_PATTERN.test(line) && !/[a-z0-9]/i.test(line)) {
    return true;
  }
  if (SPINNER_PATTERN.test(line) && line.length <= 8) {
    return true;
  }
  if (/^╭.*codex.*╮$/i.test(line) || /^╰.*╯$/.test(line)) {
    return true;
  }
  if (/starting mcp servers\b/.test(lower)) {
    return true;
  }
  if (/^(working|thinking|starting|running)(?:\s*\(|$)/.test(lower)) {
    return true;
  }
  if (/^(?:[✢✣✤✥✦✧✶✻✽*·]\s*)?(?:frolicking|elucidating|cogitated for|running stop hooks)\b/.test(lower)) {
    return true;
  }
  if (/^(?:[·•]\s*)?ready(?:\b|\s|[·•])/.test(lower)) {
    return true;
  }
  if (/^\?\s*for\s*shortcuts\b/.test(lower)) {
    return true;
  }
  if (lower === 'run /review on my current changes') {
    return true;
  }
  if (/^>\s*$/.test(line)) {
    return true;
  }
  if (/^[>❯›]\s+\S/.test(line)) {
    return true;
  }
  if (/^\[multi-agent-[^\]]+\]\s+\d+:[^\s]+/.test(lower)) {
    return true;
  }
  if (/\bcontext\s+\d+% used\b/.test(lower) || /\b\d+(?:\.\d+)?[kmgt]? used\b/.test(lower)) {
    return true;
  }
  if (/^(model|context|tokens?)\b/.test(lower)) {
    return true;
  }
  return false;
}

function isClaudeProvider(provider: string | undefined): boolean {
  return provider?.toLowerCase() === 'claude';
}

function isClaudeFooterChromeLine(line: string): boolean {
  const normalized = line.trim().replace(/^[·•●*✢✣✤✥✦✧✶✻✽]\s*/, '');
  return /^plan mode (?:on|off)\b/i.test(normalized);
}

function isClaudePromptInputLine(line: string): boolean {
  const prompt = normalizeClaudePromptLine(line);
  return /^>\s+\S/.test(prompt) || /^[❯›]\s+\S/.test(prompt);
}

function isClaudePromptChromeLine(line: string): boolean {
  const prompt = normalizeClaudePromptLine(line);
  return /^>\s*(?:\S.*)?$/.test(prompt) || /^[❯›]\s*(?:\S.*)?$/.test(prompt);
}

function isClaudeEditablePromptLine(line: string): boolean {
  return /^>\s*(?:\S.*)?$/.test(normalizeClaudePromptLine(line));
}

function normalizeClaudePromptLine(line: string): string {
  const prompt = line
    .trim()
    .replace(/^[│┃|]\s*/, '')
    .replace(/\s*[│┃|]$/, '')
    .trim();
  return prompt;
}

function latestStatusCandidate(candidates: Array<{ status: StatusCandidate; index: number }>): StatusCandidate | undefined {
  let latest: { status: StatusCandidate; index: number } | undefined;
  for (const candidate of candidates) {
    if (candidate.index < 0) {
      continue;
    }
    if (!latest || candidate.index > latest.index) {
      latest = candidate;
    }
  }
  return latest?.status;
}

function findLastMatchIndex(text: string, pattern: RegExp): number {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  let lastIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = globalPattern.exec(text)) !== null) {
    lastIndex = match.index;
    if (match[0].length === 0) {
      globalPattern.lastIndex += 1;
    }
  }
  return lastIndex;
}

function findLastRowStartIndex(rows: string[], predicate: (row: string) => boolean): number {
  let offset = 0;
  let matchIndex = -1;
  for (const row of rows) {
    if (predicate(row)) {
      matchIndex = offset;
    }
    offset += row.length + 1;
  }
  return matchIndex;
}
