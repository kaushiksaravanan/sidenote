import * as vscode from 'vscode';
import { findBlocks, flattenBlocks, type Block } from '../blocks/findBlocks';
import { hashBlock } from '../blocks/hash';
import {
  isExplaining,
  reconcileHashes,
  staleBlockIds,
} from '../state';
import {
  buildLineSvg,
  buildLineUnicode,
  lineSliceCss,
  planLineDrawings,
  svgDataUri,
  type SpikeVisual,
} from './bracketSvg';
import {
  COPY_COMMAND,
  REGENERATE_COMMAND,
  buildHoverMarkdown,
} from './hover';
import { assumedEditorWidthPx, type LayoutStage } from './layout';
import {
  editorLineHeightPx,
  estimatedCharWidthPx,
  visibleCharCount,
} from './labels';
import {
  asExplanationMap,
  innermostBlockId,
  layoutMargin,
  type BlockExplanation,
  type ExplanationMap,
  type MarginLayout,
  type RenderBlock,
} from './margin';
import type { SpikeLayoutResult } from './spikeLayout';
import { CONFIG_SECTION, DEFAULT_LABEL_WIDTH_PX, parseLabelWidthPx, parseMaxNestingDepth } from '../config';
import { locateSpikeBlocks, type LocatedSpikeBlock } from './spikeFixture';

export interface RenderDecorationsInput {
  /**
   * Extents to draw. Typically `findBlocks` output. Blocks without an
   * explanation are skipped. Nested depth is recomputed among explained
   * extents only.
   */
  blocks: readonly RenderBlock[];
  /** Margin text keyed by `Block.path` or `BlockExtent.id`. */
  explanations: ExplanationMap;
  /**
   * Editor pane width in CSS pixels. The public API cannot measure this
   * (microsoft/vscode#211579). Defaults to the 830px notes mock.
   */
  editorWidthPx?: number;
  characterWidthPx?: number;
  gutterPx?: number;
  rightPadPx?: number;
  /** Override the measured longest line (tests / notes-table fixtures). */
  longestLineChars?: number;
  /**
   * `loading` draws dotted brackets and skeleton bars (#14). Default `fresh`.
   * Cached / already-fresh blocks in a mixed file are an Open question;
   * Explain shows loading for the in-flight request as a whole.
   */
  visual?: SpikeVisual;
  /**
   * Paths whose content changed after they were explained. Those blocks
   * dim independently; siblings stay fresh. Typing never calls a provider.
   */
  staleBlockIds?: readonly string[];
  /** Label width in px. Defaults to the `sidenote.labelWidth` setting. */
  labelWidthPx?: number;
}

export interface RenderDecorationsResult {
  stage: LayoutStage;
  nestedLanes: boolean;
  decorationCount: number;
  activeBlockId: string | undefined;
  explainedCount: number;
  spacePx: number;
  nestedFullNeedPx: number;
  labelMaxLines: 0 | 1 | 2;
  /** Cached hover markdown keyed by block id / path. No provider calls. */
  hovers: Readonly<Record<string, string>>;
  visual: SpikeVisual;
  staleBlockIds: readonly string[];
}

interface MarginSession {
  input: RenderDecorationsInput;
}

let marginType: vscode.TextEditorDecorationType | undefined;
let washType: vscode.TextEditorDecorationType | undefined;
let inlayProvider: vscode.Disposable | undefined;
let rendererRegistered = false;
let redrawTimer: ReturnType<typeof setTimeout> | undefined;
let lastResult: RenderDecorationsResult | undefined;
const staleTimers = new Map<string, ReturnType<typeof setTimeout>>();

const sessions = new Map<string, MarginSession>();
const sharedSessions = new Map<string, RenderDecorationsInput>();

const REDRAW_DEBOUNCE_MS = 32;
const STALE_DEBOUNCE_MS = 48;

/**
 * Draw Layout A for explained blocks. Re-render on later caret / visible /
 * config events does not call an LLM or Explain.
 */
export function renderDecorations(
  editor: vscode.TextEditor,
  input: RenderDecorationsInput,
): RenderDecorationsResult {
  sessions.set(editor.document.uri.toString(), { input: { ...input } });
  return drawMargin(editor, combineShared(editor, input));
}

export function sharedMarginInput(uri: string): RenderDecorationsInput | undefined {
  return sharedSessions.get(uri);
}

