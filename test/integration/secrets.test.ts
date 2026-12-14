import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';

type SidenoteExtensionApi = {
  getConfig: () => { provider: string; model: string; baseUrl: string; timeoutSeconds: number };
  getApiKey: (provider?: string) => Promise<string | undefined>;
  writeApiKey: (provider: string, apiKey: string) => Promise<void>;
  deleteApiKey: (provider: string) => Promise<void>;
  mementoSnapshot: () => {
    workspaceState: Record<string, unknown>;
    globalState: Record<string, unknown>;
  };
};

const OPENAI_MARKER = 'sk-sidenote-openai-never-in-settings';
const ANTHROPIC_MARKER = 'sk-sidenote-anthropic-never-in-settings';

suite('Sidenote settings and SecretStorage', () => {
  let api: SidenoteExtensionApi;

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension('kuzeykose.sidenote');
    assert.ok(extension, 'kuzeykose.sidenote should be present');
    api = (await extension.activate()) as SidenoteExtensionApi;
    assert.ok(extension.isActive);
  });

  teardown(async () => {
    await api.deleteApiKey('openai');
    await api.deleteApiKey('anthropic');
    await api.deleteApiKey('openai-compatible');
    await vscode.workspace.getConfiguration('sidenote').update('provider', undefined, vscode.ConfigurationTarget.Global);
    await vscode.workspace.getConfiguration('sidenote').update('model', undefined, vscode.ConfigurationTarget.Global);
  });

  test('contributes provider, model, and baseUrl under Sidenote', () => {
    const pkg = vscode.extensions.getExtension('kuzeykose.sidenote')?.packageJSON as {
      contributes: {
        configuration: {
          title: string;
          properties: Record<string, { enum?: string[] }>;
        };
      };
    };
    assert.equal(pkg.contributes.configuration.title, 'Sidenote');
    assert.deepEqual(pkg.contributes.configuration.properties['sidenote.provider']?.enum, [
      'claude-code',
      'codex',
      'openai',
      'anthropic',
      'gemini',
      'grok',
      'openai-compatible',
    ]);
    assert.ok(pkg.contributes.configuration.properties['sidenote.model']);
    assert.ok(pkg.contributes.configuration.properties['sidenote.baseUrl']);
    assert.ok(pkg.contributes.configuration.properties['sidenote.claudeCodePath']);
    assert.ok(pkg.contributes.configuration.properties['sidenote.timeoutSeconds']);
    assert.equal(pkg.contributes.configuration.properties['sidenote.apiKey'], undefined);

    const config = vscode.workspace.getConfiguration('sidenote');
    assert.equal(config.get('provider'), 'claude-code');
    assert.equal(config.get('model'), '');
    assert.equal(config.get('baseUrl'), '');
    assert.equal(config.get('claudeCodePath'), 'claude');
    assert.equal(config.get('timeoutSeconds'), 180);
    assert.equal(config.get('apiKey'), undefined);
  });

  test('stores keys only in SecretStorage, not settings.json or memento', async () => {
    await vscode.workspace
      .getConfiguration('sidenote')
      .update('model', 'integration-model', vscode.ConfigurationTarget.Global);

    await api.writeApiKey('openai', OPENAI_MARKER);

    assert.equal(await api.getApiKey('openai'), OPENAI_MARKER);
    assert.equal(await vscode.workspace.getConfiguration('sidenote').get('apiKey'), undefined);
    assert.equal(vscode.workspace.getConfiguration('sidenote').inspect('apiKey')?.globalValue, undefined);
    assert.equal(vscode.workspace.getConfiguration('sidenote').inspect('apiKey')?.workspaceValue, undefined);

    const memento = api.mementoSnapshot();
    assertKeyAbsent('workspaceState', memento.workspaceState);
    assertKeyAbsent('globalState', memento.globalState);
    assertSettingsFilesDoNotContain(OPENAI_MARKER);
    assertSettingsFilesContainNonSecret('integration-model');

    await vscode.workspace.getConfiguration('sidenote').update('model', undefined, vscode.ConfigurationTarget.Global);
  });

  test('replace, clear, and per-provider keys', async () => {
    await api.writeApiKey('openai', OPENAI_MARKER);
    await api.writeApiKey('openai', `${OPENAI_MARKER}-replaced`);
    assert.equal(await api.getApiKey('openai'), `${OPENAI_MARKER}-replaced`);

    await vscode.workspace
      .getConfiguration('sidenote')
      .update('provider', 'anthropic', vscode.ConfigurationTarget.Global);

    await api.writeApiKey('anthropic', ANTHROPIC_MARKER);
    assert.equal(await api.getApiKey('openai'), `${OPENAI_MARKER}-replaced`);
    assert.equal(await api.getApiKey('anthropic'), ANTHROPIC_MARKER);
    assert.equal(await api.getApiKey(), ANTHROPIC_MARKER);

    assertSettingsFilesDoNotContain(OPENAI_MARKER);
    assertSettingsFilesDoNotContain(ANTHROPIC_MARKER);

    await api.deleteApiKey('openai');
    assert.equal(await api.getApiKey('openai'), undefined);
    assert.equal(await api.getApiKey('anthropic'), ANTHROPIC_MARKER);

    await vscode.workspace
      .getConfiguration('sidenote')
      .update('provider', 'openai', vscode.ConfigurationTarget.Global);
  });
});

function assertKeyAbsent(label: string, snapshot: Record<string, unknown>): void {
  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes(OPENAI_MARKER), `${label} contained the OpenAI test key`);
  assert.ok(!serialized.includes(ANTHROPIC_MARKER), `${label} contained the Anthropic test key`);
  assert.equal(snapshot.apiKey, undefined, `${label} had an apiKey entry`);
}

function assertSettingsFilesDoNotContain(marker: string): void {
  const files = settingsJsonFiles();
  assert.ok(files.length > 0, 'expected to find at least one settings.json under the test user-data-dir');
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(marker), `${file} contained a secret`);
    assert.ok(!/apiKey/i.test(text), `${file} mentioned apiKey`);
  }
}

function assertSettingsFilesContainNonSecret(value: string): void {
  const files = settingsJsonFiles();
  assert.ok(
    files.some((file) => readFileSync(file, 'utf8').includes(value)),
    `expected a settings.json to contain ${value}`,
  );
}

function settingsJsonFiles(): string[] {
  const files: string[] = [];
  const extensionPath = vscode.extensions.getExtension('kuzeykose.sidenote')?.extensionUri.fsPath;
  if (extensionPath) {
    const userSettings = join(extensionPath, '.vscode-test', 'user-data', 'User', 'settings.json');
    if (existsSync(userSettings)) {
      files.push(userSettings);
    }
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const workspaceSettings = join(folder.uri.fsPath, '.vscode', 'settings.json');
    if (existsSync(workspaceSettings)) {
      files.push(workspaceSettings);
    }
  }
  return files;
}

