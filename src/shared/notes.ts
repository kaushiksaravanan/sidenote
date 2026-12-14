import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { findBlocks, flattenBlocks } from '../blocks/findBlocks';
import { COMMANDS } from '../commandIds';
import { CONFIG_SECTION, getApiKey, getConfig, providerNeedsApiKey } from '../config';
import { notifySidenoteChanged } from '../events';
import { canSendExplain, explainBlocks, resolveExplainProvider } from '../explain';
import { resolvePromptMode, type PromptOptions } from '../llm/batch';
import { explainFailureNotice } from '../llm/provider';
import { appendSidenoteLog } from '../log';
import { setSharedMargin } from '../render/decorations';
import type { BlockExplanation } from '../render/margin';
import { readSharedNotes, repositoryPath, SHARED_NOTES_FILE, writeSharedFile, type SharedFile } from './store';

const SOURCE_GLOB = '**/*.{js,jsx,ts,tsx,mjs,mts,cjs,cts}';

type RepositoryFile = { root: string; file: string; path: string };

function repositoryFile(document: vscode.TextDocument): RepositoryFile | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (document.uri.scheme !== 'file' || !folder) {
    return undefined;
  }
  let file: string;
  try {
    file = realpathSync(document.uri.fsPath);
    if (repositoryPath(realpathSync(folder.uri.fsPath), file) === undefined) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  for (let root = dirname(file); ; root = dirname(root)) {
    if (existsSync(join(root, '.git'))) {
      const path = repositoryPath(root, file);
      if (path && path !== SHARED_NOTES_FILE) {
        return { root, file, path };
      }
      return undefined;
    }
    if (dirname(root) === root) {
      return undefined;
    }
  }
}

function discoverBlocks(document: vscode.TextDocument) {
  return findBlocks(document, {
    executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
    maxDepth: getConfig().maxNestingDepth,
  });
}

// Notes pulled from Git appear in command-enabled hovers; escape markdown links.
function plainHover(text: string): string {
  return text.replace(/[\\[\]<>]/g, '\\$&');
}

const queue = new Map<string, Promise<void>>();
const active = new Map<string, AbortController>();

function providerRoute(): string {
  const { provider, baseUrl, claudeCodePath } = getConfig();
  return JSON.stringify([provider, provider === 'openai-compatible' ? baseUrl : '', provider === 'claude-code' ? claudeCodePath : '']);
}

