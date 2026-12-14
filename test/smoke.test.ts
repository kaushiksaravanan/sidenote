import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findBlocks } from '../src/blocks/findBlocks';
import { hashBlock } from '../src/blocks/hash';
import { clear, lookup, write } from '../src/cache/store';
import { getConfig } from '../src/config';
import { createAnthropicProvider } from '../src/llm/anthropic';
import { createClaudeCodeProvider } from '../src/llm/claudeCode';
import { createOpenAIProvider } from '../src/llm/openai';
import { explainBlocks } from '../src/explain';
import { describeUncachedBlocks } from '../src/llm/batch';
import { buildPrompt, parseBlockResponse } from '../src/llm/prompt';
import { getProvider } from '../src/llm/provider';
import { renderDecorations } from '../src/render/decorations';
import { registerHover } from '../src/render/hover';
import { computeLayout } from '../src/render/layout';
import { getFileState } from '../src/state';

const root = fileURLToPath(new URL('..', import.meta.url));

const architectureFiles = [
  'src/extension.ts',
  'src/commands.ts',
  'src/blocks/findBlocks.ts',
  'src/blocks/hash.ts',
  'src/llm/provider.ts',
  'src/llm/openai.ts',
  'src/llm/anthropic.ts',
  'src/llm/claudeCode.ts',
  'src/llm/gemini.ts',
  'src/llm/grok.ts',
  'src/settings/model.ts',
  'src/settings/html.ts',
  'src/settings/panel.ts',
  'src/llm/prompt.ts',
  'src/llm/batch.ts',
  'src/explain.ts',
  'src/cache/store.ts',
  'src/render/decorations.ts',
  'src/render/layout.ts',
  'src/render/hover.ts',
  'src/state.ts',
  'src/config.ts',
  'src/statusBar.ts',
  'src/log.ts',
  'src/commandIds.ts',
  'package.json',
  'tsconfig.json',
  'esbuild.mjs',
  '.vscodeignore',
  '.github/workflows/ci.yml',
];

describe('scaffold', () => {
  it('keeps the architecture file tree', () => {
    for (const file of architectureFiles) {
      expect(existsSync(join(root, file)), file).toBe(true);
    }

    expect(existsSync(join(root, 'test'))).toBe(true);
    expect(existsSync(join(root, 'fixtures'))).toBe(true);
    expect(existsSync(join(root, 'docs/mocks'))).toBe(true);
    expect(existsSync(join(root, 'docs/spikes/right-margin-rendering.md'))).toBe(true);
    expect(existsSync(join(root, 'docs/spikes/geometry-preview.svg'))).toBe(true);
    expect(existsSync(join(root, 'fixtures/spike-nested.ts'))).toBe(true);
  });

  it('exports stub modules so they cannot be deleted unnoticed', () => {
    expect(typeof findBlocks).toBe('function');
    expect(typeof hashBlock).toBe('function');
    expect(typeof getProvider).toBe('function');
    expect(typeof createOpenAIProvider).toBe('function');
    expect(typeof createAnthropicProvider).toBe('function');
    expect(typeof createClaudeCodeProvider).toBe('function');
    expect(typeof buildPrompt).toBe('function');
    expect(typeof parseBlockResponse).toBe('function');
    expect(typeof describeUncachedBlocks).toBe('function');
    expect(typeof explainBlocks).toBe('function');
    expect(typeof lookup).toBe('function');
    expect(typeof write).toBe('function');
    expect(typeof clear).toBe('function');
    expect(typeof renderDecorations).toBe('function');
    expect(typeof computeLayout).toBe('function');
    expect(typeof registerHover).toBe('function');
    expect(typeof getFileState).toBe('function');
    expect(typeof getConfig).toBe('function');
  });

  it('declares command stubs and the esbuild bundle entry', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      main: string;
      engines: { vscode: string };
      activationEvents: string[];
      contributes: {
        commands: { command: string }[];
        menus: { 'editor/title': Array<{ command: string }> };
        configurationDefaults: Record<string, unknown>;
        viewsContainers: { activitybar: Array<{ id: string; title: string; icon: string }> };
        views: Record<string, Array<{ id: string }>>;
      };
    };

    expect(pkg.main).toBe('./dist/extension.js');
    expect(pkg.engines.vscode).toMatch(/^\^1\./);
    expect(pkg.contributes.commands.map((command) => command.command)).toEqual([
      'sidenote.explainFile',
      'sidenote.explainBusy',
      'sidenote.explainSelection',
      'sidenote.updateSharedNotes',
      'sidenote.toggleSharedNotesOnSave',
      'sidenote.setApiKey',
      'sidenote.clearCache',
      'sidenote.showLog',
      'sidenote.openSettings',
    ]);
    expect(pkg.activationEvents).toContain('onStartupFinished');
    expect(pkg.activationEvents).not.toContain('onCommand:sidenote.spikeRender');
    expect(pkg.activationEvents).not.toContain('onCommand:sidenote.previewMargin');
    expect(
      pkg.contributes.menus['editor/title'].some((item) => item.command === 'sidenote.explainFile'),
    ).toBe(true);
    // Settings live in the Sidenote sidebar, not as a second gear beside Cursor's.
    expect(
      pkg.contributes.menus['editor/title'].some((item) => item.command === 'sidenote.openSettings'),
    ).toBe(false);
    expect(pkg.contributes.viewsContainers.activitybar).toEqual([
      { id: 'sidenote', title: 'Sidenote', icon: 'media/sidenote.svg' },
    ]);
    expect(pkg.contributes.views.sidenote.map((view) => view.id)).toEqual(['sidenote.overview']);
    // Cursor hides extension editor-title actions unless they are pinned.
    expect(pkg.contributes.configurationDefaults['cursor.general.pinnedTitleActions']).toEqual([
      'sidenote.explainFile',
      'sidenote.explainBusy',
    ]);
  });
});
