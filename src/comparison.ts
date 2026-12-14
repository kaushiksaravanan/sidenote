import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import * as vscode from 'vscode';
import { findBlocks, flattenBlocks } from './blocks/findBlocks';
import { getConfig } from './config';
import { toPromptBlock } from './llm/batch';
import { losslessRequest } from './llm/lossless';
import { buildPrompt, type PromptBlock } from './llm/prompt';

const preservedInformation = [
  'Identifier spellings: Preserved',
  'Literal text and values: Preserved',
  'Comments: Preserved',
  'Whitespace: Preserved',
];

export function registerPromptComparison(context: vscode.ExtensionContext): void {
  const pages = new Map<string, string>();
  const scheme = 'sidenote-prompt';
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: uri => pages.get(uri.toString()) ?? '',
    }),
    vscode.workspace.onDidCloseTextDocument(doc => pages.delete(doc.uri.toString())),
    vscode.commands.registerCommand('sidenote.comparePrompts', async () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc) {
        void vscode.window.showInformationMessage('Open a source file to compare prompts.');
        return;
      }
      try {
        const compact = vscode.workspace.getConfiguration('sidenote', doc.uri).get('promptMode') === 'compact';
        const version = doc.version;
        const blocks = flattenBlocks(await findBlocks(doc, {
          executeCommand: (cmd, ...args) => vscode.commands.executeCommand(cmd, ...args),
          maxDepth: getConfig().maxNestingDepth,
        })).map(block => toPromptBlock(block, doc.uri.toString()));
        if (doc.version !== version || !blocks.length) {
          throw new Error('No stable code blocks available. Try again after the language service is ready.');
        }
        const full = buildPrompt(blocks);
        const comparison = compact
          ? await previewCompact(blocks, doc)
          : previewLossless(blocks);
        const sourceView = blocks.map(block => block.path + '\n' + block.source).join('\n\n');
        const { countTokens } = await import('gpt-tokenizer/encoding/o200k_base');
        const count = (text: string) => countTokens(text, { disallowedSpecial: new Set() });
        const fullCount = count(full);
        const comparisonCount = count(comparison.prompt);
        const run = randomUUID();
        const makePage = (label: string, body: string, tokens: number, preview: string, information: string[]) => {
          const uri = vscode.Uri.from({ scheme, path: '/' + run + '/' + label });
          const packed = deflateRawSync(body);
          pages.set(uri.toString(), [
            label + ' | ' + tokens + ' input tokens (o200k_base, empty cache)',
            'UTF-8: ' + Buffer.byteLength(body) + ' bytes | DEFLATE: ' + packed.length + ' bytes',
            'DEFLATE encoded as Base64 text: ' + count(packed.toString('base64')) + ' tokens (measurement only)',
            'Prompt body only. Provider wrappers and generated output are excluded.',
            '', 'Information visible in this prompt', ...information, '', preview, '', 'Exact prompt', body,
          ].join('\n'));
          return uri;
        };
        const left = makePage('Source', full, fullCount, sourceView, [
          `Exact block text: ${blocks.length}/${blocks.length} blocks recoverable`,
          ...preservedInformation,
        ]);
        const right = makePage(
          comparison.label, comparison.prompt, comparisonCount, comparison.preview, comparison.information,
        );
        try {
          await vscode.commands.executeCommand('vscode.diff', left, right,
            'Source ' + fullCount + ' / ' + comparison.label + ' ' + comparisonCount + ' input tokens');
          return { sourceTokens: fullCount, comparisonTokens: comparisonCount, mode: comparison.label };
        } catch (error) {
          pages.delete(left.toString());
          pages.delete(right.toString());
          throw error;
        }
      } catch (error) {
        void vscode.window.showWarningMessage(error instanceof Error ? error.message : 'Could not compare prompts.');
      }
    }),
  );
}

function previewLossless(blocks: readonly PromptBlock[]) {
  const { prompt, payload } = losslessRequest(blocks);
  const chunkLines = payload.chunks.map(text => text.split('\n'));
  const exact = payload.blocks.filter(({ span: [chunk, start, count] }, index) =>
    chunkLines[chunk].slice(start, start + count).join('\n') === blocks[index].source,
  ).length;
  const spans = payload.blocks.map(({ id, path, span: [chunk, start, count] }) =>
    `${id} ${path} · Chunk ${chunk}, lines ${start + 1}–${start + count}`,
  );
  return {
    label: 'Lossless',
    prompt,
    information: [
      `Exact block text: ${exact}/${blocks.length} blocks recovered`,
      ...(exact === blocks.length ? preservedInformation : ['Some decoded blocks differ from their original text.']),
    ],
    preview: [...spans, '', ...payload.chunks.map((text, i) => `Chunk ${i}\n${text}`)].join('\n\n'),
  };
}

async function previewCompact(blocks: readonly PromptBlock[], doc: vscode.TextDocument) {
  const { supportsCompact, compactRequest } = await import('./llm/compact.js');
  if (!supportsCompact(doc.languageId)) {
    throw new Error('Compact mode supports JavaScript, TypeScript, JSX and TSX. Choose lossless for other languages.');
  }
  const { prompt, graph, information } = compactRequest(blocks, doc.getText(), doc.languageId);
  return {
    label: 'Compact',
    prompt,
    information: [
      'Exact block text: Lossy representation',
      `Identifier spellings: ${information.aliasedIdentifiers} occurrences replaced with aliases`,
      `Literal text and values: ${information.maskedValues} occurrences masked`,
      `Comments: ${information.omittedComments} omitted`,
      'Whitespace: Normalized',
      `Call sites listed: ${graph.calls.length}`,
      'Counts use unique source lines where blocks overlap.',
    ],
    preview: [graph.ranges.map(range => range.join(' ')).join('\n'), graph.code.join('\n'),
      'Call edges\n' + graph.calls.join('\n')].join('\n\n'),
  };
}
