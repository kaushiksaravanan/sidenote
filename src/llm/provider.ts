import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { PROVIDER_LABELS, getConfig, providerNeedsApiKey, type ProviderId } from '../config';
import { createAnthropicProvider } from './anthropic';
import { createClaudeCodeProvider } from './claudeCode';
import { createCodexProvider } from './codex';
import { createGeminiProvider } from './gemini';
import { createGrokProvider } from './grok';
import { createOpenAIProvider } from './openai';

export const LLM_ERROR_KINDS = [
  'auth',
  'rate_limit',
  'http',
  'parse',
  'cancelled',
  'timeout',
  'config',
] as const;

export type LlmErrorKind = (typeof LLM_ERROR_KINDS)[number];

/** Instructs the model to emit JSON. OpenAI json_object mode requires the word "JSON" in a message. */
export const JSON_OUTPUT_INSTRUCTION =
  'Respond with JSON only. Do not include markdown fences or extra prose.';

export const DEFAULT_LLM_TIMEOUT_MS = 60_000;

/** Claude Code needs a longer default: CLI startup plus whole-file generation is often 30–90s+. */
export const DEFAULT_CLAUDE_CODE_TIMEOUT_MS = 180_000;

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options?: SpawnOptions,
) => ChildProcess;

export type PathExistsFn = (path: string) => boolean;

export type ReadFileFn = (path: string) => string | undefined;

export type LlmProviderDeps = {
  fetch?: FetchLike;
  timeoutMs?: number;
  spawn?: SpawnFn;
  homedir?: () => string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  existsSync?: PathExistsFn;
  readFileSync?: ReadFileFn;
};

export type LlmSendRequest = {
  prompt: string;
  signal?: AbortSignal;
};

export type LlmSendResult = {
  text: string;
};

export interface LlmProvider {
  readonly id: ProviderId;
  send(request: LlmSendRequest): Promise<LlmSendResult>;
}

export class LlmError extends Error {
  readonly name = 'LlmError';
  readonly kind: LlmErrorKind;
  readonly provider: ProviderId;
  readonly status: number | undefined;

  constructor(input: {
    kind: LlmErrorKind;
    message: string;
    provider: ProviderId;
    status?: number;
    cause?: unknown;
    secrets?: Array<string | undefined>;
  }) {
    super(redactSecrets(input.message, input.secrets ?? []));
    this.kind = input.kind;
    this.provider = input.provider;
    this.status = input.status;
    if (input.cause !== undefined) {
      this.cause = input.cause;
    }
  }

  toJSON(): {
    name: string;
    kind: LlmErrorKind;
    provider: ProviderId;
    status: number | undefined;
    message: string;
  } {
    return {
      name: this.name,
      kind: this.kind,
      provider: this.provider,
      status: this.status,
      message: this.message,
    };
  }
}

export function isLlmError(error: unknown): error is LlmError {
  if (error instanceof LlmError) {
    return true;
  }
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { name?: unknown; kind?: unknown; message?: unknown; provider?: unknown };
  return (
    record.name === 'LlmError' &&
    typeof record.kind === 'string' &&
    (LLM_ERROR_KINDS as readonly string[]).includes(record.kind) &&
    typeof record.message === 'string' &&
    typeof record.provider === 'string'
  );
}

export const SET_API_KEY_ACTION = 'Set API key';

export const SHOW_LOG_ACTION = 'Show log';

export const OPEN_SETTINGS_ACTION = 'Open settings';

export type ExplainFailureNotice = {
  message: string;
  offerSetApiKey: boolean;
  offerShowLog?: boolean;
  offerOpenSettings?: boolean;
};

/**
 * User-facing copy for a failed Explain. `undefined` means stay silent
 * (cancellation). Never instructs a retry loop.
 */
