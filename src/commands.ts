import { descriptionCacheKey, resolvePromptMode, type PromptMode, type PromptOptions } from './llm/batch';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { findBlocks, flattenBlocks, type Block } from './blocks/findBlocks';
import { noBlocksMessage } from './blocks/noBlocksMessage';
import { COMMANDS } from './commandIds';
import { hashBlock } from './blocks/hash';
import { clear, lookup, remove } from './cache/store';
import {
  CLAUDE_CODE_NO_API_KEY_MESSAGE,
  KEY_BASED_PROVIDER_IDS,
  PROVIDER_LABELS,
  getApiKey,
  getConfig,
  providerNeedsApiKey,
  setOrClearApiKey,
  type ApiKeyCommandResult,
  type ApiKeyCommandUi,
  type ProviderId,
} from './config';
import {
  canSendExplain,
  explainBlocks,
  resolveExplainProvider,
  selectBlocksForExplain,
  type ExplainBlocksResult,
  type ExplainScope,
} from './explain';
import {
  OPEN_SETTINGS_ACTION,
  SET_API_KEY_ACTION,
  SHOW_LOG_ACTION,
  abortSignalFromCancellationToken,
  explainFailureNotice,
  isLlmError,
  type ExplainFailureNotice,
  type LlmProviderDeps,
} from './llm/provider';
import { resolveClaudeCodeCwd } from './llm/claudeCode';
import { appendSidenoteLog, showSidenoteLog } from './log';
import { openSettingsPanel } from './settings/panel';
import { notifySidenoteChanged } from './events';
import { refreshSidenoteStatusBar } from './statusBar';
import {
  clearDecorations,
  marginSessionInput,
  renderDecorations,
  sharedMarginInput,
  type RenderDecorationsInput,
  type RenderDecorationsResult,
} from './render/decorations';
import { COPY_COMMAND, REGENERATE_COMMAND } from './render/hover';
import {
  asExplanationMap,
  type BlockExplanation,
  type ExplanationMap,
} from './render/margin';
import {
  beginExplain,
  cancelExplain,
  finishExplain,
  getFileState,
  isExplaining,
  loadingMessage,
  reconcileHashes,
  staleBlockIds,
} from './state';
import { queueSharedUpdate } from './shared/notes';

export { COMMANDS } from './commandIds';

/** `when` clause for the spinning title-button. */
export const EXPLAINING_CONTEXT = 'sidenote.explaining';

export type ExplainCommandResult = ExplainBlocksResult & {
  decorationCount: number;
  explainedCount: number;
  stage: RenderDecorationsResult['stage'];
};

let extensionContext: vscode.ExtensionContext | undefined;
let lastExplain: ExplainCommandResult | undefined;
let lastFailure: ExplainFailureNotice | undefined;

export function lastExplainCommand(): ExplainCommandResult | undefined {
  return lastExplain;
}

/** Last user-facing Explain failure. Undefined after success or a silent cancel. */
export function lastExplainFailure(): ExplainFailureNotice | undefined {
  return lastFailure;
}

export function registerCommands(context: vscode.ExtensionContext): void {
  extensionContext = context;
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.explainFile, () => explainFile()),
    vscode.commands.registerCommand(COMMANDS.explainSelection, () => explainSelection()),
    vscode.commands.registerCommand(COMMANDS.setApiKey, () => setApiKey(context)),
    vscode.commands.registerCommand(COMMANDS.clearCache, clearCache),
    vscode.commands.registerCommand(COPY_COMMAND, copyDescription),
    vscode.commands.registerCommand(REGENERATE_COMMAND, regenerateBlock),
    vscode.commands.registerCommand(COMMANDS.explainBusy, explainBusy),
    vscode.commands.registerCommand(COMMANDS.showLog, () => showSidenoteLog()),
    vscode.commands.registerCommand(COMMANDS.openSettings, () => {
      openSettingsPanel(context);
    }),
  );
}

/** Title-button placeholder while Explain is in flight. Does not start a second request. */
export function explainBusy(): void {}

