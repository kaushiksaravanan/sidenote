import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

type SettingsPageState = {
  settings: { provider: string; model: string };
  providers: Array<{ id: string; label: string; hasKey: boolean }>;
  warnings: string[];
};

type SidenoteExtensionApi = {
  writeApiKey: (provider: string, apiKey: string) => Promise<void>;
  deleteApiKey: (provider: string) => Promise<void>;
  settingsPage: () => SettingsPageState | undefined;
};

const GEMINI_MARKER = 'gemini-key-never-sent-to-the-settings-page';

suite('Sidenote settings page', () => {
  let api: SidenoteExtensionApi;

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension('kuzeykose.sidenote');
    assert.ok(extension, 'kuzeykose.sidenote should be present');
    api = (await extension.activate()) as SidenoteExtensionApi;
  });

  teardown(async () => {
    await api.deleteApiKey('gemini');
    const config = vscode.workspace.getConfiguration('sidenote');
    await config.update('provider', undefined, vscode.ConfigurationTarget.Global);
    await config.update('model', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('Open settings shows every provider and tracks saved keys without exposing them', async () => {
    await api.writeApiKey('gemini', GEMINI_MARKER);
    const config = vscode.workspace.getConfiguration('sidenote');
    await config.update('provider', 'gemini', vscode.ConfigurationTarget.Global);
    await config.update('model', 'gemini-3.8-flash', vscode.ConfigurationTarget.Global);

    await vscode.commands.executeCommand('sidenote.openSettings');
    const state = await waitFor(() => {
      const snapshot = api.settingsPage();
      return snapshot?.settings.provider === 'gemini' &&
        snapshot.providers.find((provider) => provider.id === 'gemini')?.hasKey
        ? snapshot
        : undefined;
    });

    assert.deepEqual(
      state.providers.map((provider) => provider.id),
      ['claude-code', 'codex', 'openai', 'anthropic', 'gemini', 'grok', 'openai-compatible'],
    );
    assert.equal(state.settings.model, 'gemini-3.8-flash');
    assert.deepEqual(state.warnings, []);
    assert.ok(!JSON.stringify(state).includes(GEMINI_MARKER), 'settings page state contained the key');
  });
});

async function waitFor<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the settings page');
}
