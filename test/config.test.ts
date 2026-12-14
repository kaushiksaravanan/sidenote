import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  apiKeySecretId,
  CLAUDE_CODE_NO_API_KEY_MESSAGE,
  DEFAULT_CLAUDE_CODE_PATH,
  DEFAULT_PROVIDER,
  DEFAULT_TIMEOUT_SECONDS,
  parseTimeoutSeconds,
  parseLabelWidthPx,
  parseMaxNestingDepth,
  DEFAULT_LABEL_WIDTH_PX,
  deleteApiKey,
  getApiKey,
  getConfig,
  initializeConfig,
  KEY_BASED_PROVIDER_IDS,
  PROVIDER_IDS,
  providerNeedsApiKey,
  readApiKey,
  readSettings,
  setOrClearApiKey,
  writeApiKey,
  type ApiKeyCommandUi,
  type SecretStorageLike,
  type SettingsReader,
} from '../src/config';

const root = fileURLToPath(new URL('..', import.meta.url));

class MemorySecretStorage implements SecretStorageLike {
  readonly data = new Map<string, string>();
  readonly ops: Array<{ op: 'get' | 'store' | 'delete'; key: string; value?: string }> = [];

  get(key: string): Thenable<string | undefined> {
    this.ops.push({ op: 'get', key });
    return Promise.resolve(this.data.get(key));
  }

  store(key: string, value: string): Thenable<void> {
    this.ops.push({ op: 'store', key, value });
    this.data.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Thenable<void> {
    this.ops.push({ op: 'delete', key });
    this.data.delete(key);
    return Promise.resolve();
  }
}

class MemorySettings implements SettingsReader {
  constructor(private readonly values: Record<string, unknown> = {}) {}

  get<T = unknown>(key: string): T | undefined {
    return this.values[key] as T | undefined;
  }

  set(key: string, value: unknown): void {
    this.values[key] = value;
  }
}

function scriptedUi(plan: {
  action?: 'set' | 'clear';
  secret?: string;
  confirm?: boolean;
}): ApiKeyCommandUi {
  return {
    pickAction: async () => plan.action,
    promptSecret: async () => plan.secret,
    confirmClear: async () => plan.confirm ?? false,
  };
}

describe('contributed settings', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    contributes: {
      configuration: {
        title: string;
        properties: Record<
          string,
          { type: string; enum?: string[]; enumDescriptions?: string[]; default?: unknown; description?: string }
        >;
      };
      commands: { command: string; title: string; category: string }[];
    };
  };

  it('shows provider, model, compatible base URL, Claude Code path, and timeout under a Sidenote section', () => {
    expect(pkg.contributes.configuration.title).toBe('Sidenote');
    expect(pkg.contributes.configuration.properties['sidenote.provider']?.enum).toEqual([
      'claude-code',
      'codex',
      'openai',
      'anthropic',
      'gemini',
      'grok',
      'openai-compatible',
    ]);
    expect(pkg.contributes.configuration.properties['sidenote.provider']?.enum).toEqual([...PROVIDER_IDS]);
    expect(pkg.contributes.configuration.properties['sidenote.provider']?.enumDescriptions).toHaveLength(
      PROVIDER_IDS.length,
    );
    expect(pkg.contributes.configuration.properties['sidenote.provider']?.default).toBe('claude-code');
    expect(pkg.contributes.configuration.properties['sidenote.provider']?.enumDescriptions?.[0]).toMatch(
      /Claude subscription/i,
    );
    expect(pkg.contributes.configuration.properties['sidenote.model']?.type).toBe('string');
    expect(pkg.contributes.configuration.properties['sidenote.baseUrl']?.type).toBe('string');
    expect(pkg.contributes.configuration.properties['sidenote.claudeCodePath']?.default).toBe('claude');
    expect(pkg.contributes.configuration.properties['sidenote.timeoutSeconds']?.type).toBe('number');
    expect(pkg.contributes.configuration.properties['sidenote.timeoutSeconds']?.default).toBe(180);
  });

