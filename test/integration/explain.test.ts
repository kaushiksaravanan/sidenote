import * as assert from 'node:assert/strict';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { type Block, findBlocks, flattenBlocks } from '../../src/blocks/findBlocks';

type RenderDecorationsResult = {
  stage: 'full' | 'truncate' | 'bracket-only';
  nestedLanes: boolean;
  decorationCount: number;
  activeBlockId: string | undefined;
  explainedCount: number;
};

type ExplainCommandResult = {
  requested: string[];
  cached: unknown[];
  accepted: unknown[];
  paths: string[];
  decorationCount: number;
  explainedCount: number;
  stage: RenderDecorationsResult['stage'];
};

type LlmProvider = {
  id: string;
  send(request: { prompt: string }): Promise<{ text: string }>;
};

type SidenoteExtensionApi = {
  lastMarginRender: () => RenderDecorationsResult | undefined;
  lastExplain: () => ExplainCommandResult | undefined;
  setTestProvider: (provider: LlmProvider | undefined) => void;
  statusBar: () => { visible: boolean; text: string; tooltip: string; command: string } | undefined;
};

type FakeProvider = LlmProvider & { calls: number };

function fixture(...parts: string[]): vscode.Uri {
  return vscode.Uri.file(join(__dirname, '..', '..', '..', 'fixtures', ...parts));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeProvider(): FakeProvider {
  return {
    id: 'claude-code',
    calls: 0,
    async send(request) {
      this.calls += 1;
      const marker = 'Blocks to explain:';
      const index = request.prompt.indexOf(marker);
      assert.ok(index >= 0, 'expected a batched explain prompt');
      const payload = JSON.parse(request.prompt.slice(index + marker.length).trim()) as {
        blocks: Array<{ id: string; path: string }>;
      };
      return {
        text: JSON.stringify({
          blocks: payload.blocks.map((block) => ({
            id: block.id,
            label: `Label for ${block.path}`,
            detail: `Detail for ${block.path}`,
          })),
        }),
      };
    },
  };
}

async function openFixture(...parts: string[]): Promise<vscode.TextEditor> {
  const document = await vscode.workspace.openTextDocument(fixture(...parts));
  return vscode.window.showTextDocument(document);
}

async function blocksFor(editor: vscode.TextEditor): Promise<Block[]> {
  return findBlocks(editor.document, {
    executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
  });
}

suite('Explain commands (real host)', () => {
  let api: SidenoteExtensionApi;
  let provider: FakeProvider;

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension('kuzeykose.sidenote');
    assert.ok(extension, 'kuzeykose.sidenote should be present');
    api = (await extension.activate()) as SidenoteExtensionApi;
    assert.ok(extension.isActive);
    assert.equal(typeof api.setTestProvider, 'function');
  });

  setup(async () => {
    provider = fakeProvider();
    api.setTestProvider(provider);
    await vscode.commands.executeCommand('sidenote.clearCache');
  });

  teardown(() => {
    api.setTestProvider(undefined);
  });

  test('registers Explain commands, context menus, and a status bar item', async () => {
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('sidenote.explainFile'));
    assert.ok(commands.includes('sidenote.explainSelection'));
    assert.equal(commands.includes('sidenote.spikeRender'), false);
    assert.equal(commands.includes('sidenote.previewMargin'), false);

    const pkg = vscode.extensions.getExtension('kuzeykose.sidenote')?.packageJSON as {
      activationEvents: string[];
      contributes: {
        commands: Array<{ command: string; title: string; icon?: string | { light: string; dark: string } }>;
        menus: {
          'editor/title': Array<{ command: string; when?: string }>;
          'editor/context': Array<{ command: string; when?: string }>;
        };
      };
    };
    const explain = pkg.contributes.commands.find((command) => command.command === 'sidenote.explainFile');
    assert.equal(explain?.title, 'Add sidenotes to this file');
    // Same mark as the Sidenote sidebar icon, with light/dark files because
    // title-bar SVGs are drawn as images and ignore currentColor.
    assert.deepEqual(explain?.icon, {
      light: 'media/sidenote-light.svg',
      dark: 'media/sidenote-dark.svg',
    });
    assert.ok(pkg.activationEvents.includes('onStartupFinished'));
    assert.ok(
      pkg.contributes.menus['editor/title'].some((item) => item.command === 'sidenote.explainFile'),
    );
    assert.ok(
      pkg.contributes.menus['editor/title'].every((item) => !item.when?.includes('editorIsOpen')),
    );
    assert.ok(
      pkg.contributes.menus['editor/context'].some(
        (item) => item.command === 'sidenote.explainFile' && item.when === 'editorTextFocus',
      ),
    );
    assert.ok(
      pkg.contributes.menus['editor/context'].some(
        (item) => item.command === 'sidenote.explainSelection' && item.when === 'editorHasSelection',
      ),
    );

    const editor = await openFixture('terraform', 'main.tf');
    assert.ok(editor);
    const status = api.statusBar();
    assert.ok(status);
    assert.equal(status.visible, true);
    assert.match(status.text, /Sidenote/);
    assert.equal(status.command, 'sidenote.explainFile');
  });

  test('opening, typing, and moving the caret do not call the provider', async () => {
    const editor = await openFixture('terraform', 'main.tf');
    await sleep(200);
    assert.equal(provider.calls, 0);

    const inserted = await editor.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), '# typed\n');
    });
    assert.equal(inserted, true);
    editor.selection = new vscode.Selection(2, 0, 2, 0);
    await sleep(200);
    assert.equal(provider.calls, 0);

    await editor.edit((edit) => {
      edit.delete(new vscode.Range(0, 0, 1, 0));
    });
  });

  test('Explain this file calls the provider once, renders, then hits cache', async () => {
    const editor = await openFixture('terraform', 'main.tf');
    const blocks = await blocksFor(editor);
    assert.equal(flattenBlocks(blocks).length, 3);

    const first = (await vscode.commands.executeCommand('sidenote.explainFile')) as
      | ExplainCommandResult
      | undefined;
    assert.ok(first, 'Explain this file should return a result');
    assert.equal(provider.calls, 1);
    assert.equal(first.requested.length, 3);
    assert.equal(first.explainedCount, 3);
    assert.ok(first.decorationCount > 0);

    const rendered = api.lastMarginRender();
    assert.ok(rendered);
    assert.equal(rendered.explainedCount, 3);
    assert.ok(rendered.decorationCount > 0);

    const second = (await vscode.commands.executeCommand('sidenote.explainFile')) as
      | ExplainCommandResult
      | undefined;
    assert.ok(second);
    assert.equal(provider.calls, 1);
    assert.equal(second.requested.length, 0);
    assert.equal(second.cached.length, 3);
    assert.equal(second.explainedCount, 3);
    assert.ok((api.lastMarginRender()?.decorationCount ?? 0) > 0);
  });

  test('compares and explains with lossless and aliased prompts', async () => {
    const editor = await openFixture('typescript', 'nested.ts');
    for (let attempt = 0; attempt < 40 && !(await blocksFor(editor)).length; attempt++) {
      await sleep(250);
    }
    const config = vscode.workspace.getConfiguration('sidenote');
    const before = config.inspect('promptMode')?.globalValue;
    let sends = 0;
    try {
      for (const mode of ['lossless', 'compact'] as const) {
        await vscode.window.showTextDocument(editor.document);
        await config.update('promptMode', mode, vscode.ConfigurationTarget.Global);
        const priorPreviews = new Set(vscode.workspace.textDocuments);
        const beforeComparison = sends;
        const counts = await vscode.commands.executeCommand<{
          sourceTokens: number; comparisonTokens: number; mode: string;
        }>('sidenote.comparePrompts');
        assert.ok(counts && counts.sourceTokens > counts.comparisonTokens && counts.comparisonTokens > 0);
        assert.equal(counts.mode.toLowerCase(), mode);
        assert.equal(provider.calls, 0);
        assert.equal(sends, beforeComparison);
        const previews = vscode.workspace.textDocuments.filter(doc =>
          doc.uri.scheme === 'sidenote-prompt' && !priorPreviews.has(doc));
        assert.equal(previews.length, 2);
        const sourcePreview = previews.find(doc => doc.uri.path.endsWith('/Source'))!.getText();
        const modePreview = previews.find(doc => doc.uri.path.endsWith('/' + counts.mode))!.getText();
        const total = flattenBlocks(await blocksFor(editor)).length;
        assert.ok(sourcePreview.includes(`Exact block text: ${total}/${total} blocks recoverable`));
        if (mode === 'lossless') {
          assert.ok(modePreview.includes(`Exact block text: ${total}/${total} blocks recovered`));
        } else {
          assert.match(modePreview, /Exact block text: Lossy representation/);
          assert.match(modePreview, /Identifier spellings: [1-9]\d* occurrences replaced/);
          assert.match(modePreview, /Literal text and values: [1-9]\d* occurrences masked/);
        }
        for (const preview of previews) {
          console.log(preview.getText().split('\n').slice(0, 13).join(' | '));
        }

        await vscode.window.showTextDocument(editor.document);
        api.setTestProvider({ id: 'claude-code', async send({ prompt }) {
          sends++;
          const payload = JSON.parse(prompt.split('\n').at(-1)!) as {
            ranges?: [string, number, number][];
            blocks?: { id: string }[];
          };
          if (mode === 'lossless') {
            assert.match(prompt, /customerId|processOrder|applyDiscount/);
            assert.ok(payload.blocks);
          } else {
            assert.doesNotMatch(prompt, /customerId|processOrder|applyDiscount/);
            assert.ok(payload.ranges);
          }
          const ids = payload.blocks?.map(block => block.id) ?? payload.ranges!.map(([id]) => id);
          return { text: JSON.stringify({ blocks: ids.map(id => ({ id, label: 'Demo', detail: 'Example' })) }) };
        } });
        const result = await vscode.commands.executeCommand<ExplainCommandResult>('sidenote.explainFile');
        assert.ok(result && result.decorationCount > 0);
        assert.equal(sends, beforeComparison + 1);
      }
    } finally {
      await config.update('promptMode', before, vscode.ConfigurationTarget.Global);
    }
  });

  test('Explain selection does not explain the whole file', async () => {
    const editor = await openFixture('terraform', 'main.tf');
    const blocks = await blocksFor(editor);
    const bucket = flattenBlocks(blocks).find((block) => block.path === 'resource.aws_s3_bucket.deploys');
    assert.ok(bucket);

    editor.selection = new vscode.Selection(bucket.startLine + 1, 0, bucket.startLine + 1, 0);

    const result = (await vscode.commands.executeCommand('sidenote.explainSelection')) as
      | ExplainCommandResult
      | undefined;
    assert.ok(result);
    assert.equal(provider.calls, 1);
    assert.equal(result.requested.length, 1);
    assert.deepEqual(result.paths, ['resource.aws_s3_bucket.deploys']);
    assert.equal(result.explainedCount, 1);
    assert.equal(api.lastMarginRender()?.explainedCount, 1);
  });
});