export function explainFailureNotice(error: unknown): ExplainFailureNotice | undefined {
  if (isLlmError(error)) {
    if (error.kind === 'cancelled') {
      return undefined;
    }
    if (error.kind === 'auth') {
      if (!providerNeedsApiKey(error.provider)) {
        return { message: `Sidenote: ${error.message}`, offerSetApiKey: false };
      }
      return {
        message: `Sidenote could not authenticate with ${PROVIDER_LABELS[error.provider]}. Check the API key.`,
        offerSetApiKey: true,
      };
    }
    if (error.kind === 'rate_limit') {
      return {
        message: 'Sidenote was rate-limited. Existing labels were left as they were.',
        offerSetApiKey: false,
      };
    }
    if (error.kind === 'parse') {
      return {
        message:
          'Sidenote could not use the provider response. Nothing from that reply was cached or drawn.',
        offerSetApiKey: false,
        offerShowLog: true,
      };
    }
    if (error.kind === 'timeout') {
      const extra = error.message.replace(/^The request timed out\.?\s*/i, '').trim();
      return {
        message:
          extra.length > 0
            ? `Sidenote timed out waiting for ${PROVIDER_LABELS[error.provider]}. ${extra}`
            : `Sidenote timed out waiting for ${PROVIDER_LABELS[error.provider]}.`,
        offerSetApiKey: false,
        offerShowLog: true,
      };
    }
    if (error.kind === 'config') {
      if (error.provider === 'claude-code') {
        return { message: `Sidenote: ${error.message}`, offerSetApiKey: false };
      }
      return { message: `Sidenote: ${error.message}`, offerSetApiKey: false, offerOpenSettings: true };
    }
    if (error.provider === 'codex') {
      return { message: `Sidenote: ${error.message}`, offerSetApiKey: false, offerShowLog: true };
    }
  }

  if (isNamedError(error, 'AbortError')) {
    return undefined;
  }

  return {
    message: 'Sidenote could not explain this file.',
    offerSetApiKey: false,
  };
}

/**
 * Factory for the provider selected in settings. Reads `src/config.ts` on each
 * call / send so a settings change does not require reloading the extension.
 */
export function getProvider(deps: LlmProviderDeps = {}): LlmProvider {
  const openai = createOpenAIProvider(deps);
  const anthropic = createAnthropicProvider(deps);
  const claudeCode = createClaudeCodeProvider(deps);
  const codex = createCodexProvider(deps);
  const gemini = createGeminiProvider(deps);
  const grok = createGrokProvider(deps);
  return {
    get id() {
      return getConfig().provider;
    },
    send(request) {
      const { provider } = getConfig();
      if (provider === 'claude-code') {
        return claudeCode.send(request);
      }
      if (provider === 'codex') {
        return codex.send(request);
      }
      if (provider === 'anthropic') {
        return anthropic.send(request);
      }
      if (provider === 'gemini') {
        return gemini.send(request);
      }
      if (provider === 'grok') {
        return grok.send(request);
      }
      return openai.send(request);
    },
  };
}

/** VS Code `CancellationToken` → `AbortSignal` without importing `vscode`. */
export function abortSignalFromCancellationToken(token: {
  isCancellationRequested: boolean;
  onCancellationRequested(listener: () => unknown): { dispose(): void };
}): AbortSignal {
  const controller = new AbortController();
  if (token.isCancellationRequested) {
    controller.abort();
    return controller.signal;
  }
  token.onCancellationRequested(() => controller.abort());
  return controller.signal;
}

export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let result = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret.length >= 8) {
      result = result.split(secret).join('[redacted]');
    }
  }
  return result;
}

export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

export function resolveFetch(deps: LlmProviderDeps): FetchLike {
  return deps.fetch ?? fetch;
}

