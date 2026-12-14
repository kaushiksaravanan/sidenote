export const CONFIG_SECTION = 'sidenote';

export const PROVIDER_IDS = ['claude-code', 'codex', 'openai', 'anthropic', 'gemini', 'grok', 'openai-compatible'] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const DEFAULT_PROVIDER: ProviderId = 'claude-code';

export const DEFAULT_CLAUDE_CODE_PATH = 'claude';

/** Default wait for a provider response. Claude Code often needs 30–90s+ for a file. */
export const DEFAULT_TIMEOUT_SECONDS = 180;

export const MIN_TIMEOUT_SECONDS = 1;

export const MAX_TIMEOUT_SECONDS = 600;

/** Margin label width in px (`sidenote.labelWidth`). Labels are drawn at 12px. */
export const DEFAULT_LABEL_WIDTH_PX = 320;

export const MIN_LABEL_WIDTH_PX = 120;

export const MAX_LABEL_WIDTH_PX = 800;

/** Setting value → label width; out-of-range values are clamped, junk uses the default. */
export function parseLabelWidthPx(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_LABEL_WIDTH_PX;
  }
  return Math.min(MAX_LABEL_WIDTH_PX, Math.max(MIN_LABEL_WIDTH_PX, Math.round(value)));
}

/**
 * How many levels of nested blocks get a sidenote (`sidenote.maxNestingDepth`).
 * 1 = top-level blocks only, 2 = top level plus one nested level, and so on.
 * 0 means no limit.
 */
export const DEFAULT_MAX_NESTING_DEPTH = 0;

export const MIN_MAX_NESTING_DEPTH = 0;

export const MAX_MAX_NESTING_DEPTH = 10;

/** Setting value → depth limit; out-of-range values are clamped, junk uses the default (no limit). */
export function parseMaxNestingDepth(value: unknown): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : DEFAULT_MAX_NESTING_DEPTH;
  if (!Number.isFinite(n)) {
    return DEFAULT_MAX_NESTING_DEPTH;
  }
  return Math.min(MAX_MAX_NESTING_DEPTH, Math.max(MIN_MAX_NESTING_DEPTH, Math.round(n)));
}

export const KEY_BASED_PROVIDER_IDS = ['openai', 'anthropic', 'gemini', 'grok', 'openai-compatible'] as const;

export type KeyBasedProviderId = (typeof KEY_BASED_PROVIDER_IDS)[number];

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex (ChatGPT subscription)',
  openai: 'ChatGPT (OpenAI)',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  grok: 'Grok (xAI)',
  'openai-compatible': 'OpenAI-compatible',
};

/**
 * Model names offered as suggestions on the settings page. They are hints, not
 * defaults: Sidenote never sends a model the user did not pick. Checked against
 * each provider's model docs in December 2026; any name the API accepts works.
 */
export const SUGGESTED_MODELS: Record<ProviderId, readonly string[]> = {
  'claude-code': ['sonnet', 'opus', 'haiku'],
  codex: ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra'],
  openai: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna'],
  anthropic: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  gemini: ['gemini-3.8-flash', 'gemini-4-argon'],
  grok: ['grok-4.7', 'grok-4.20-0309-non-reasoning'],
  'openai-compatible': [],
};

export const CLAUDE_CODE_NO_API_KEY_MESSAGE =
  'Claude Code uses your Claude subscription through the local CLI. No API key is needed.';

export type SidenoteSettings = {
  provider: ProviderId;
  model: string;
  baseUrl: string;
  claudeCodePath: string;
  timeoutSeconds: number;
  maxNestingDepth: number;
};

/** Subset of `vscode.SecretStorage` used so tests can inject a fake. */
export type SecretStorageLike = {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
};

export type SettingsReader = {
  get<T = unknown>(key: string): T | undefined;
};

export type ApiKeyCommandUi = {
  pickAction(input: { provider: ProviderId; hasKey: boolean }): Promise<'set' | 'clear' | undefined>;
  promptSecret(provider: ProviderId): Promise<string | undefined>;
  confirmClear(provider: ProviderId): Promise<boolean>;
};