  it('does not contribute an API key setting', () => {
    expect(pkg.contributes.configuration.properties['sidenote.apiKey']).toBeUndefined();
    expect(JSON.stringify(pkg.contributes.configuration)).not.toMatch(/apiKey|secret|token/i);
  });

  it('keeps Set API key discoverable in the command palette', () => {
    expect(pkg.contributes.commands).toContainEqual({
      command: 'sidenote.setApiKey',
      title: 'Set API key',
      category: 'Sidenote',
    });
  });
});

describe('readSettings', () => {
  it('returns provider, model, and base URL without an API key field', () => {
    const settings = readSettings(
      new MemorySettings({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        baseUrl: 'https://example.invalid/v1',
      }),
    );

    expect(settings).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://example.invalid/v1',
      claudeCodePath: DEFAULT_CLAUDE_CODE_PATH,
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      maxNestingDepth: 0,
    });
    expect(settings).not.toHaveProperty('apiKey');
  });

  it('defaults an unknown provider and trims strings', () => {
    const settings = readSettings(
      new MemorySettings({
        provider: 'not-a-provider',
        model: '  gpt-4.1  ',
        baseUrl: '  http://localhost:11434/v1  ',
        claudeCodePath: '  /opt/homebrew/bin/claude  ',
      }),
    );

    expect(settings.provider).toBe('claude-code');
    expect(settings.provider).toBe(DEFAULT_PROVIDER);
    expect(settings.model).toBe('gpt-4.1');
    expect(settings.baseUrl).toBe('http://localhost:11434/v1');
    expect(settings.claudeCodePath).toBe('/opt/homebrew/bin/claude');
  });

  it('defaults an empty Claude Code path to claude', () => {
    const settings = readSettings(new MemorySettings({ claudeCodePath: '  ' }));
    expect(settings.claudeCodePath).toBe('claude');
  });

  it('clamps timeoutSeconds to 1–600 and defaults missing values to 180', () => {
    expect(parseTimeoutSeconds(undefined)).toBe(180);
    expect(parseTimeoutSeconds('  90  ')).toBe(90);
    expect(parseTimeoutSeconds(0)).toBe(180);
    expect(parseTimeoutSeconds(-5)).toBe(180);
    expect(parseTimeoutSeconds(12.4)).toBe(12);
    expect(parseTimeoutSeconds(9999)).toBe(600);
    expect(readSettings(new MemorySettings({ timeoutSeconds: 45 })).timeoutSeconds).toBe(45);
  });
});

describe('Claude Code needs no API key', () => {
  it('treats only key-based providers as needing a stored key', () => {
    expect(providerNeedsApiKey('claude-code')).toBe(false);
    expect(providerNeedsApiKey('codex')).toBe(false);
    expect(KEY_BASED_PROVIDER_IDS.every(providerNeedsApiKey)).toBe(true);
    expect(CLAUDE_CODE_NO_API_KEY_MESSAGE).toMatch(/no api key is needed/i);
  });
});

