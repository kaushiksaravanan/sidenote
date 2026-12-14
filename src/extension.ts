import * as vscode from 'vscode';
import { findBlocks } from './blocks/findBlocks';
import { hashBlock } from './blocks/hash';
import { clear, initializeCache, lookup, write } from './cache/store';
import { lastExplainCommand, lastExplainFailure, registerCommands } from './commands';
import { registerOutputChannel } from './log';
import { registerStatusBar, sidenoteStatusBarSnapshot } from './statusBar';
import {
  CONFIG_SECTION,
  deleteApiKey,
  getApiKey,
  getConfig,
  initializeConfig,
  writeApiKey,
  type ProviderId,
} from './config';
import { explainBlocks, setTestProvider } from './explain';
import { createAnthropicProvider } from './llm/anthropic';
import { createClaudeCodeProvider } from './llm/claudeCode';
import { createGeminiProvider } from './llm/gemini';
import { createGrokProvider } from './llm/grok';
import { createOpenAIProvider } from './llm/openai';
import { describeUncachedBlocks } from './llm/batch';
import { buildPrompt, parseBlockResponse } from './llm/prompt';
import { getProvider, type LlmProvider } from './llm/provider';
import {
  lastMarginRender,
  registerRenderer,
  renderDecorations,
  type RenderDecorationsInput,
  type RenderDecorationsResult,
} from './render/decorations';
import { registerHover } from './render/hover';
import { computeLayout } from './render/layout';
import { overviewSnapshot, refreshOverview, registerOverviewView } from './overview/view';
import { settingsPanelSnapshot } from './settings/panel';
import { registerSharedNotes } from './shared/notes';
import { getFileState, isExplaining, loadingMessage } from './state';

/** Architecture stubs from #1. Later issues replace these with real wiring. */
export const architectureModules = {
  findBlocks,
  hashBlock,
  lookup,
  write,
  clear,
  getConfig,
  createAnthropicProvider,
  createClaudeCodeProvider,
  createOpenAIProvider,
  createGeminiProvider,
  createGrokProvider,
  buildPrompt,
  parseBlockResponse,
  describeUncachedBlocks,
  explainBlocks,
  getProvider,
  renderDecorations,
  registerHover,
  computeLayout,
  getFileState,
} as const;

/** Runtime surface for integration tests. Does not change the `src/config.ts` public API. */
export type SidenoteExtensionApi = {
  getConfig: typeof getConfig;
  getApiKey: typeof getApiKey;
  writeApiKey: (provider: ProviderId, apiKey: string) => Promise<void>;
  deleteApiKey: (provider: ProviderId) => Promise<void>;
  mementoSnapshot: () => {
    workspaceState: Record<string, unknown>;
    globalState: Record<string, unknown>;
  };
  renderDecorations: (
    editor: vscode.TextEditor,
    input: RenderDecorationsInput,
  ) => RenderDecorationsResult;
  lastMarginRender: () => RenderDecorationsResult | undefined;
  lastExplain: typeof lastExplainCommand;
  lastExplainFailure: typeof lastExplainFailure;
  setTestProvider: (provider: LlmProvider | undefined) => void;
  isExplaining: typeof isExplaining;
  loadingMessage: typeof loadingMessage;
  getFileState: typeof getFileState;
  statusBar: typeof sidenoteStatusBarSnapshot;
  settingsPage: typeof settingsPanelSnapshot;
  overview: typeof overviewSnapshot;
  refreshOverview: typeof refreshOverview;
};

export function activate(context: vscode.ExtensionContext): SidenoteExtensionApi {
  initializeConfig({
    getSection: () => vscode.workspace.getConfiguration(CONFIG_SECTION),
    secrets: context.secrets,
  });
  initializeCache(context.workspaceState);
  registerOutputChannel(context);
  registerCommands(context);
  registerStatusBar(context);
  registerOverviewView(context);
  registerRenderer(context);
  registerSharedNotes(context);

  return {
    getConfig,
    getApiKey,
    writeApiKey: (provider, apiKey) => writeApiKey(context.secrets, provider, apiKey),
    deleteApiKey: (provider) => deleteApiKey(context.secrets, provider),
    mementoSnapshot: () => ({
      workspaceState: snapshotMemento(context.workspaceState),
      globalState: snapshotMemento(context.globalState),
    }),
    renderDecorations,
    lastMarginRender,
    lastExplain: lastExplainCommand,
    lastExplainFailure,
    setTestProvider,
    isExplaining,
    loadingMessage,
    getFileState,
    statusBar: sidenoteStatusBarSnapshot,
    settingsPage: settingsPanelSnapshot,
    overview: overviewSnapshot,
    refreshOverview,
  };
}

export function deactivate(): void {
  setTestProvider(undefined);
}

function snapshotMemento(memento: vscode.Memento): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const key of memento.keys()) {
    snapshot[key] = memento.get(key);
  }
  return snapshot;
}
