import { describe, expect, it } from 'vitest';
import { PROVIDER_IDS, type ProviderId, type SidenoteSettings } from '../src/config';
import { createNonce, renderSettingsHtml } from '../src/settings/html';
import {
  buildSettingsPageState,
  parseSettingsPageMessage,
  settingsTargetFor,
  settingsUpdates,
} from '../src/settings/model';

const defaults: SidenoteSettings = {
  provider: 'claude-code',
  model: '',
  baseUrl: '',
  claudeCodePath: 'claude',
  timeoutSeconds: 180,
  maxNestingDepth: 0,
};

function state(settings: Partial<SidenoteSettings> = {}, keys: ProviderId[] = []) {
  return buildSettingsPageState({ settings: { ...defaults, ...settings }, storedKeys: new Set(keys) });
}

describe('settings page state', () => {
  it('lists every provider, including Gemini, Grok and ChatGPT, with key status but no key values', () => {
    const page = state({ provider: 'gemini', model: 'gemini-3.8-flash' }, ['gemini']);

    expect(page.providers.map((provider) => provider.id)).toEqual([...PROVIDER_IDS]);
    const labels = Object.fromEntries(page.providers.map((provider) => [provider.id, provider.label]));
    expect(labels.openai).toBe('ChatGPT (OpenAI)');
    expect(labels.gemini).toBe('Gemini');
    expect(labels.grok).toBe('Grok (xAI)');

    const gemini = page.providers.find((provider) => provider.id === 'gemini');
    expect(gemini).toMatchObject({ hasKey: true, needsKey: true, acceptsKey: true });
    expect(gemini?.suggestedModels.length).toBeGreaterThan(0);
    expect(page.providers.find((provider) => provider.id === 'grok')?.hasKey).toBe(false);
    expect(JSON.stringify(page)).not.toMatch(/apiKey/);
  });

  it('marks Claude Code as keyless and OpenAI-compatible as key-optional', () => {
    const page = state();
    expect(page.providers.find((provider) => provider.id === 'claude-code')).toMatchObject({
      needsKey: false,
      acceptsKey: false,
    });
    expect(page.providers.find((provider) => provider.id === 'openai-compatible')).toMatchObject({
      needsKey: false,
      acceptsKey: true,
    });
  });

  it('offers Codex models and allows the CLI default without an API key', () => {
    const page = state({ provider: 'codex', model: '' });
    expect(page.providers.find((provider) => provider.id === 'codex')).toMatchObject({
      needsKey: false,
      acceptsKey: false,
      suggestedModels: expect.arrayContaining(['gpt-6-luna', 'gpt-6.2-sol']),
    });
    expect(page.warnings).toEqual([]);
  });

  it('warns about a missing key, model or base URL for the saved provider, and is quiet when ready', () => {
    expect(state().warnings).toEqual([]);
    expect(state({ provider: 'grok', model: 'grok-4.7' }, ['grok']).warnings).toEqual([]);
    expect(state({ provider: 'grok' }).warnings).toEqual([
      'Add your Grok (xAI) API key below before explaining.',
      'Choose a model for Grok (xAI).',
    ]);
    expect(state({ provider: 'openai-compatible', model: 'llama3.2' }).warnings).toEqual([
      'Set the base URL for your OpenAI-compatible endpoint.',
    ]);
  });
});

describe('settings page messages', () => {
  it('accepts well-formed messages and clamps the timeout', () => {
    expect(parseSettingsPageMessage({ type: 'ready' })).toEqual({ type: 'ready' });
    expect(
      parseSettingsPageMessage({
        type: 'save',
        provider: 'gemini',
        model: '  gemini-3.8-flash ',
        baseUrl: '',
        claudeCodePath: 'claude',
        timeoutSeconds: '9999',
      }),
    ).toEqual({
      type: 'save',
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      baseUrl: '',
      claudeCodePath: 'claude',
      timeoutSeconds: 600,
      maxNestingDepth: 0,
    });
    expect(parseSettingsPageMessage({ type: 'storeKey', provider: 'grok', key: '  xai-key ' })).toEqual({
      type: 'storeKey',
      provider: 'grok',
      key: 'xai-key',
    });
    expect(parseSettingsPageMessage({ type: 'clearKey', provider: 'openai' })).toEqual({
      type: 'clearKey',
      provider: 'openai',
    });
  });

  it('drops malformed messages instead of applying part of them', () => {
    expect(parseSettingsPageMessage(undefined)).toBeUndefined();
    expect(parseSettingsPageMessage('save')).toBeUndefined();
    expect(parseSettingsPageMessage({ type: 'unknown' })).toBeUndefined();
    expect(parseSettingsPageMessage({ type: 'save', provider: 'nope', timeoutSeconds: 5 })).toBeUndefined();
    expect(parseSettingsPageMessage({ type: 'save', provider: 'grok', timeoutSeconds: 'abc' })).toBeUndefined();
    expect(parseSettingsPageMessage({ type: 'storeKey', provider: 'grok', key: '   ' })).toBeUndefined();
    expect(parseSettingsPageMessage({ type: 'storeKey', provider: 'claude-code', key: 'x' })).toBeUndefined();
    expect(parseSettingsPageMessage({ type: 'clearKey', provider: 'claude-code' })).toBeUndefined();
  });
});

describe('saving settings', () => {
  it('writes only the values that changed', () => {
    expect(
      settingsUpdates(defaults, {
        type: 'save',
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        baseUrl: '',
        claudeCodePath: 'claude',
        timeoutSeconds: 180,
        maxNestingDepth: 2,
      }),
    ).toEqual([
      { key: 'provider', value: 'gemini' },
      { key: 'model', value: 'gemini-3.8-flash' },
      { key: 'maxNestingDepth', value: 2 },
    ]);
    expect(settingsUpdates(defaults, { type: 'save', ...defaults })).toEqual([]);
  });

  it('writes to the workspace only when the workspace already overrides the value', () => {
    expect(settingsTargetFor(undefined)).toBe('global');
    expect(settingsTargetFor({})).toBe('global');
    expect(settingsTargetFor({ workspaceValue: 'openai' })).toBe('workspace');
  });
});

describe('settings page HTML', () => {
  it('locks scripts and styles to the nonce and loads nothing remote', () => {
    const nonce = createNonce();
    const html = renderSettingsHtml({ cspSource: 'vscode-webview://test', nonce });

    expect(html).toContain(
      `default-src 'none'; style-src vscode-webview://test 'nonce-${nonce}'; script-src 'nonce-${nonce}';`,
    );
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).not.toMatch(/\s(src|href)=/);
    expect(html).toContain('type="password"');
    expect(html).toContain("postMessage({ type: 'ready' })");
  });

  it('makes a fresh, unguessable nonce each time', () => {
    const first = createNonce();
    expect(first).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(createNonce()).not.toBe(first);
  });
});