export function setSharedMargin(editor: vscode.TextEditor, shared?: RenderDecorationsInput): void {
  const uri = editor.document.uri.toString();
  const previous = sharedSessions.get(uri);
  if (shared) {
    sharedSessions.set(uri, shared);
  } else {
    sharedSessions.delete(uri);
  }
  const local = sessions.get(uri)?.input;
  if (local || shared || previous) {
    drawMargin(editor, combineShared(editor, local ?? { blocks: [], explanations: {} }));
  }
}

function combineShared(editor: vscode.TextEditor, local: RenderDecorationsInput): RenderDecorationsInput {
  const shared = sharedMarginInput(editor.document.uri.toString());
  if (!shared || local.visual === 'loading') {
    return local;
  }
  const sharedExplanations = asExplanationMap(shared.explanations);
  return {
    ...local,
    blocks: shared.blocks,
    explanations: new Map([...asExplanationMap(local.explanations), ...sharedExplanations]),
    staleBlockIds: [
      ...(local.staleBlockIds ?? []).filter((id) => !sharedExplanations.has(id)),
      ...(shared.staleBlockIds ?? []),
    ],
  };
}

export function clearDecorations(editor?: vscode.TextEditor): void {
  const target = editor ?? vscode.window.activeTextEditor;
  if (target) {
    const uri = target.document.uri.toString();
    sessions.delete(uri);
    const shared = sharedSessions.get(uri);
    if (shared) {
      drawMargin(target, shared);
      return;
    }
    if (marginType) {
      target.setDecorations(marginType, []);
    }
    if (washType) {
      target.setDecorations(washType, []);
    }
  }
  lastResult = undefined;
}

export function lastMarginRender(): RenderDecorationsResult | undefined {
  return lastResult;
}

export function marginSessionInput(uri: string): RenderDecorationsInput | undefined {
  const session = sessions.get(uri);
  return session === undefined ? undefined : { ...session.input };
}