export type ApiKeyCommandResult = 'stored' | 'cleared' | 'cancelled';

const API_KEY_SECRET_PREFIX = 'sidenote.apiKey.';

let boundGetSection: (() => SettingsReader) | undefined;
let boundSecrets: SecretStorageLike | undefined;

export function apiKeySecretId(provider: ProviderId): string {
  return `${API_KEY_SECRET_PREFIX}${provider}`;
}

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value);
}

export function providerNeedsApiKey(provider: ProviderId): boolean {
  return isKeyBasedProviderId(provider);
}

export function isKeyBasedProviderId(value: unknown): value is KeyBasedProviderId {
  return typeof value === 'string' && (KEY_BASED_PROVIDER_IDS as readonly string[]).includes(value);
}

export function initializeConfig(input: {
  getSection: () => SettingsReader;
  secrets: SecretStorageLike;
}): void {
  boundGetSection = input.getSection;
  boundSecrets = input.secrets;
}

export function readSettings(section: SettingsReader): SidenoteSettings {
  const claudeCodePath = parseString(section.get('claudeCodePath'));
  return {
    provider: parseProvider(section.get('provider')),
    model: parseString(section.get('model')),
    baseUrl: parseString(section.get('baseUrl')),
    claudeCodePath: claudeCodePath.length > 0 ? claudeCodePath : DEFAULT_CLAUDE_CODE_PATH,
    timeoutSeconds: parseTimeoutSeconds(section.get('timeoutSeconds')),
    maxNestingDepth: parseMaxNestingDepth(section.get('maxNestingDepth')),
  };
}

export function getConfig(section?: SettingsReader): SidenoteSettings {
  if (section) {
    return readSettings(section);
  }
  if (!boundGetSection) {
    throw new Error('Sidenote configuration is not initialized. Call initializeConfig() from activate().');
  }
  return readSettings(boundGetSection());
}

export async function readApiKey(secrets: SecretStorageLike, provider: ProviderId): Promise<string | undefined> {
  const value = await secrets.get(apiKeySecretId(provider));
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function writeApiKey(
  secrets: SecretStorageLike,
  provider: ProviderId,
  apiKey: string,
): Promise<void> {
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) {
    throw new Error('API key must not be empty.');
  }
  await secrets.store(apiKeySecretId(provider), trimmed);
}

export async function deleteApiKey(secrets: SecretStorageLike, provider: ProviderId): Promise<void> {
  await secrets.delete(apiKeySecretId(provider));
}

export function requireSecrets(): SecretStorageLike {
  if (!boundSecrets) {
    throw new Error('Sidenote SecretStorage is not initialized. Call initializeConfig() from activate().');
  }
  return boundSecrets;
}

export async function getApiKey(
  provider?: ProviderId,
  secrets: SecretStorageLike = requireSecrets(),
): Promise<string | undefined> {
  return readApiKey(secrets, provider ?? getConfig().provider);
}

export async function setOrClearApiKey(
  secrets: SecretStorageLike,
  provider: ProviderId,
  ui: ApiKeyCommandUi,
): Promise<ApiKeyCommandResult> {
  const hasKey = (await readApiKey(secrets, provider)) !== undefined;
  const action = hasKey ? await ui.pickAction({ provider, hasKey }) : 'set';
  if (action === undefined) {
    return 'cancelled';
  }

  if (action === 'clear') {
    const confirmed = await ui.confirmClear(provider);
    if (!confirmed) {
      return 'cancelled';
    }
    await deleteApiKey(secrets, provider);
    return 'cleared';
  }

  const value = await ui.promptSecret(provider);
  if (value === undefined) {
    return 'cancelled';
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return 'cancelled';
  }
  await writeApiKey(secrets, provider, trimmed);
  return 'stored';
}

function parseProvider(value: unknown): ProviderId {
  return isProviderId(value) ? value : DEFAULT_PROVIDER;
}

function parseString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function parseTimeoutSeconds(value: unknown): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isFinite(n) || n <= 0) {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  return Math.min(Math.max(Math.round(n), MIN_TIMEOUT_SECONDS), MAX_TIMEOUT_SECONDS);
}