/**
 * Hover **Copy**. Writes the cached description. Does not call a provider.
 */
export async function copyDescription(
  payload: { text?: string } | undefined,
): Promise<string | undefined> {
  const text = payload?.text;
  if (!text) {
    return undefined;
  }
  await vscode.env.clipboard.writeText(text);
  return text;
}

/**
 * Hover **Regenerate** / stale **Re-explain**. Re-explains only the hovered
 * block. A missing payload, editor, or unexplained path is a no-op and
 * does not call a provider.
 */
export async function regenerateBlock(
  payload: { id?: string } | undefined,
): Promise<string | undefined> {
  const id = payload?.id;
  if (!id) {
    return undefined;
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return id;
  }
  const uri = editor.document.uri.toString();
  const shared = sharedMarginInput(uri);
  if (shared && asExplanationMap(shared.explanations).has(id)) {
    await queueSharedUpdate(editor.document, id);
    return id;
  }
  if (!getFileState(uri).has(id)) {
    return id;
  }
  await runExplain('block', id);
  return id;
}

export async function explainFile(): Promise<ExplainCommandResult | undefined> {
  return runExplain('file');
}

export async function explainSelection(): Promise<ExplainCommandResult | undefined> {
  return runExplain('selection');
}

export async function setApiKey(context: vscode.ExtensionContext): Promise<void> {
  const { provider } = getConfig();
  if (!providerNeedsApiKey(provider)) {
    const choice = await vscode.window.showInformationMessage(
      CLAUDE_CODE_NO_API_KEY_MESSAGE,
      'Set key for another provider...',
    );
    if (choice !== 'Set key for another provider...') {
      return;
    }
    const picked = await vscode.window.showQuickPick(
      KEY_BASED_PROVIDER_IDS.map((id) => ({
        label: PROVIDER_LABELS[id],
        description: id,
        id,
      })),
      {
        title: 'Sidenote: Set API key',
        ignoreFocusOut: true,
        placeHolder: 'Claude Code needs no key. Choose a key-based provider',
      },
    );
    if (picked === undefined) {
      return;
    }
    const result = await setOrClearApiKey(context.secrets, picked.id, createVsCodeApiKeyUi());
    notifyApiKeyResult(result, picked.id);
    return;
  }

  const result = await setOrClearApiKey(context.secrets, provider, createVsCodeApiKeyUi());
  notifyApiKeyResult(result, provider);
}

export async function clearCache(): Promise<void> {
  await clear();
  notifySidenoteChanged();
  void vscode.window.showInformationMessage(
    'Sidenote cleared cached descriptions for this workspace.',
  );
}

