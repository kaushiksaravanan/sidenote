import {
  KEY_BASED_PROVIDER_IDS,
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  parseMaxNestingDepth,
  PROVIDER_IDS,
  PROVIDER_LABELS,
  SUGGESTED_MODELS,
  isKeyBasedProviderId,
  isProviderId,
  type KeyBasedProviderId,
  type ProviderId,
  type SidenoteSettings,
} from '../config';

/**
 * Pure model for the Sidenote settings page (a webview). Nothing here touches
 * `vscode`, so it is unit-tested directly. API keys never travel to the
 * webview: it only learns whether a key is stored.
 */

export type ProviderCard = {
  id: ProviderId;
  label: string;
  description: string;
  /** True when a stored key is required before Explain will call it. */
  needsKey: boolean;
  /** True when the provider can take a key at all (OpenAI-compatible: optional). */
  acceptsKey: boolean;
  hasKey: boolean;
  suggestedModels: readonly string[];
  /** Where to get a key or sign in, shown as plain text. */
  keyHint: string;
};

export type SettingsPageState = {
  settings: SidenoteSettings;
  providers: ProviderCard[];
  /** What would stop Explain with the saved settings. Empty means ready. */
  warnings: string[];
};

export const PROVIDER_DESCRIPTIONS: Record<ProviderId, string> = {
  'claude-code': 'Runs the local claude CLI with your Claude subscription. No API key.',
  codex: 'Uses your ChatGPT plan through the local Codex CLI. Run codex login to sign in.',
  openai: 'ChatGPT models through the OpenAI API. Needs an OpenAI API key.',
  anthropic: 'Claude models through the Anthropic API. Needs an Anthropic API key.',
  gemini: 'Gemini models through the Gemini API (Google AI Studio). Needs a Gemini API key.',
  grok: 'Grok models through the xAI API. Needs an xAI API key.',
  'openai-compatible': 'Any OpenAI-compatible endpoint, such as Ollama or OpenRouter. Key optional.',
};

export const PROVIDER_KEY_HINTS: Record<ProviderId, string> = {
  'claude-code': 'Sign in by running claude in a terminal.',
  codex: 'Run codex login and choose Sign in with ChatGPT.',
  openai: 'Create a key at platform.openai.com. A ChatGPT plan does not include API usage.',
  anthropic: 'Create a key at console.anthropic.com.',
  gemini: 'Create a key at aistudio.google.com.',
  grok: 'Create a key at console.x.ai.',
  'openai-compatible': 'Only needed if your endpoint asks for one.',
};

export function buildSettingsPageState(input: {
  settings: SidenoteSettings;
  storedKeys: ReadonlySet<ProviderId>;
}): SettingsPageState {
  const providers: ProviderCard[] = PROVIDER_IDS.map((id) => ({
      id,
      label: PROVIDER_LABELS[id],
      description: PROVIDER_DESCRIPTIONS[id],
      needsKey: isKeyBasedProviderId(id) && id !== 'openai-compatible',
      acceptsKey: isKeyBasedProviderId(id),
      hasKey: input.storedKeys.has(id),
      suggestedModels: SUGGESTED_MODELS[id],
      keyHint: PROVIDER_KEY_HINTS[id],
  }));
  const settings = { ...input.settings };
  return { settings, providers, warnings: settingsWarnings({ settings, providers }) };
}

export type SaveSettingsMessage = {
  type: 'save';
  provider: ProviderId;
  model: string;
  baseUrl: string;
  claudeCodePath: string;
  timeoutSeconds: number;
  maxNestingDepth: number;
};

export type SettingsPageMessage =
  | { type: 'ready' }
  | SaveSettingsMessage
  | { type: 'storeKey'; provider: KeyBasedProviderId; key: string }
  | { type: 'clearKey'; provider: KeyBasedProviderId };

/**
 * Validates a message from the webview. Anything malformed is dropped
 * (`undefined`) rather than half-applied.
 */
export function parseSettingsPageMessage(raw: unknown): SettingsPageMessage | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  switch (record.type) {
    case 'ready':
      return { type: 'ready' };
    case 'save': {
      if (!isProviderId(record.provider)) {
        return undefined;
      }
      const timeout = Number(record.timeoutSeconds);
      if (!Number.isFinite(timeout)) {
        return undefined;
      }
      return {
        type: 'save',
        provider: record.provider,
        model: asTrimmedString(record.model),
        baseUrl: asTrimmedString(record.baseUrl),
        claudeCodePath: asTrimmedString(record.claudeCodePath),
        timeoutSeconds: Math.min(Math.max(Math.round(timeout), MIN_TIMEOUT_SECONDS), MAX_TIMEOUT_SECONDS),
        maxNestingDepth: parseMaxNestingDepth(record.maxNestingDepth),
      };
    }
    case 'storeKey': {
      if (!isKeyBasedProviderId(record.provider) || typeof record.key !== 'string') {
        return undefined;
      }
      const key = record.key.trim();
      return key.length > 0 ? { type: 'storeKey', provider: record.provider, key } : undefined;
    }
    case 'clearKey':
      return isKeyBasedProviderId(record.provider) ? { type: 'clearKey', provider: record.provider } : undefined;
    default:
      return undefined;
  }
}

export type SettingUpdate = { key: keyof SidenoteSettings; value: string | number };

/**
 * Settings that differ from what is stored now. Unchanged values are not
 * rewritten, so saving the page does not copy defaults into settings.json.
 */
export function settingsUpdates(current: SidenoteSettings, message: SaveSettingsMessage): SettingUpdate[] {
  const next: SidenoteSettings = {
    provider: message.provider,
    model: message.model,
    baseUrl: message.baseUrl,
    claudeCodePath: message.claudeCodePath,
    timeoutSeconds: message.timeoutSeconds,
    maxNestingDepth: message.maxNestingDepth,
  };
  const keys: Array<keyof SidenoteSettings> = [
    'provider',
    'model',
    'baseUrl',
    'claudeCodePath',
    'timeoutSeconds',
    'maxNestingDepth',
  ];
  return keys.filter((key) => next[key] !== current[key]).map((key) => ({ key, value: next[key] }));
}

/**
 * Problems that would stop Explain with the chosen settings, worded for the
 * page. Empty means ready.
 */
export function settingsWarnings(state: Pick<SettingsPageState, 'settings' | 'providers'>): string[] {
  const { settings } = state;
  const card = state.providers.find((provider) => provider.id === settings.provider);
  const warnings: string[] = [];
  if (card === undefined) {
    return warnings;
  }
  if (card.needsKey && !card.hasKey) {
    warnings.push(`Add your ${card.label} API key below before explaining.`);
  }
  if (card.acceptsKey && settings.model.length === 0) {
    warnings.push(`Choose a model for ${card.label}.`);
  }
  if (settings.provider === 'openai-compatible' && settings.baseUrl.length === 0) {
    warnings.push('Set the base URL for your OpenAI-compatible endpoint.');
  }
  return warnings;
}

/** Workspace values override user values, so write where the active value lives. */
export function settingsTargetFor(inspected: { workspaceValue?: unknown } | undefined): 'workspace' | 'global' {
  return inspected?.workspaceValue !== undefined ? 'workspace' : 'global';
}

export const KEY_PROVIDERS: readonly KeyBasedProviderId[] = KEY_BASED_PROVIDER_IDS;

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