export function queueSharedUpdate(document: vscode.TextDocument, blockPath?: string, approvedRoute?: string): Promise<void> {
  const location = repositoryFile(document);
  if (!location || !vscode.workspace.isTrusted || document.isDirty) {
    if (approvedRoute === undefined) {
      void vscode.window.showInformationMessage('Save the file in a trusted Git workspace before updating shared notes.');
    }
    return Promise.resolve();
  }
  const { root } = location;
  const version = document.version;
  const queued = (queue.get(root) ?? Promise.resolve())
    .then(() => updateSharedNotes(document, location, version, blockPath, approvedRoute))
    .catch((error: unknown) => {
      const message = explainFailureNotice(error)?.message;
      if (message === undefined) {
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      appendSidenoteLog(`Shared notes for ${location.path}: ${detail}`);
      if (approvedRoute === undefined) {
        void vscode.window.showWarningMessage(`Sidenote could not update shared notes. ${detail}`);
      }
    })
    .finally(() => {
      if (queue.get(root) === queued) {
        queue.delete(root);
      }
    });
  queue.set(root, queued);
  return queued;
}

async function updateSharedNotes(
  document: vscode.TextDocument,
  { root, file, path }: RepositoryFile,
  version: number,
  blockPath: string | undefined,
  approvedRoute: string | undefined,
): Promise<void> {
  const automatic = approvedRoute !== undefined;
  const isCurrent = () => !document.isDirty && !document.isClosed && document.version === version;
  if (!isCurrent()) {
    return;
  }
  const previous = (await readSharedNotes(root)).get(path);
  if (automatic && !previous) {
    return;
  }
  const text = document.getText();
  const blocks = flattenBlocks(await discoverBlocks(document));
  if (!isCurrent()) {
    return;
  }
  if (blocks.length === 0 && (!previous || text.trim().length > 0)) {
    if (!automatic) {
      void vscode.window.showInformationMessage('Sidenote found no explainable blocks in this file.');
    }
    return;
  }
  const { fingerprintBlocks } = await import('./dependencies.js');
  const fingerprints = fingerprintBlocks(root, file, text, blocks);
  const pending = blocks.filter(({ path: key }) => blockPath === undefined
    ? previous?.get(key)?.hash !== fingerprints.get(key)!.hash
    : key === blockPath);
  const next: SharedFile = new Map(previous);
  // A depth setting can temporarily hide child blocks. Keep records for hidden
  // paths unless an unrestricted extraction confirms that the block is gone.
  if (getConfig().maxNestingDepth === 0) {
    for (const key of next.keys()) {
      if (!fingerprints.has(key)) {
        next.delete(key);
      }
    }
  }

  let updated = 0;
  if (pending.length > 0) {
    const { provider } = getConfig();
    const apiKey = providerNeedsApiKey(provider) ? await getApiKey(provider) : undefined;
    if (!canSendExplain(provider, apiKey)) {
      throw new Error('Set an API key for the selected provider.');
    }
    const language = document.languageId;
    const mode = resolvePromptMode(vscode.workspace.getConfiguration(CONFIG_SECTION, document.uri).get('promptMode'));
    if (mode === 'compact' && !(await import('../llm/compact.js')).supportsCompact(language)) {
      throw new Error('Compact mode supports JavaScript and TypeScript. Choose source or lossless for this file.');
    }
    if (!isCurrent() || (automatic && providerRoute() !== approvedRoute)) {
      return;
    }
    const promptOptions: PromptOptions = mode === 'compact' ? { mode, language, text } : { mode };
    const controller = new AbortController();
    const uri = document.uri.toString();
    active.set(uri, controller);
    try {
      const reply = await explainBlocks({
        blocks: pending.map((block) => ({ ...block, children: [] })),
        fileKey: path,
        promptOptions,
        localDeclarations: [...new Set(pending.flatMap((block) => fingerprints.get(block.path)!.localDeclarations))],
        provider: resolveExplainProvider({ cwd: tmpdir(), log: appendSidenoteLog }),
        cache: { lookup: () => undefined, write: () => undefined },
        signal: controller.signal,
      });
      if (!isCurrent() || controller.signal.aborted) {
        return;
      }
      const current = fingerprintBlocks(root, file, text, pending);
      for (const [key, note] of Object.entries(reply.explanations)) {
        const hash = fingerprints.get(key)!.hash;
        if (current.get(key)?.hash === hash) {
          next.set(key, { ...note, hash });
          updated++;
        }
      }
      if (updated === 0) {
        throw new Error('No usable notes were returned for the current block versions.');
      }
    } finally {
      active.delete(uri);
    }
  }

  if (!isCurrent()) {
    return;
  }
  if (!(await writeSharedFile(root, path, previous, next))) {
    throw new Error('Shared notes changed on disk while this request was running. Run the update again.');
  }
  if (!automatic) {
    void vscode.window.showInformationMessage(updated > 0
      ? `Updated ${updated} shared sidenote${updated === 1 ? '' : 's'} in ${SHARED_NOTES_FILE}.`
      : 'No shared sidenotes needed updating.');
  }
}

export function registerSharedNotes(context: vscode.ExtensionContext): void {
  const watchers = new Map<string, vscode.FileSystemWatcher[]>();
  const settingKey = (root: string) => `sidenote.sharedOnSave:${root}`;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshVersion = 0;

  function watch(root: string): void {
    if (watchers.has(root)) {
      return;
    }
    const paths = [SHARED_NOTES_FILE, SOURCE_GLOB].map((glob) =>
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), glob)),
    );
    watchers.set(root, paths);
    for (const watcher of paths) {
      watcher.onDidChange(refreshSoon);
      watcher.onDidCreate(refreshSoon);
      watcher.onDidDelete(refreshSoon);
    }
  }

  async function refresh(version: number): Promise<void> {
    const byRoot = new Map<string, ReturnType<typeof readSharedNotes>>();
    for (const editor of vscode.window.visibleTextEditors) {
      const document = editor.document;
      const location = repositoryFile(document);
      if (!location) {
        continue;
      }
      const { root, file, path } = location;
      watch(root);
      const files = byRoot.get(root) ?? readSharedNotes(root);
      byRoot.set(root, files);
      const entries = (await files).get(path);
      const revision = document.version;
      const blocks = entries?.size ? await discoverBlocks(document) : [];
      const analysis = entries?.size ? await import('./dependencies.js') : undefined;
      if (version !== refreshVersion || document.version !== revision || document.isClosed) {
        return;
      }
      if (!entries?.size || !analysis) {
        setSharedMargin(editor);
        continue;
      }
      const fingerprints = analysis.fingerprintBlocks(root, file, document.getText(), flattenBlocks(blocks));
      const staleBlockIds: string[] = [];
      const explanations = new Map<string, BlockExplanation>();
      for (const [key, { hash }] of fingerprints) {
        const entry = entries.get(key);
        if (entry) {
          explanations.set(key, { label: entry.label, detail: plainHover(entry.detail || entry.label) });
          if (entry.hash !== hash) {
            staleBlockIds.push(key);
          }
        }
      }
      setSharedMargin(editor, explanations.size > 0 ? { blocks, explanations, staleBlockIds } : undefined);
    }
    notifySidenoteChanged();
  }

  function refreshSoon(): void {
    const version = ++refreshVersion;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      void refresh(version).catch((error: unknown) => appendSidenoteLog(`Could not load shared notes: ${String(error)}`));
    }, 180);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.updateSharedNotes, () => {
      const document = vscode.window.activeTextEditor?.document;
      if (document) {
        return queueSharedUpdate(document).then(refreshSoon);
      }
    }),
    vscode.commands.registerCommand(COMMANDS.toggleSharedNotesOnSave, async () => {
      const document = vscode.window.activeTextEditor?.document;
      const location = document && repositoryFile(document);
      if (!location || !vscode.workspace.isTrusted) {
        void vscode.window.showInformationMessage('Open a file in a trusted Git workspace to configure shared note updates.');
        return;
      }
      const key = settingKey(location.root);
      const route = providerRoute();
      const enabled = context.workspaceState.get(key) !== route;
      await context.workspaceState.update(key, enabled ? route : undefined);
      void vscode.window.showInformationMessage(enabled
        ? 'Sidenote will update shared notes on save for files already listed in .sidenote.json.'
        : 'Sidenote shared note updates on save are off for this repository.');
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      const location = repositoryFile(document);
      const route = location && context.workspaceState.get<string>(settingKey(location.root));
      if (route && route === providerRoute()) {
        void queueSharedUpdate(document, undefined, route).then(refreshSoon);
      }
    }),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (contentChanges.length > 0) {
        active.get(document.uri.toString())?.abort();
        refreshSoon();
      }
    }),
    vscode.window.onDidChangeVisibleTextEditors(refreshSoon),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${CONFIG_SECTION}.maxNestingDepth`)) {
        refreshSoon();
      }
    }),
    {
      dispose() {
        clearTimeout(refreshTimer);
        for (const paths of watchers.values()) {
          paths.forEach((watcher) => watcher.dispose());
        }
        for (const request of active.values()) {
          request.abort();
        }
      },
    },
  );
  refreshSoon();
}