async function runExplain(
  scope: ExplainScope,
  blockPath?: string,
): Promise<ExplainCommandResult | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage('Sidenote: open a file to explain.');
    return undefined;
  }

  if (isExplaining()) {
    return undefined;
  }

  lastFailure = undefined;

  const mode = resolvePromptMode(
    vscode.workspace.getConfiguration('sidenote', editor.document.uri).get('promptMode'),
  );
  const version = editor.document.version;
  const language = editor.document.languageId;
  if (mode === 'compact' && !(await import('./llm/compact.js')).supportsCompact(language)) {
    void vscode.window.showWarningMessage('Compact mode supports JavaScript, TypeScript, JSX and TSX.');
    return;
  }
  const { provider } = getConfig();
  const apiKey = await getApiKey(provider);
  if (!canSendExplain(provider, apiKey)) {
    notifyExplainFailure({
      message: `Sidenote needs an API key for ${PROVIDER_LABELS[provider]} before it can explain.`,
      offerSetApiKey: true,
    });
    return undefined;
  }
  const promptOptions: PromptOptions = mode === 'compact'
    ? { mode, text: editor.document.getText(), language }
    : { mode };

  const blocks = await findBlocks(editor.document, {
    executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
    maxDepth: getConfig().maxNestingDepth,
  });
  if (editor.document.version !== version || isExplaining()) { return; }
  const selected = selectBlocksForExplain(
    blocks,
    scope,
    {
      startLine: editor.selection.start.line,
      endLine: editor.selection.end.line,
    },
    blockPath,
  );

  if (selected.length === 0) {
    if (scope !== 'block') {
      void vscode.window.showInformationMessage(
        noBlocksMessage(scope, blocks.length, editor.document),
      );
    }
    return undefined;
  }

  const fileName = fileNameOf(editor.document);
  const fileKey = editor.document.uri.toString();
  const paths = flattenBlocks(selected).map((block) => block.path);
  const previousSession = sessionsInput(fileKey);
  const showLoading = scope !== 'block' && hasCacheMiss(selected, fileKey, mode);

  if (scope === 'block') {
    await evictBlockCache(selected[0]!, fileKey, mode);
  }

  beginExplain(fileKey, fileName, paths, { merge: true });
  refreshSidenoteStatusBar();
  void setExplainingContext(true);
  if (showLoading) {
    renderDecorations(editor, {
      blocks: selected,
      explanations: placeholderExplanations(selected),
      visual: 'loading',
    });
  }

  const closeSource = new vscode.CancellationTokenSource();
  const mergedSource = new vscode.CancellationTokenSource();
  const cancelIfEditorGone = (): void => {
    if (editor.document.isClosed || !isFileVisible(fileKey)) {
      closeSource.cancel();
    }
  };
  const closeSub = vscode.Disposable.from(
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.toString() === fileKey) {
        closeSource.cancel();
      }
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => cancelIfEditorGone()),
    vscode.window.onDidChangeActiveTextEditor(() => cancelIfEditorGone()),
  );

  try {
    const explained = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: loadingMessage() ?? `Explaining ${fileName}…`,
        cancellable: true,
      },
      async (_progress, token) => {
        const merged = mergeTokens(token, closeSource.token, mergedSource);
        return explainBlocks({
          blocks: selected,
          fileKey,
          promptOptions,
          provider: resolveExplainProvider(
            mode === 'compact' ? { ...explainProviderDeps(), cwd: tmpdir() } : explainProviderDeps(),
          ),
          signal: abortSignalFromCancellationToken(merged),
        });
      },
    );

    if (
      editor.document.isClosed ||
      !isFileVisible(fileKey) ||
      closeSource.token.isCancellationRequested
    ) {
      cancelExplain(fileKey);
      restoreAfterFailure(editor, previousSession, { editorGone: true });
      return undefined;
    }

    const latest = await findBlocks(editor.document, {
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      maxDepth: getConfig().maxNestingDepth,
    });
    finishExplain(fileKey, hashesOf(selected, explained.paths, fileKey));
    reconcileHashes(fileKey, hashesOfAll(latest, fileKey));

    const explanations = mergeExplanations(
      scope === 'block' ? previousSession?.explanations : undefined,
      explained.explanations,
    );
    const rendered = renderDecorations(editor, {
      ...(previousSession ?? {}),
      blocks: scope === 'block' ? latest : selected,
      explanations,
      visual: 'fresh',
      staleBlockIds: staleBlockIds(fileKey),
    });

    lastExplain = {
      ...explained,
      decorationCount: rendered.decorationCount,
      explainedCount: rendered.explainedCount,
      stage: rendered.stage,
    };
    logExplainOutcome(lastExplain);
    return lastExplain;
  } catch (error) {
    cancelExplain(fileKey);
    restoreAfterFailure(editor, previousSession, {
      editorGone:
        editor.document.isClosed ||
        !isFileVisible(fileKey) ||
        closeSource.token.isCancellationRequested,
    });
    if (isCancelled(error, editor.document, closeSource.token)) {
      return undefined;
    }
    notifyExplainFailure(explainFailureNotice(error) ?? {
      message: 'Sidenote could not explain this file.',
      offerSetApiKey: false,
    });
    return undefined;
  } finally {
    closeSub.dispose();
    closeSource.dispose();
    mergedSource.dispose();
    if (isExplaining(fileKey)) {
      cancelExplain(fileKey);
    }
    void setExplainingContext(isExplaining());
  }
}