describe('SecretStorage wrapper', () => {
  it('stores, reads, replaces, and deletes a key on a fake SecretStorage', async () => {
    const secrets = new MemorySecretStorage();

    expect(await readApiKey(secrets, 'openai')).toBeUndefined();

    await writeApiKey(secrets, 'openai', ' sk-original ');
    expect(await readApiKey(secrets, 'openai')).toBe('sk-original');

    await writeApiKey(secrets, 'openai', 'sk-replaced');
    expect(await readApiKey(secrets, 'openai')).toBe('sk-replaced');

    await deleteApiKey(secrets, 'openai');
    expect(await readApiKey(secrets, 'openai')).toBeUndefined();
  });

  it('scopes secrets by provider so switching provider does not write the previous key into settings', async () => {
    const secrets = new MemorySecretStorage();
    const settings = new MemorySettings({ provider: 'openai' });

    await writeApiKey(secrets, 'openai', 'sk-openai');
    settings.set('provider', 'anthropic');

    const config = readSettings(settings);
    expect(config.provider).toBe('anthropic');
    expect(await readApiKey(secrets, 'openai')).toBe('sk-openai');
    expect(await readApiKey(secrets, 'anthropic')).toBeUndefined();

    await writeApiKey(secrets, 'anthropic', 'sk-anthropic');
    expect(await readApiKey(secrets, 'openai')).toBe('sk-openai');
    expect(await readApiKey(secrets, 'anthropic')).toBe('sk-anthropic');

    expect(secrets.data.has('sidenote.apiKey.openai')).toBe(true);
    expect(settings.get('apiKey')).toBeUndefined();
    expect(settings.get('provider')).toBe('anthropic');
  });

  it('uses provider-scoped secret ids and never writes workspace/global state keys', async () => {
    const secrets = new MemorySecretStorage();

    for (const provider of PROVIDER_IDS) {
      expect(apiKeySecretId(provider)).toBe(`sidenote.apiKey.${provider}`);
      await writeApiKey(secrets, provider, `key-for-${provider}`);
    }

    expect([...secrets.data.keys()]).toEqual([
      'sidenote.apiKey.claude-code',
      'sidenote.apiKey.codex',
      'sidenote.apiKey.openai',
      'sidenote.apiKey.anthropic',
      'sidenote.apiKey.gemini',
      'sidenote.apiKey.grok',
      'sidenote.apiKey.openai-compatible',
    ]);
    expect(secrets.ops.filter((op) => op.op === 'store').every((op) => op.key.startsWith('sidenote.apiKey.'))).toBe(
      true,
    );
  });

  it('refuses to store an empty API key', async () => {
    const secrets = new MemorySecretStorage();
    await expect(writeApiKey(secrets, 'openai', '   ')).rejects.toThrow(/empty/);
    expect(secrets.data.size).toBe(0);
  });
});

describe('set or clear API key flow', () => {
  it('stores a password-box value only in SecretStorage', async () => {
    const secrets = new MemorySecretStorage();
    const result = await setOrClearApiKey(
      secrets,
      'openai-compatible',
      scriptedUi({ secret: ' olp-key ' }),
    );

    expect(result).toBe('stored');
    expect(await readApiKey(secrets, 'openai-compatible')).toBe('olp-key');
    expect([...secrets.data.keys()]).toEqual(['sidenote.apiKey.openai-compatible']);
  });

  it('replaces an existing key', async () => {
    const secrets = new MemorySecretStorage();
    await writeApiKey(secrets, 'anthropic', 'old-key');

    const result = await setOrClearApiKey(
      secrets,
      'anthropic',
      scriptedUi({ action: 'set', secret: 'new-key' }),
    );

    expect(result).toBe('stored');
    expect(await readApiKey(secrets, 'anthropic')).toBe('new-key');
  });

  it('deletes a stored key after confirm', async () => {
    const secrets = new MemorySecretStorage();
    await writeApiKey(secrets, 'openai', 'sk-to-clear');

    const result = await setOrClearApiKey(
      secrets,
      'openai',
      scriptedUi({ action: 'clear', confirm: true }),
    );

    expect(result).toBe('cleared');
    expect(await readApiKey(secrets, 'openai')).toBeUndefined();
  });

  it('leaves the key in place when clear is cancelled', async () => {
    const secrets = new MemorySecretStorage();
    await writeApiKey(secrets, 'openai', 'sk-keep');

    expect(await setOrClearApiKey(secrets, 'openai', scriptedUi({ action: 'clear', confirm: false }))).toBe(
      'cancelled',
    );
    expect(await readApiKey(secrets, 'openai')).toBe('sk-keep');
  });

  it('treats an empty password box as cancel, not a write', async () => {
    const secrets = new MemorySecretStorage();
    expect(await setOrClearApiKey(secrets, 'openai', scriptedUi({ action: 'set', secret: '  ' }))).toBe(
      'cancelled',
    );
    expect(secrets.data.size).toBe(0);
  });

  it('cancels without writing when the password box is dismissed', async () => {
    const secrets = new MemorySecretStorage();
    expect(await setOrClearApiKey(secrets, 'openai', scriptedUi({}))).toBe('cancelled');
    expect(secrets.data.size).toBe(0);
    expect(secrets.ops.some((op) => op.op === 'store' || op.op === 'delete')).toBe(false);
  });
});

