import { flattenBlocks, type Block } from './blocks/findBlocks';
import { hashBlock } from './blocks/hash';
import { providerNeedsApiKey, type ProviderId } from './config';
import { describeUncachedBlocks, type DescriptionCache, type PromptOptions } from './llm/batch';
import type { BlockDescription } from './llm/prompt';
import { getProvider, type LlmProvider, type LlmProviderDeps } from './llm/provider';
import type { BlockExplanation } from './render/margin';

export type ExplainScope = 'file' | 'selection' | 'block';

/** Inclusive 0-based line range; a caret is `startLine === endLine`. */
export type LineRange = {
  startLine: number;
  endLine: number;
};

export type ExplainBlocksInput = {
  blocks: readonly Block[];
  fileKey: string;
  provider: LlmProvider;
  cache?: DescriptionCache;
  promptOptions?: PromptOptions;
  localDeclarations?: readonly string[];
  signal?: AbortSignal;
};

export type ExplainBlocksResult = {
  /** Margin text keyed by `Block.path` for `renderDecorations`. */
  explanations: Record<string, BlockExplanation>;
  requested: string[];
  cached: BlockDescription[];
  accepted: BlockDescription[];
  paths: string[];
};

let testProvider: LlmProvider | undefined;

/** Integration tests inject a fake so the Host never talks to a real LLM. */
export function setTestProvider(provider: LlmProvider | undefined): void {
  testProvider = provider;
}

export function resolveExplainProvider(deps?: LlmProviderDeps): LlmProvider {
  return testProvider ?? getProvider(deps);
}

export function canSendExplain(provider: ProviderId, apiKey: string | undefined): boolean {
  return !providerNeedsApiKey(provider) || (apiKey !== undefined && apiKey.length > 0);
}

/**
 * Explain selection keeps blocks whose line range overlaps the selection
 * (the narrower of the open questions on #13). A caret inside a block
 * counts. Nested ancestors that cover the selection are included; siblings
 * that do not overlap are not.
 */
export function selectBlocksForExplain(
  blocks: readonly Block[],
  scope: ExplainScope,
  selection?: LineRange,
  blockPath?: string,
): Block[] {
  if (scope === 'block') {
    if (blockPath === undefined || blockPath.length === 0) {
      return [];
    }
    const match = flattenBlocks(blocks).find((block) => block.path === blockPath);
    return match === undefined ? [] : [{ ...match, children: [] }];
  }

  if (scope === 'file' || selection === undefined) {
    return [...blocks];
  }

  const start = Math.min(selection.startLine, selection.endLine);
  const end = Math.max(selection.startLine, selection.endLine);
  return flattenBlocks(blocks)
    .filter((block) => block.startLine <= end && block.endLine >= start)
    .map((block) => ({ ...block, children: [] }));
}

/**
 * Hash → cache lookup → one batched provider call for misses → cache write.
 * Does not render and does not run unless a caller (Explain) invokes it.
 */
export async function explainBlocks(input: ExplainBlocksInput): Promise<ExplainBlocksResult> {
  const result = await describeUncachedBlocks({
    blocks: input.blocks,
    provider: input.provider,
    cache: input.cache,
    fileKey: input.fileKey,
    signal: input.signal,
    promptOptions: input.promptOptions,
    localDeclarations: input.localDeclarations,
  });

  const byHash = new Map<string, BlockExplanation>();
  for (const description of [...result.cached, ...result.accepted]) {
    if (description.label.trim().length === 0) {
      continue;
    }
    byHash.set(description.id, { label: description.label, detail: description.detail });
  }

  const explanations: Record<string, BlockExplanation> = {};
  const paths: string[] = [];
  for (const block of flattenBlocks(input.blocks)) {
    const hash = hashBlock({
      source: block.source,
      languageId: block.languageId,
      path: block.path,
      fileKey: input.fileKey,
    });
    const description = byHash.get(hash);
    if (description === undefined) {
      continue;
    }
    explanations[block.path] = description;
    paths.push(block.path);
  }

  return {
    explanations,
    requested: result.requested,
    cached: result.cached,
    accepted: result.accepted,
    paths,
  };
}