function restoreAfterFailure(
  editor: vscode.TextEditor,
  previous: RenderDecorationsInput | undefined,
  options?: { editorGone?: boolean },
): void {
  if (options?.editorGone || editor.document.isClosed || !isFileVisible(editor.document.uri.toString())) {
    clearDecorations(editor);
    return;
  }
  if (previous !== undefined && previous.visual !== 'loading') {
    renderDecorations(editor, {
      ...previous,
      visual: 'fresh',
    });
    return;
  }
  clearDecorations(editor);
}

function logExplainOutcome(result: ExplainCommandResult): void {
  appendSidenoteLog(
    `explain requested=${result.requested.length} accepted=${result.accepted.length} cached=${result.cached.length} drawn=${result.explainedCount} decorations=${result.decorationCount} stage=${result.stage}`,
  );
  const labels = Object.entries(result.explanations);
  if (labels.length === 0) {
    appendSidenoteLog(
      'no labels drawn — the Claude reply did not map to any block ids (see --- result text --- above)',
    );
    return;
  }
  appendSidenoteLog('--- labels ---');
  for (const [path, explanation] of labels) {
    appendSidenoteLog(`${path}: ${explanation.label}`);
  }
}

function notifyExplainFailure(notice: ExplainFailureNotice): void {
  lastFailure = notice;
  notifySidenoteChanged();
  const actions: string[] = [];
  if (notice.offerSetApiKey) {
    actions.push(SET_API_KEY_ACTION);
  }
  if (notice.offerOpenSettings) {
    actions.push(OPEN_SETTINGS_ACTION);
  }
  if (notice.offerShowLog) {
    actions.push(SHOW_LOG_ACTION);
  }
  if (actions.length === 0) {
    void vscode.window.showWarningMessage(notice.message);
    return;
  }
  void vscode.window.showWarningMessage(notice.message, ...actions).then((choice) => {
    if (choice === SET_API_KEY_ACTION && extensionContext) {
      void setApiKey(extensionContext);
    }
    if (choice === SHOW_LOG_ACTION) {
      showSidenoteLog();
    }
    if (choice === OPEN_SETTINGS_ACTION && extensionContext) {
      openSettingsPanel(extensionContext);
    }
  });
}

function explainProviderDeps(): LlmProviderDeps {
  return {
    cwd: workspaceCwd(),
    log: appendSidenoteLog,
  };
}

function workspaceCwd(): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const uri = vscode.window.activeTextEditor?.document.uri;
  const fileDirectory = uri?.scheme === 'file' ? dirname(uri.fsPath) : undefined;
  return resolveClaudeCodeCwd({
    workspaceFolder: folder,
    fileDirectory,
    tmpdir: tmpdir(),
  });
}

function sessionsInput(fileKey: string): RenderDecorationsInput | undefined {
  return marginSessionInput(fileKey);
}

function mergeExplanations(
  previous: ExplanationMap | undefined,
  next: Record<string, BlockExplanation>,
): Record<string, BlockExplanation> {
  const merged: Record<string, BlockExplanation> = {};
  if (previous !== undefined) {
    for (const [id, explanation] of asExplanationMap(previous)) {
      merged[id] = explanation;
    }
  }
  return { ...merged, ...next };
}

function hashesOf(
  blocks: readonly Block[],
  paths: readonly string[],
  fileKey: string,
): { id: string; hash: string }[] {
  const wanted = new Set(paths);
  return flattenBlocks(blocks)
    .filter((block) => wanted.has(block.path))
    .map((block) => ({
      id: block.path,
      hash: hashBlock({
        source: block.source,
        languageId: block.languageId,
        path: block.path,
        fileKey,
      }),
    }));
}

function hashesOfAll(blocks: readonly Block[], fileKey: string): Map<string, string> {
  return new Map(
    flattenBlocks(blocks).map((block) => [
      block.path,
      hashBlock({
        source: block.source,
        languageId: block.languageId,
        path: block.path,
        fileKey,
      }),
    ]),
  );
}