describe('initializeConfig', () => {
  it('lets getConfig and getApiKey read the bound settings and secrets', async () => {
    const secrets = new MemorySecretStorage();
    const settings = new MemorySettings({
      provider: 'openai-compatible',
      model: 'llama3.2',
      baseUrl: 'http://localhost:11434/v1',
    });
    await writeApiKey(secrets, 'openai-compatible', 'local-key');

    initializeConfig({
      getSection: () => settings,
      secrets,
    });

    expect(getConfig()).toEqual({
      provider: 'openai-compatible',
      model: 'llama3.2',
      baseUrl: 'http://localhost:11434/v1',
      claudeCodePath: 'claude',
      timeoutSeconds: 180,
      maxNestingDepth: 0,
    });
    expect(await getApiKey()).toBe('local-key');
    expect(await getApiKey('openai')).toBeUndefined();
  });
});

describe('source review: keys stay out of settings and memento', () => {
  it('does not write keys through workspaceState, globalState, or settings update', () => {
    for (const file of ['src/config.ts', 'src/commands.ts']) {
      const text = readFileSync(join(root, file), 'utf8');
      expect(text, file).not.toMatch(/workspaceState/);
      expect(text, file).not.toMatch(/globalState/);
      expect(text, file).not.toMatch(/getConfiguration\([^)]*\)\.update/);
      expect(text, file).not.toMatch(/console\.(log|info|debug|warn|error)/);
    }

    const extension = readFileSync(join(root, 'src/extension.ts'), 'utf8');
    expect(extension).not.toMatch(/workspaceState\.update/);
    expect(extension).not.toMatch(/globalState\.update/);
    expect(extension).not.toMatch(/getConfiguration\([^)]*\)\.update/);
    expect(extension).not.toMatch(/console\.(log|info|debug|warn|error)/);
  });
});

describe('parseLabelWidthPx', () => {
  it('defaults to 320px and clamps to 120–800px', () => {
    expect(DEFAULT_LABEL_WIDTH_PX).toBe(320);
    expect(parseLabelWidthPx(undefined)).toBe(320);
    expect(parseLabelWidthPx('wide')).toBe(320);
    expect(parseLabelWidthPx(450.4)).toBe(450);
    expect(parseLabelWidthPx(10)).toBe(120);
    expect(parseLabelWidthPx(5000)).toBe(800);
  });

  it('matches the default and limits in package.json', () => {
    const manifest = JSON.parse(readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), 'package.json'), 'utf8'));
    const setting = manifest.contributes.configuration.properties['sidenote.labelWidth'];
    expect(setting).toMatchObject({ type: 'number', default: 320, minimum: 120, maximum: 800 });
  });
});

describe('parseMaxNestingDepth', () => {
  it('defaults to 0 (no limit) and clamps to 0–10', () => {
    expect(parseMaxNestingDepth(undefined)).toBe(0);
    expect(parseMaxNestingDepth('deep')).toBe(0);
    expect(parseMaxNestingDepth(2)).toBe(2);
    expect(parseMaxNestingDepth('3')).toBe(3);
    expect(parseMaxNestingDepth(1.6)).toBe(2);
    expect(parseMaxNestingDepth(-4)).toBe(0);
    expect(parseMaxNestingDepth(99)).toBe(10);
  });

  it('is read by readSettings', () => {
    expect(readSettings(new MemorySettings({ maxNestingDepth: 2 })).maxNestingDepth).toBe(2);
  });

  it('matches the default and limits in package.json', () => {
    const manifest = JSON.parse(readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), 'package.json'), 'utf8'));
    const setting = manifest.contributes.configuration.properties['sidenote.maxNestingDepth'];
    expect(setting).toMatchObject({ type: 'number', default: 0, minimum: 0, maximum: 10 });
  });
});