export function registerRenderer(context: vscode.ExtensionContext): void {
  if (rendererRegistered) {
    return;
  }
  rendererRegistered = true;
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((event) => {
      scheduleRedraw(event.textEditor);
    }),
    vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
      scheduleRedraw(event.textEditor);
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        scheduleRedraw(editor);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${CONFIG_SECTION}.maxNestingDepth`)) {
        // Re-find blocks so deeper sidenotes appear or disappear right away.
        for (const editor of vscode.window.visibleTextEditors) {
          void refreshStaleDecorations(editor.document);
        }
        return;
      }
      if (
        !event.affectsConfiguration('editor.fontSize') &&
        !event.affectsConfiguration('editor.fontFamily') &&
        !event.affectsConfiguration('editor.lineHeight') &&
        !event.affectsConfiguration('editor.tabSize') &&
        !event.affectsConfiguration(`${CONFIG_SECTION}.labelWidth`)
      ) {
        return;
      }
      for (const editor of vscode.window.visibleTextEditors) {
        scheduleRedraw(editor);
      }
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      scheduleStaleRefresh(event.document);
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      sharedSessions.delete(document.uri.toString());
    }),
    {
      dispose() {
        if (redrawTimer !== undefined) {
          clearTimeout(redrawTimer);
          redrawTimer = undefined;
        }
        for (const timer of staleTimers.values()) {
          clearTimeout(timer);
        }
        staleTimers.clear();
        sharedSessions.clear();
        rendererRegistered = false;
      },
    },
  );
}

export function clearSpikeDecorations(editor?: vscode.TextEditor): void {
  inlayProvider?.dispose();
  inlayProvider = undefined;
  if (!editor) {
    return;
  }
  if (marginType) {
    editor.setDecorations(marginType, []);
  }
  if (washType) {
    editor.setDecorations(washType, []);
  }
}

export function applySvgDecorations(
  editor: vscode.TextEditor,
  layout: SpikeLayoutResult,
  blocks: readonly LocatedSpikeBlock[],
  visual: SpikeVisual,
  characterWidthPx: number,
  lineHeightPx: number,
  activeBlockId: string | undefined,
  tabSize: number,
): number {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  return applyMarginSvg(
    editor,
    layout,
    visual,
    characterWidthPx,
    lineHeightPx,
    activeBlockId,
    tabSize,
    (blockId) => {
      const hoverBlock = byId.get(blockId);
      if (!hoverBlock) {
        return undefined;
      }
      return decorationHover(hoverBlock, layout.stage !== 'bracket-only');
    },
  );
}

export function applyUnicodeDecorations(
  editor: vscode.TextEditor,
  layout: SpikeLayoutResult,
  blocks: readonly LocatedSpikeBlock[],
  characterWidthPx: number,
  lineHeightPx: number,
  tabSize: number,
): number {
  ensureTypes();
  clearInlays();

  const lineChars = charsFor(editor.document, tabSize);
  const models = planLineDrawings(
    layout,
    lineChars,
    characterWidthPx,
    lineHeightPx,
    'fresh',
    undefined,
  );
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const options: vscode.DecorationOptions[] = models.map((model) => {
    const hoverBlock = model.hoverBlockId ? byId.get(model.hoverBlockId) : undefined;
    return {
      range: endOfLineRange(editor.document, model.line),
      hoverMessage: hoverBlock
        ? decorationHover(hoverBlock, layout.stage !== 'bracket-only')
        : undefined,
      renderOptions: {
        after: {
          contentText: buildLineUnicode(model, characterWidthPx, layout.stage !== 'bracket-only'),
          color: '#707070',
          fontStyle: 'italic',
          margin: '0 0 0 10px',
        },
      },
    };
  });

  editor.setDecorations(marginType!, options);
  if (washType) {
    editor.setDecorations(washType, []);
  }
  return options.length;
}

export function applyInlayHints(
  editor: vscode.TextEditor,
  blocks: readonly LocatedSpikeBlock[],
): number {
  ensureTypes();
  if (marginType) {
    editor.setDecorations(marginType, []);
  }
  if (washType) {
    editor.setDecorations(washType, []);
  }
  clearInlays();

  const uri = editor.document.uri.toString();
  inlayProvider = vscode.languages.registerInlayHintsProvider(
    { scheme: editor.document.uri.scheme },
    {
      provideInlayHints(document) {
        if (document.uri.toString() !== uri) {
          return [];
        }
        return blocks.map((block) => {
          const line = document.lineAt(block.startLine);
          const hint = new vscode.InlayHint(
            new vscode.Position(block.startLine, line.text.length),
            ` ${block.label}`,
            vscode.InlayHintKind.Type,
          );
          hint.paddingLeft = true;
          hint.tooltip = block.detail;
          return hint;
        });
      },
    },
  );
  return blocks.length;
}

export function blocksFromDocument(
  document: vscode.TextDocument,
  tabSize: number,
): LocatedSpikeBlock[] {
  return locateSpikeBlocks(document.getText(), undefined, tabSize);
}

function drawMargin(editor: vscode.TextEditor, input: RenderDecorationsInput): RenderDecorationsResult {
  const tabSize = numericTabSize(editor);
  const metrics = editorMetrics(editor, tabSize);
  const characterWidthPx = input.characterWidthPx ?? metrics.characterWidthPx;
  const lineChars = metrics.lineChars;
  const longestLineChars =
    input.longestLineChars ?? Math.max(1, ...lineChars, 0);
  const editorWidthPx =
    input.editorWidthPx ??
    assumedEditorWidthPx({
      longestLineChars,
      characterWidthPx,
      gutterPx: input.gutterPx,
      rightPadPx: input.rightPadPx,
    });

  const layout = layoutMargin({
    editorWidthPx,
    characterWidthPx,
    longestLineChars,
    gutterPx: input.gutterPx,
    rightPadPx: input.rightPadPx,
    labelWidthPx: input.labelWidthPx ?? configuredLabelWidthPx(),
    lineCharCounts: lineChars,
    blocks: input.blocks,
    explanations: asExplanationMap(input.explanations),
  });

  const visual = input.visual ?? 'fresh';
  const staleIds = new Set(visual === 'loading' ? [] : (input.staleBlockIds ?? []));
  const labelled =
    visual === 'loading'
      ? withLoadingLabels(layout)
      : staleIds.size > 0
        ? withStaleVisuals(layout, staleIds)
        : layout;
  const caretLine = editor.selection?.active?.line ?? 0;
  const activeBlockId =
    visual === 'loading'
      ? undefined
      : innermostBlockId(
          labelled.blocks.filter((block) => block.visual !== 'stale'),
          caretLine,
        );
  const showActions = visual !== 'loading' && labelled.stage !== 'bracket-only';
  const hovers =
    visual === 'loading' ? {} : hoverMarkdownByBlock(labelled.blocks, showActions, staleIds);
  const decorationCount = applyMarginSvg(
    editor,
    labelled,
    visual,
    characterWidthPx,
    metrics.lineHeightPx,
    activeBlockId,
    tabSize,
    visual === 'loading'
      ? undefined
      : (blockId) => {
          const markdown = hovers[blockId];
          if (markdown === undefined) {
            return undefined;
          }
          return hoverMarkdownString(markdown, hoverCommandsFor(blockId, showActions, staleIds));
        },
  );

  lastResult = {
    stage: labelled.stage,
    nestedLanes: labelled.nestedLanes,
    decorationCount,
    activeBlockId,
    explainedCount: labelled.blocks.length,
    spacePx: labelled.spacePx,
    nestedFullNeedPx: labelled.nestedFullNeedPx,
    labelMaxLines: labelled.labelMaxLines,
    hovers,
    visual,
    staleBlockIds: [...staleIds],
  };
  return lastResult;
}

function withStaleVisuals(layout: MarginLayout, staleIds: ReadonlySet<string>): MarginLayout {
  return {
    ...layout,
    blocks: layout.blocks.map((block) => ({
      ...block,
      visual: staleIds.has(block.id) ? 'stale' : 'fresh',
    })),
  };
}

/** Two skeleton bars in Full, one in Truncate, none in Bracket-only. */
function withLoadingLabels(layout: MarginLayout): MarginLayout {
  const lines: string[] =
    layout.labelMaxLines === 2 ? ['', ''] : layout.labelMaxLines === 1 ? [''] : [];
  return {
    ...layout,
    // Only the lines layoutMargin placed for this block, so skeleton bars
    // never land on a line another label uses.
    blocks: layout.blocks.map((block) => ({
      ...block,
      labelLines: lines.slice(0, block.labelLines.length),
    })),
  };
}

function applyMarginSvg(
  editor: vscode.TextEditor,
  layout: MarginLayout | SpikeLayoutResult,
  visual: SpikeVisual,
  characterWidthPx: number,
  lineHeightPx: number,
  activeBlockId: string | undefined,
  tabSize: number,
  hoverFor?: (blockId: string) => vscode.MarkdownString | undefined,
): number {
  ensureTypes();
  clearInlays();

  const lineChars = charsFor(editor.document, tabSize);
  const models = planLineDrawings(
    layout,
    lineChars,
    characterWidthPx,
    lineHeightPx,
    visual,
    activeBlockId,
  );

  const options: vscode.DecorationOptions[] = models.map((model) => {
    const svg = buildLineSvg(model, activeBlockId);
    const hover = model.hoverBlockId && hoverFor ? hoverFor(model.hoverBlockId) : undefined;
    return {
      range: endOfLineRange(editor.document, model.line),
      hoverMessage: hover,
      renderOptions: {
        after: lineSliceCss(model, svgDataUri(svg)),
      },
    };
  });

  editor.setDecorations(marginType!, options);
  applyWash(editor, layout, activeBlockId);
  return options.length;
}

function scheduleRedraw(editor: vscode.TextEditor): void {
  const uri = editor.document.uri.toString();
  if ((!sessions.has(uri) && !sharedSessions.has(uri)) || staleTimers.has(uri)) {
    return;
  }
  if (redrawTimer !== undefined) {
    clearTimeout(redrawTimer);
  }
  redrawTimer = setTimeout(() => {
    redrawTimer = undefined;
    const key = editor.document.uri.toString();
    const input = sessions.get(key)?.input ?? sharedSessions.get(key);
    if (!input) {
      return;
    }
    drawMargin(editor, combineShared(editor, input));
  }, REDRAW_DEBOUNCE_MS);
}

function scheduleStaleRefresh(document: vscode.TextDocument): void {
  const uri = document.uri.toString();
  if (!sessions.has(uri)) {
    return;
  }
  const previous = staleTimers.get(uri);
  if (previous !== undefined) {
    clearTimeout(previous);
  }
  staleTimers.set(
    uri,
    setTimeout(() => {
      staleTimers.delete(uri);
      void refreshStaleDecorations(document);
    }, STALE_DEBOUNCE_MS),
  );
}

/**
 * Re-hash explained blocks after an edit and dim the ones whose source
 * changed. Never calls a provider. Exported for unit tests.
 */
export async function refreshStaleDecorations(document: vscode.TextDocument): Promise<void> {
  const uri = document.uri.toString();
  const session = sessions.get(uri);
  if (!session || session.input.visual === 'loading' || isExplaining(uri)) {
    return;
  }
  const editor = editorFor(uri);
  if (!editor) {
    return;
  }

  const blocks = await findBlocks(document, {
    executeCommand: (command, ...rest) => vscode.commands.executeCommand(command, ...rest),
    maxDepth: configuredMaxNestingDepth(),
  });
  const hashes = hashesFor(blocks, uri);
  reconcileHashes(uri, hashes);

  const kept: Record<string, BlockExplanation> = {};
  for (const [id, explanation] of asExplanationMap(session.input.explanations)) {
    if (hashes.has(id)) {
      kept[id] = explanation;
    }
  }

  renderDecorations(editor, {
    ...session.input,
    blocks,
    explanations: kept,
    visual: 'fresh',
    staleBlockIds: staleBlockIds(uri),
  });
}

function hashesFor(blocks: readonly Block[], fileKey: string): Map<string, string> {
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

function editorFor(uri: string): vscode.TextEditor | undefined {
  return (
    vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === uri) ??
    (vscode.window.activeTextEditor?.document.uri.toString() === uri
      ? vscode.window.activeTextEditor
      : undefined)
  );
}

function ensureTypes(): void {
  marginType ??= vscode.window.createTextEditorDecorationType({
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  washType ??= vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: 'rgba(255, 255, 255, 0.02)',
  });
}

function applyWash(
  editor: vscode.TextEditor,
  layout: { blocks: readonly { id?: string; startLine: number; endLine: number }[] },
  activeBlockId: string | undefined,
): void {
  if (!washType) {
    return;
  }
  const active = layout.blocks.find((block) => block.id === activeBlockId);
  if (!active) {
    editor.setDecorations(washType, []);
    return;
  }
  editor.setDecorations(washType, [
    {
      range: new vscode.Range(active.startLine, 0, active.endLine, Number.MAX_SAFE_INTEGER),
    },
  ]);
}

function hoverMarkdownByBlock(
  blocks: readonly { id: string; description: string; detail: string }[],
  showActions: boolean,
  staleIds: ReadonlySet<string>,
): Record<string, string> {
  const hovers: Record<string, string> = {};
  for (const block of blocks) {
    hovers[block.id] = buildHoverMarkdown({
      label: block.description,
      detail: block.detail,
      showActions,
      blockId: block.id,
      stale: staleIds.has(block.id),
    });
  }
  return hovers;
}

function decorationHover(
  block: LocatedSpikeBlock,
  showActions: boolean,
): vscode.MarkdownString {
  return hoverMarkdownString(
    buildHoverMarkdown({
      label: block.label,
      detail: block.detail,
      showActions,
      blockId: block.id,
    }),
    showActions ? [COPY_COMMAND, REGENERATE_COMMAND] : [],
  );
}

function hoverCommandsFor(
  blockId: string,
  showActions: boolean,
  staleIds: ReadonlySet<string>,
): readonly string[] {
  if (staleIds.has(blockId)) {
    return [REGENERATE_COMMAND];
  }
  return showActions ? [COPY_COMMAND, REGENERATE_COMMAND] : [];
}

function hoverMarkdownString(
  markdown: string,
  enabledCommands: readonly string[],
): vscode.MarkdownString {
  const md = new vscode.MarkdownString(markdown, true);
  md.isTrusted = enabledCommands.length > 0 ? { enabledCommands: [...enabledCommands] } : false;
  return md;
}

function endOfLineRange(document: vscode.TextDocument, line: number): vscode.Range {
  const textLine = document.lineAt(line);
  const end = textLine.range.end;
  if (end.character === 0) {
    return new vscode.Range(end, end);
  }
  return new vscode.Range(end.translate(0, -1), end);
}

function charsFor(document: vscode.TextDocument, tabSize: number): number[] {
  const counts: number[] = [];
  for (let line = 0; line < document.lineCount; line++) {
    counts.push(visibleCharCount(document.lineAt(line).text, tabSize));
  }
  return counts;
}

function editorMetrics(
  editor: vscode.TextEditor,
  tabSize: number,
): {
  fontSize: number;
  lineHeightPx: number;
  characterWidthPx: number;
  lineChars: number[];
} {
  const config = vscode.workspace.getConfiguration('editor', editor.document);
  const fontSize = config.get<number>('fontSize', 14);
  const lineHeightSetting = config.get<number>('lineHeight', 0);
  return {
    fontSize,
    lineHeightPx: editorLineHeightPx(fontSize, lineHeightSetting),
    characterWidthPx: estimatedCharWidthPx(fontSize),
    lineChars: charsFor(editor.document, tabSize),
  };
}

function configuredLabelWidthPx(): number {
  return parseLabelWidthPx(
    vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>('labelWidth', DEFAULT_LABEL_WIDTH_PX),
  );
}

function numericTabSize(editor: vscode.TextEditor): number {
  const tabSize = editor.options.tabSize;
  return typeof tabSize === 'number' && tabSize > 0 ? tabSize : 4;
}

function clearInlays(): void {
  inlayProvider?.dispose();
  inlayProvider = undefined;
}

function configuredMaxNestingDepth(): number {
  return parseMaxNestingDepth(vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>('maxNestingDepth'));
}
