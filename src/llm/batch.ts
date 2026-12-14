import { hashBlock } from '../blocks/hash';
import { lookup as storeLookup, write as storeWrite } from '../cache/store';
import type { ProviderId } from '../config';
import { losslessRequest } from './lossless';
import {
  buildPrompt,
  parseBlockResponse,
  type BlockDescription,
  type ParsedBlockResponse,
  type PromptBlock,
} from './prompt';
import type { LlmProvider } from './provider';

/**
 * Minimal block shape for a batch request. Compatible with `Block` from
 * `findBlocks` (including nested `children`) without importing that module.
 */
export type DescribeBlock = {
  startLine?: number;
  endLine?: number;
  source: string;
  languageId: string;
  path: string;
  kind?: string;
  name?: string;
  children?: readonly DescribeBlock[];
};

/**
 * Cache used by the batch send path. Matches `src/cache/store.ts` (`lookup` /
 * `write`) so #8 can land independently. Missing keys must return empty
 * (`undefined` / `null`), not throw.
 */
export type DescriptionCache = {
  lookup(hash: string): unknown;
  write(hash: string, description: BlockDescription): void | Promise<void>;
};

export type PromptMode = 'source' | 'lossless' | 'compact';

export type PromptOptions =
  | { mode: 'source' | 'lossless' }
  | { mode: 'compact'; text: string; language: string };

export type DescribeUncachedBlocksInput = {
  blocks: readonly DescribeBlock[];
  provider: LlmProvider;
  /**
   * Workspace-scoped description cache. Defaults to `src/cache/store.ts`.
   * Tests inject a fake; #8 owns persistence.
   */
  cache?: DescriptionCache;
  /**
   * Document identity mixed into `hashBlock` so identical source in two files
   * does not share a cache entry. Omit for content identity only.
   */
  fileKey?: string;
  promptOptions?: PromptOptions;
  /** Supporting declarations from the same file. Compact mode keeps these local. */
  localDeclarations?: readonly string[];
  signal?: AbortSignal;
};

export type DescribeUncachedBlocksResult = ParsedBlockResponse & {
  /** Hashes sent to the provider (cache misses). Empty when no call was made. */
  requested: string[];
  /** Valid descriptions already in the cache; not resent. */
  cached: BlockDescription[];
  /** Provider id used for this call, when a call was made. */
  provider: ProviderId | undefined;
};

export function resolvePromptMode(value: unknown): PromptMode {
  return value === 'compact' || value === 'lossless' ? value : 'source';
}

export function descriptionCacheKey(hash: string, mode: PromptMode): string {
  return mode === 'source' ? hash : mode + '-v1:' + hash;
}

const defaultCache: DescriptionCache = {
  lookup: (hash) => storeLookup(hash),
  write: (hash, description) =>
    storeWrite(hash, { label: description.label, detail: description.detail }),
};

/**
 * For one file, send every cache miss in a single `LlmProvider.send` call.
 * Hits are not resent. Valid JSON entries are written to the cache by hash.
 * Malformed entries, unknown ids, and extra prose are not cached.
 *
 * Does not call the provider on its own — callers (#13) invoke this from
 * Explain this file / Explain selection. Opening a file does not run this.
 */
export async function describeUncachedBlocks(
  input: DescribeUncachedBlocksInput,
): Promise<DescribeUncachedBlocksResult> {
  const cache = input.cache ?? defaultCache;
  const options = input.promptOptions;
  const mode = options?.mode ?? 'source';
  const flat = flattenBlocks(input.blocks);
  const hashed = flat.map((block) => toPromptBlock(block, input.fileKey));

  const cached: BlockDescription[] = [];
  const misses: PromptBlock[] = [];

  for (const block of hashed) {
    const hit = cache.lookup(descriptionCacheKey(block.id, mode));
    if (isCacheHit(hit)) {
      cached.push(cachedDescription(block.id, hit));
      continue;
    }
    misses.push(block);
  }

  if (misses.length === 0) {
    return {
      requested: [],
      cached,
      accepted: [],
      rejected: [],
      provider: undefined,
    };
  }

  const compact = options?.mode === 'compact'
    ? (await import('./compact.js')).compactRequest(misses, options.text, options.language)
    : undefined;
  const request = mode === 'lossless' ? losslessRequest(misses) : compact;
  let prompt = request?.prompt ?? buildPrompt(misses);
  if (mode !== 'compact' && input.localDeclarations?.length) {
    prompt += '\n\nRelated declarations from this file for context only. Return notes only for the requested blocks.\n'
      + JSON.stringify(input.localDeclarations);
  }
  const result = await input.provider.send({ prompt, signal: input.signal });
  const requestedIds = new Set(misses.map((block) => block.id));
  const parsed = parseBlockResponse(result.text, request ? new Set(request.ids.keys()) : requestedIds, input.provider.id);
  if (request) {
    parsed.accepted = parsed.accepted.map(({ id, label, detail }) => ({
      id: request.ids.get(id)!,
      label: compact?.restore(label) ?? label,
      detail: compact?.restore(detail) ?? detail,
    }));
  }

  for (const description of parsed.accepted) {
    await cache.write(descriptionCacheKey(description.id, mode), description);
  }

  return {
    requested: misses.map((block) => block.id),
    cached,
    accepted: parsed.accepted,
    rejected: parsed.rejected,
    provider: input.provider.id,
  };
}

function flattenBlocks(blocks: readonly DescribeBlock[]): DescribeBlock[] {
  const out: DescribeBlock[] = [];
  const walk = (block: DescribeBlock): void => {
    out.push(block);
    for (const child of block.children ?? []) {
      walk(child);
    }
  };
  for (const block of blocks) {
    walk(block);
  }
  return out;
}

export function toPromptBlock(block: DescribeBlock, fileKey: string | undefined): PromptBlock {
  return {
    id: hashBlock({
      source: block.source,
      languageId: block.languageId,
      path: block.path,
      fileKey,
    }),
    startLine: block.startLine,
    endLine: block.endLine,
    path: block.path,
    kind: block.kind,
    languageId: block.languageId,
    source: block.source,
  };
}

function isCacheHit(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function cachedDescription(id: string, value: unknown): BlockDescription {
  const parsed = readCached(id, value);
  return parsed ?? { id, label: '', detail: '' };
}

function readCached(id: string, value: unknown): BlockDescription | undefined {
  if (typeof value !== 'object' || value === null) {
    return typeof value === 'string' && value.trim().length > 0
      ? { id, label: value.trim(), detail: '' }
      : undefined;
  }

  const record = value as Record<string, unknown>;
  const label =
    typeof record.label === 'string'
      ? record.label.trim()
      : typeof record.summary === 'string'
        ? record.summary.trim()
        : '';
  const detail = typeof record.detail === 'string' ? record.detail.trim() : '';
  if (label.length === 0) {
    return undefined;
  }
  return { id, label, detail };
}