export function resolveTimeoutMs(deps: LlmProviderDeps, fallbackMs = DEFAULT_LLM_TIMEOUT_MS): number {
  if (deps.timeoutMs !== undefined) {
    return deps.timeoutMs;
  }
  try {
    const seconds = getConfig().timeoutSeconds;
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.round(seconds * 1000);
    }
  } catch {
    /* configuration not initialized (unit tests that inject timeoutMs skip this) */
  }
  return fallbackMs;
}

export async function postJson(input: {
  provider: ProviderId;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  apiKey?: string;
  signal?: AbortSignal;
  fetch: FetchLike;
  timeoutMs: number;
  /**
   * Maps a non-2xx response the shared rules do not cover (anything but 401 and
   * 429) to an error kind. Gemini, for example, reports a bad key as 400
   * `API_KEY_INVALID` or 403. The body is only inspected, never put in a message.
   */
  classifyHttpError?: (status: number, body: string) => LlmErrorKind | undefined;
}): Promise<unknown> {
  const secrets = [input.apiKey];
  const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

  if (input.signal?.aborted) {
    throw new LlmError({
      kind: 'cancelled',
      message: 'The request was cancelled.',
      provider: input.provider,
      secrets,
    });
  }

  let response: Response;
  try {
    response = await input.fetch(input.url, {
      method: 'POST',
      headers: input.headers,
      body: JSON.stringify(input.body),
      signal,
    });
  } catch (error) {
    throw mapFetchFailure(error, input.provider, input.signal, timeoutSignal, secrets);
  }

  if (response.status === 401) {
    throw new LlmError({
      kind: 'auth',
      message: 'Authentication failed. Check the API key.',
      provider: input.provider,
      status: 401,
      secrets,
    });
  }

  if (response.status === 429) {
    throw new LlmError({
      kind: 'rate_limit',
      message: 'The provider rate-limited this request.',
      provider: input.provider,
      status: 429,
      secrets,
    });
  }

  const raw = await response.text();
  if (!response.ok) {
    const classified = input.classifyHttpError?.(response.status, raw);
    if (classified === 'auth') {
      throw new LlmError({
        kind: 'auth',
        message: 'Authentication failed. Check the API key.',
        provider: input.provider,
        status: response.status,
        secrets,
      });
    }
    if (classified === 'rate_limit') {
      throw new LlmError({
        kind: 'rate_limit',
        message: 'The provider rate-limited this request.',
        provider: input.provider,
        status: response.status,
        secrets,
      });
    }
    if (classified === 'config') {
      throw new LlmError({
        kind: 'config',
        message: `The provider rejected the request (HTTP ${response.status}). Check the model name.`,
        provider: input.provider,
        status: response.status,
        secrets,
      });
    }
    throw new LlmError({
      kind: 'http',
      message: `The provider returned HTTP ${response.status}.`,
      provider: input.provider,
      status: response.status,
      secrets,
    });
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new LlmError({
      kind: 'parse',
      message: 'The provider returned a response that could not be parsed.',
      provider: input.provider,
      secrets,
    });
  }
}

function mapFetchFailure(
  error: unknown,
  provider: ProviderId,
  userSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  secrets: Array<string | undefined>,
): LlmError {
  if (userSignal?.aborted) {
    return new LlmError({
      kind: 'cancelled',
      message: 'The request was cancelled.',
      provider,
      secrets,
    });
  }

  if (timeoutSignal.aborted || isNamedError(error, 'TimeoutError')) {
    return new LlmError({
      kind: 'timeout',
      message: 'The request timed out.',
      provider,
      secrets,
    });
  }

  if (isNamedError(error, 'AbortError')) {
    return new LlmError({
      kind: 'cancelled',
      message: 'The request was cancelled.',
      provider,
      secrets,
    });
  }

  const detail = error instanceof Error ? error.message : 'Network request failed.';
  return new LlmError({
    kind: 'http',
    message: redactSecrets(detail, secrets) || 'Network request failed.',
    provider,
    secrets,
  });
}

function isNamedError(error: unknown, name: string): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && (error as { name: unknown }).name === name;
}
