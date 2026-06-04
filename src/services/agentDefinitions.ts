export interface AgentProfileDefinition {
  id: string;
  label: string;
  provider: string;
  commandLine: string;
  model: string;
  context: string;
  env: Record<string, string>;
  icon: string;
}

export type AgentDefinition = AgentProfileDefinition;

export interface AgentProfileInput {
  id: string;
  label: string;
  provider?: string;
  commandLine: string;
  model?: string;
  context?: string;
  env?: Record<string, string>;
  icon?: string;
}

export interface LegacyAgentDefinitionInput {
  id: string;
  label: string;
  executable: string;
  defaultModels?: string[];
  argsTemplate?: string[];
  env?: Record<string, string>;
  icon?: string;
}

export interface AgentProfileConfig {
  profiles?: AgentProfileInput[];
  agents?: LegacyAgentDefinitionInput[];
  agentEnv?: Record<string, Record<string, string>>;
}

const DEFAULT_PROFILES: AgentProfileDefinition[] = [
  {
    id: 'codex',
    label: 'Codex',
    provider: 'codex',
    commandLine: 'codex',
    model: 'default',
    context: 'workspace',
    env: {},
    icon: 'codex'
  },
  {
    id: 'claude',
    label: 'Claude',
    provider: 'claude',
    commandLine: 'claude',
    model: 'default',
    context: 'workspace',
    env: {},
    icon: 'claude'
  }
];

export function loadAgentProfiles(config: AgentProfileConfig): AgentProfileDefinition[] {
  const byId = new Map(DEFAULT_PROFILES.map((profile) => [profile.id, profile]));

  for (const legacyAgent of config.agents ?? []) {
    const legacyProfile = legacyAgentToProfile(legacyAgent);
    byId.set(legacyProfile.id, legacyProfile);
  }

  for (const profile of config.profiles ?? []) {
    const normalized = normalizeProfile(profile);
    byId.set(normalized.id, normalized);
  }

  const profileEnv = config.agentEnv ?? {};

  return [...byId.values()].map((profile) => ({
    ...profile,
    env: {
      ...profile.env,
      ...(profileEnv[profile.id] ?? {}),
      ...(profileEnv[profile.provider] ?? {})
    }
  }));
}

export const loadAgentDefinitions = loadAgentProfiles;

function normalizeProfile(input: AgentProfileInput): AgentProfileDefinition {
  assertNonEmpty(input.id, 'Profile id');
  assertNonEmpty(input.label, 'Profile label');
  assertNonEmpty(input.commandLine, 'Profile command');

  const provider = input.provider?.trim() || input.id.trim();

  return {
    id: input.id.trim(),
    label: input.label.trim(),
    provider,
    commandLine: input.commandLine.trim(),
    model: input.model?.trim() || 'default',
    context: input.context?.trim() || 'workspace',
    env: sanitizeEnv(input.env ?? {}),
    icon: input.icon?.trim() || provider
  };
}

function legacyAgentToProfile(input: LegacyAgentDefinitionInput): AgentProfileDefinition {
  assertNonEmpty(input.id, 'Agent id');
  assertNonEmpty(input.label, 'Agent label');
  assertNonEmpty(input.executable, 'Agent executable');

  const model = input.defaultModels?.find((candidate) => candidate.trim().length > 0) ?? 'default';
  const args = (input.argsTemplate ?? []).map((arg) => arg.replaceAll('${model}', model));
  const commandLine = [input.executable.trim(), ...args]
    .filter((part) => part.length > 0)
    .join(' ');

  return normalizeProfile({
    id: input.id,
    label: input.label,
    provider: input.id,
    commandLine,
    model,
    context: 'workspace',
    env: input.env,
    icon: input.icon
  });
}

function sanitizeEnv(env: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
    clean[key] = String(value);
  }
  return clean;
}

function assertNonEmpty(value: string | undefined, label: string): void {
  if (!value || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
}
