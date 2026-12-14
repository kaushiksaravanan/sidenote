import * as vscode from 'vscode';
import { findBlocks, flattenBlocks } from '../blocks/findBlocks';
import { hashBlock } from '../blocks/hash';
import { count as cachedCount, lookup } from '../cache/store';
import { COMMANDS } from '../commandIds';
import { lastExplainFailure } from '../commands';
import {
  CONFIG_SECTION,
  PROVIDER_IDS,
  PROVIDER_LABELS,
  getConfig,
  readApiKey,
  type ProviderId,
} from '../config';
import { descriptionCacheKey, resolvePromptMode } from '../llm/batch';
import { onDidChangeSidenote } from '../events';
import { sharedMarginInput } from '../render/decorations';
import { asExplanationMap } from '../render/margin';
import { createNonce } from '../settings/html';
import { buildSettingsPageState } from '../settings/model';
import { explainingFileName, getFileState } from '../state';
import { renderOverviewHtml } from './html';
import {
  buildOverviewState,
  parseOverviewMessage,
  type OverviewBlockInput,
  type OverviewMessage,
  type OverviewState,
} from './model';

/** View id in `package.json` (`contributes.views.sidenote`). */
export const OVERVIEW_VIEW_ID = 'sidenote.overview';

/** Typing in the editor refreshes the list after this quiet period. */
const EDIT_DEBOUNCE_MS = 400;

let current: OverviewView | undefined;

export function registerOverviewView(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(OVERVIEW_VIEW_ID, {
      resolveWebviewView(view) {
        current?.dispose();
        current = new OverviewView(context, view);
      },
    }),
  );
}

/** Test hook: the state last sent to the Overview. */
export function overviewSnapshot(): OverviewState | undefined {
  return current?.lastState;
}

/** Test hook: recompute now instead of waiting for an editor event. */
export async function refreshOverview(): Promise<OverviewState | undefined> {
  await current?.refresh();
  return current?.lastState;
}

