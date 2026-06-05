export interface AgentCommandDetection {
  provider: string;
  label: string;
  model: string;
}

export interface ProcessSnapshot {
  pid: number;
  parentPid?: number;
  commandLine: string;
  cwd?: string;
  executable?: string;
  args?: string[];
}

export interface DetectedAgentProcess extends AgentCommandDetection {
  pid: number;
  commandLine: string;
  cwd?: string;
}

export function detectAgentCommand(commandLine: string): AgentCommandDetection | undefined {
  const segments = splitShellCommandSegments(commandLine);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const agent = detectAgentCommandSegment(segments[index]);
    if (agent) {
      return agent;
    }
  }
  return undefined;
}

export function detectAgentProcess(process: ProcessSnapshot): DetectedAgentProcess | undefined {
  const tokens = process.args && process.args.length > 0
    ? [process.executable ?? process.args[0] ?? '', ...process.args.slice(process.executable ? 0 : 1)]
    : splitCommandLineLenient(process.commandLine);
  const detection = detectAgentFromTokens(tokens) ?? detectAgentCommand(process.commandLine);
  if (!detection) {
    return undefined;
  }

  return {
    ...detection,
    pid: process.pid,
    commandLine: process.commandLine,
    cwd: process.cwd
  };
}

export function splitShellCommandSegments(commandLine: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let escaping = false;

  for (let index = 0; index < commandLine.length; index += 1) {
    const char = commandLine[index];
    const next = commandLine[index + 1];
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === '\\') {
      current += char;
      escaping = true;
      continue;
    }
    if (quote) {
      current += char;
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      current += char;
      quote = char;
      continue;
    }
    if (char === ';' || (char === '&' && next === '&') || (char === '|' && next === '|')) {
      const segment = current.trim();
      if (segment) {
        segments.push(segment);
      }
      current = '';
      if (char !== ';') {
        index += 1;
      }
      continue;
    }
    current += char;
  }

  const segment = current.trim();
  if (segment) {
    segments.push(segment);
  }
  return segments.length > 0 ? segments : [commandLine.trim()];
}

function detectAgentCommandSegment(commandLine: string): AgentCommandDetection | undefined {
  return detectAgentFromTokens(splitCommandLineLenient(commandLine));
}

function detectAgentFromTokens(inputTokens: string[]): AgentCommandDetection | undefined {
  let tokens = unwrapCommandPrefix(inputTokens).filter(Boolean);
  if (tokens.length === 0) {
    return undefined;
  }

  const shellDetection = detectShellCommand(tokens);
  if (shellDetection) {
    return shellDetection;
  }

  tokens = unwrapPackageRunner(tokens);
  const executable = tokens[0] ?? '';
  const binary = normalizeExecutableName(executable);
  const direct = agentFromToken(binary, executable);
  if (direct) {
    return {
      ...direct,
      model: readModelArg(tokens.slice(1)) ?? 'default'
    };
  }

  const pathAgentIndex = isScriptRunner(binary)
    ? tokens.findIndex((token, index) => index > 0 && agentFromToken(normalizeExecutableName(token), token))
    : -1;
  if (pathAgentIndex >= 0) {
    const token = tokens[pathAgentIndex];
    const agent = agentFromToken(normalizeExecutableName(token), token);
    if (agent) {
      return {
        ...agent,
        model: readModelArg(tokens.slice(pathAgentIndex + 1)) ?? readModelArg(tokens) ?? 'default'
      };
    }
  }

  return undefined;
}

function unwrapCommandPrefix(inputTokens: string[]): string[] {
  const tokens = [...inputTokens];
  while (tokens.length > 0) {
    const head = tokens[0];
    if (isEnvironmentAssignment(head)) {
      tokens.shift();
      continue;
    }
    if (head === 'env') {
      tokens.shift();
      while (tokens.length > 0 && (isEnvironmentAssignment(tokens[0]) || tokens[0]?.startsWith('-'))) {
        tokens.shift();
      }
      continue;
    }
    if (head === 'command' || head === 'exec' || head === 'noglob') {
      tokens.shift();
      continue;
    }
    break;
  }
  return tokens;
}

function detectShellCommand(tokens: string[]): AgentCommandDetection | undefined {
  const binary = normalizeExecutableName(tokens[0] ?? '');
  if (binary !== 'sh' && binary !== 'bash' && binary !== 'zsh' && binary !== 'fish') {
    return undefined;
  }
  const commandFlagIndex = tokens.findIndex((token) => token === '-c' || token.endsWith('c') && token.startsWith('-'));
  const command = commandFlagIndex >= 0 ? tokens[commandFlagIndex + 1] : undefined;
  return command ? detectAgentCommand(command) : undefined;
}

function unwrapPackageRunner(tokens: string[]): string[] {
  const binary = normalizeExecutableName(tokens[0] ?? '');
  if (binary === 'npx' || binary === 'bunx') {
    return tokens.slice(1);
  }
  if (binary === 'npm' && (tokens[1] === 'exec' || tokens[1] === 'x')) {
    return tokens.slice(2).filter((token) => token !== '--');
  }
  if (binary === 'pnpm' && tokens[1] === 'dlx') {
    return tokens.slice(2);
  }
  if ((binary === 'yarn' || binary === 'corepack') && tokens[1] === 'dlx') {
    return tokens.slice(2);
  }
  return tokens;
}

function isScriptRunner(binary: string): boolean {
  return binary === 'node'
    || binary === 'nodejs'
    || binary === 'deno'
    || binary === 'bun'
    || binary === 'tsx';
}

function agentFromToken(binary: string, rawToken: string): Omit<AgentCommandDetection, 'model'> | undefined {
  if (binary === 'codex' || hasPathSegment(rawToken, 'codex') || hasPathSegment(rawToken, '@openai')) {
    return {
      provider: 'codex',
      label: 'Codex'
    };
  }
  if (
    binary === 'claude'
    || hasPathSegment(rawToken, 'claude')
    || hasPathSegment(rawToken, 'claude-code')
    || hasPathSegment(rawToken, '@anthropic-ai')
  ) {
    return {
      provider: 'claude',
      label: 'Claude'
    };
  }
  return undefined;
}

function hasPathSegment(token: string, segment: string): boolean {
  return token
    .toLowerCase()
    .split(/[\\/]+/)
    .some((part) => part === segment);
}

function normalizeExecutableName(executable: string): string {
  return executable.split(/[\\/]/).at(-1)?.toLowerCase() ?? executable.toLowerCase();
}

function isEnvironmentAssignment(value: string | undefined): boolean {
  return Boolean(value && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(value));
}

function readModelArg(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if ((arg === '--model' || arg === '-m') && args[index + 1]) {
      return args[index + 1];
    }
    if (arg.startsWith('--model=')) {
      return arg.slice('--model='.length);
    }
  }
  return undefined;
}

function splitCommandLineLenient(commandLine: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let escaping = false;

  for (const char of commandLine.trim()) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === '\\') {
      escaping = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        parts.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }

  if (escaping) {
    current += '\\';
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
}