async function evictBlockCache(block: Block, fileKey: string, mode: PromptMode): Promise<void> {
  await remove(
    descriptionCacheKey(hashBlock({
      source: block.source,
      languageId: block.languageId,
      path: block.path,
      fileKey,
    }), mode),
  );
}

function hasCacheMiss(blocks: readonly Block[], fileKey: string, mode: PromptMode): boolean {
  return flattenBlocks(blocks).some((block) => {
    const hash = hashBlock({
      source: block.source,
      languageId: block.languageId,
      path: block.path,
      fileKey,
    });
    return lookup(descriptionCacheKey(hash, mode)) === undefined;
  });
}

function placeholderExplanations(
  blocks: readonly Block[],
): Record<string, { label: string; detail: string }> {
  const explanations: Record<string, { label: string; detail: string }> = {};
  for (const block of flattenBlocks(blocks)) {
    explanations[block.path] = { label: 'Loading', detail: '' };
  }
  return explanations;
}

function mergeTokens(
  a: vscode.CancellationToken,
  b: vscode.CancellationToken,
  source: vscode.CancellationTokenSource,
): vscode.CancellationToken {
  if (a.isCancellationRequested || b.isCancellationRequested) {
    source.cancel();
    return source.token;
  }
  a.onCancellationRequested(() => source.cancel());
  b.onCancellationRequested(() => source.cancel());
  return source.token;
}

function isCancelled(
  error: unknown,
  document: vscode.TextDocument,
  extra: vscode.CancellationToken,
): boolean {
  if (document.isClosed || extra.isCancellationRequested || !isFileVisible(document.uri.toString())) {
    return true;
  }
  if (isLlmError(error) && error.kind === 'cancelled') {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

function isFileVisible(uri: string): boolean {
  return vscode.window.visibleTextEditors.some((editor) => editor.document.uri.toString() === uri);
}

async function setExplainingContext(value: boolean): Promise<void> {
  refreshSidenoteStatusBar();
  await vscode.commands.executeCommand('setContext', EXPLAINING_CONTEXT, value);
  refreshSidenoteStatusBar();
  notifySidenoteChanged();
}

function fileNameOf(document: vscode.TextDocument): string {
  const path = document.fileName || document.uri.path;
  return path.replace(/\\/g, '/').split('/').pop() || 'file';
}

function createVsCodeApiKeyUi(): ApiKeyCommandUi {
  return {
    async pickAction({ provider }) {
      const label = PROVIDER_LABELS[provider];
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: 'Replace API key',
            description: label,
            action: 'set' as const,
          },
          {
            label: 'Clear stored API key',
            description: `Remove the ${label} key from SecretStorage`,
            action: 'clear' as const,
          },
        ],
        {
          title: `Sidenote: ${label} API key`,
          ignoreFocusOut: true,
          placeHolder: 'A key is already stored for this provider on this machine',
        },
      );
      return picked?.action;
    },
    async promptSecret(provider) {
      const label = PROVIDER_LABELS[provider];
      return vscode.window.showInputBox({
        title: `Sidenote: ${label} API key`,
        prompt: 'Stored in VS Code SecretStorage on this machine. Never written to settings.json.',
        password: true,
        ignoreFocusOut: true,
        placeHolder: `${label} API key`,
      });
    },
    async confirmClear(provider) {
      const label = PROVIDER_LABELS[provider];
      const choice = await vscode.window.showWarningMessage(
        `Clear the stored ${label} API key from SecretStorage? Provider settings are unchanged.`,
        { modal: true },
        'Clear key',
      );
      return choice === 'Clear key';
    },
  };
}

function notifyApiKeyResult(result: ApiKeyCommandResult, provider: ProviderId): void {
  const label = PROVIDER_LABELS[provider];
  if (result === 'stored') {
    void vscode.window.showInformationMessage(`Sidenote stored the ${label} API key in SecretStorage.`);
    return;
  }
  if (result === 'cleared') {
    void vscode.window.showInformationMessage(`Sidenote cleared the ${label} API key.`);
  }
}