class OverviewView {
  lastState: OverviewState | undefined;
  /** The text editor the list describes; the sidebar never becomes one. */
  private editor: vscode.TextEditor | undefined;
  private editTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly view: vscode.WebviewView,
  ) {
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = renderOverviewHtml({
      cspSource: view.webview.cspSource,
      nonce: createNonce(),
    });

    const refreshSoon = (): void => void this.refresh();
    this.disposables.push(
      view.webview.onDidReceiveMessage((raw: unknown) => {
        void this.handle(parseOverviewMessage(raw));
      }),
      view.onDidChangeVisibility(refreshSoon),
      vscode.window.onDidChangeActiveTextEditor(refreshSoon),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document === vscode.window.activeTextEditor?.document) {
          this.refreshAfterEdit();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(CONFIG_SECTION)) {
          refreshSoon();
        }
      }),
      context.secrets.onDidChange((event) => {
        if (event.key.startsWith('sidenote.apiKey.')) {
          refreshSoon();
        }
      }),
      onDidChangeSidenote(refreshSoon),
      view.onDidDispose(() => this.dispose()),
    );
  }

  private async handle(message: OverviewMessage | undefined): Promise<void> {
    if (message === undefined) {
      return;
    }
    switch (message.type) {
      case 'ready':
        await this.refresh();
        return;
      case 'explainFile':
        await this.focusEditor();
        await vscode.commands.executeCommand(COMMANDS.explainFile);
        return;
      case 'openSettings':
        await vscode.commands.executeCommand(COMMANDS.openSettings);
        return;
      case 'clearCache':
        await vscode.commands.executeCommand(COMMANDS.clearCache);
        return;
      case 'showLog':
        await vscode.commands.executeCommand(COMMANDS.showLog);
        return;
      case 'reveal':
        await this.reveal(message.line);
        return;
    }
  }

  async refresh(): Promise<void> {
    if (this.disposed || !this.view.visible) {
      return;
    }
    const generation = ++this.generation;
    const state = await this.buildState();
    // A newer refresh started, or the view closed, while this one awaited
    // the language server.
    if (this.disposed || generation !== this.generation) {
      return;
    }
    this.lastState = state;
    try {
      await this.view.webview.postMessage({ type: 'state', state });
    } catch {
      // The view closed between the check and the post; nothing to update.
    }
  }

  private refreshAfterEdit(): void {
    if (this.editTimer !== undefined) {
      clearTimeout(this.editTimer);
    }
    this.editTimer = setTimeout(() => {
      this.editTimer = undefined;
      void this.refresh();
    }, EDIT_DEBOUNCE_MS);
  }

  private async buildState(): Promise<OverviewState> {
    const settings = getConfig();
    const stored = new Set<ProviderId>();
    for (const provider of PROVIDER_IDS) {
      if ((await readApiKey(this.context.secrets, provider)) !== undefined) {
        stored.add(provider);
      }
    }
    const { warnings } = buildSettingsPageState({ settings, storedKeys: stored });

    const editor = activeFileEditor();
    this.editor = editor;
    const file = editor === undefined ? undefined : await describeFile(editor.document);

    return buildOverviewState({
      providerLabel: PROVIDER_LABELS[settings.provider],
      model: settings.model,
      warnings,
      explainingFile: explainingFileName(),
      file,
      fileNote:
        file !== undefined && file.blocks.length === 0
          ? 'Sidenote finds blocks with the language server. If this file has functions or classes, it may still be starting.'
          : undefined,
      cachedCount: cachedCount(),
      lastError: lastExplainFailure()?.message,
    });
  }

  private async focusEditor(): Promise<vscode.TextEditor | undefined> {
    const editor = this.editor;
    if (editor === undefined || editor.document.isClosed) {
      return undefined;
    }
    return vscode.window.showTextDocument(editor.document, {
      viewColumn: editor.viewColumn,
      preserveFocus: false,
    });
  }

  private async reveal(line: number): Promise<void> {
    const editor = await this.focusEditor();
    if (editor === undefined) {
      return;
    }
    const target = Math.min(line - 1, editor.document.lineCount - 1);
    const position = new vscode.Position(target, editor.document.lineAt(target).firstNonWhitespaceCharacterIndex);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  dispose(): void {
    this.disposed = true;
    if (current === this) {
      current = undefined;
    }
    if (this.editTimer !== undefined) {
      clearTimeout(this.editTimer);
    }
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}

function activeFileEditor(): vscode.TextEditor | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined) {
    return undefined;
  }
  const scheme = editor.document.uri.scheme;
  return scheme === 'file' || scheme === 'untitled' ? editor : undefined;
}

/** Blocks with their cached labels. Reads the cache only; never calls a provider. */
async function describeFile(
  document: vscode.TextDocument,
): Promise<{ name: string; blocks: OverviewBlockInput[] }> {
  const fileKey = document.uri.toString();
  const blocks = flattenBlocks(
    await findBlocks(document, {
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      maxDepth: getConfig().maxNestingDepth,
    }),
  );
  const statuses = getFileState(fileKey);
  const shared = sharedMarginInput(fileKey);
  const sharedNotes = asExplanationMap(shared?.explanations ?? {});
  const sharedStale = new Set(shared?.staleBlockIds);
  const mode = resolvePromptMode(
    vscode.workspace.getConfiguration(CONFIG_SECTION, document.uri).get('promptMode'),
  );
  return {
    name: (document.fileName || document.uri.path).replace(/\\/g, '/').split('/').pop() || 'file',
    blocks: blocks.map((block) => ({
      path: block.path,
      name: block.name,
      kind: block.kind,
      depth: block.depth,
      startLine: block.startLine,
      label: sharedStale.has(block.path) ? undefined : (sharedNotes.get(block.path)?.label ?? lookup(
        descriptionCacheKey(
          hashBlock({ source: block.source, languageId: block.languageId, path: block.path, fileKey }),
          mode,
        ),
      )?.label),
      status: sharedStale.has(block.path) ? 'stale' : statuses.get(block.path),
    })),
  };
}
