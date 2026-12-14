import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Block, findBlocks, flattenBlocks } from '../src/blocks/findBlocks';
import { hashBlock } from '../src/blocks/hash';
import {
  canSendExplain,
  explainBlocks,
  selectBlocksForExplain,
} from '../src/explain';
import type { DescriptionCache } from '../src/llm/batch';
import type { BlockDescription } from '../src/llm/prompt';
import type { LlmProvider, LlmSendRequest } from '../src/llm/provider';
import { readExplanation } from '../src/render/margin';

const root = fileURLToPath(new URL('..', import.meta.url));
const FILE_KEY = 'file:///workspace/main.tf';

function loadFixture(...parts: string[]): string {
  return readFileSync(join(root, 'fixtures', ...parts), 'utf8');
}

async function loadBlocks(file: 'main.tf' | 'sg.tf'): Promise<Block[]> {
  const text = loadFixture('terraform', file);
  return findBlocks({ getText: () => text, languageId: 'terraform' }, { symbols: [] });
}

class MemoryCache implements DescriptionCache {
  readonly data = new Map<string, unknown>();
  writes = 0;

  lookup(hash: string): unknown {
    return this.data.get(hash);
  }

  write(hash: string, description: BlockDescription): void {
    this.writes += 1;
    this.data.set(hash, { label: description.label, detail: description.detail });
  }
}

type FakeProvider = LlmProvider & { calls: number; prompts: string[] };

function fakeProvider(): FakeProvider {
  const prompts: string[] = [];
  return {
    id: 'claude-code',
    calls: 0,
    prompts,
    async send(request: LlmSendRequest) {
      this.calls += 1;
      prompts.push(request.prompt);
      const marker = 'Blocks to explain:';
      const payload = JSON.parse(request.prompt.slice(request.prompt.indexOf(marker) + marker.length).trim()) as {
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

beforeEach(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('unexpected network call: tests must inject a fake provider');
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('selectBlocksForExplain', () => {
  it('keeps the whole forest for Explain this file', async () => {
    const blocks = await loadBlocks('main.tf');
    const selected = selectBlocksForExplain(blocks, 'file');
    expect(flattenBlocks(selected).map((block) => block.path)).toEqual([
      'variable.environments',
      'resource.aws_s3_bucket.deploys',
      'resource.aws_s3_bucket_ownership_controls.deploys',
    ]);
  });

  it('keeps only blocks that intersect the selection', async () => {
    const blocks = await loadBlocks('main.tf');
    const bucket = flattenBlocks(blocks).find((block) => block.path === 'resource.aws_s3_bucket.deploys');
    expect(bucket).toBeDefined();
    const selected = selectBlocksForExplain(blocks, 'selection', {
      startLine: bucket!.startLine + 1,
      endLine: bucket!.startLine + 1,
    });
    expect(selected.map((block) => block.path)).toEqual(['resource.aws_s3_bucket.deploys']);
  });

  it('keeps only the hovered path for one-block re-explain', async () => {
    const blocks = await loadBlocks('main.tf');
    const selected = selectBlocksForExplain(blocks, 'block', undefined, 'resource.aws_s3_bucket.deploys');
    expect(selected.map((block) => block.path)).toEqual(['resource.aws_s3_bucket.deploys']);
    expect(selected[0]?.children).toEqual([]);
  });

  it('includes a nested parent when the selection sits inside a child', async () => {
    const blocks = await loadBlocks('sg.tf');
    const ingress = flattenBlocks(blocks).find((block) =>
      block.path.endsWith('dynamic.ingress'),
    );
    expect(ingress).toBeDefined();
    const selected = selectBlocksForExplain(blocks, 'selection', {
      startLine: ingress!.startLine + 1,
      endLine: ingress!.startLine + 1,
    });
    expect(selected.map((block) => block.path).sort()).toEqual([
      'resource.aws_security_group.web',
      'resource.aws_security_group.web/dynamic.ingress',
    ]);
  });
});

describe('explainBlocks', () => {
  it('calls the provider once for cache misses and keys explanations by path', async () => {
    const blocks = await loadBlocks('main.tf');
    const cache = new MemoryCache();
    const provider = fakeProvider();

    const first = await explainBlocks({ blocks, fileKey: FILE_KEY, provider, cache });

    expect(provider.calls).toBe(1);
    expect(first.requested).toHaveLength(3);
    expect(first.accepted).toHaveLength(3);
    expect(first.cached).toHaveLength(0);
    expect(first.paths).toEqual([
      'variable.environments',
      'resource.aws_s3_bucket.deploys',
      'resource.aws_s3_bucket_ownership_controls.deploys',
    ]);
    expect(first.explanations['resource.aws_s3_bucket.deploys']).toEqual({
      label: 'Label for resource.aws_s3_bucket.deploys',
      detail: 'Detail for resource.aws_s3_bucket.deploys',
    });
    expect(cache.writes).toBe(3);

    const second = await explainBlocks({ blocks, fileKey: FILE_KEY, provider, cache });
    expect(provider.calls).toBe(1);
    expect(second.requested).toEqual([]);
    expect(second.accepted).toEqual([]);
    expect(second.cached).toHaveLength(3);
    expect(second.explanations['resource.aws_s3_bucket.deploys']?.label).toBe(
      'Label for resource.aws_s3_bucket.deploys',
    );
  });

  it('does not send cached blocks, including legacy summary-shaped entries', async () => {
    const blocks = await loadBlocks('main.tf');
    const cache = new MemoryCache();
    const provider = fakeProvider();
    const bucket = flattenBlocks(blocks).find((block) => block.path === 'resource.aws_s3_bucket.deploys');
    expect(bucket).toBeDefined();
    const hash = hashBlock({ ...bucket!, fileKey: FILE_KEY });
    cache.data.set(hash, { summary: 'Legacy bucket label.', detail: 'Legacy hover.' });

    const result = await explainBlocks({
      blocks: [{ ...bucket!, children: [] }],
      fileKey: FILE_KEY,
      provider,
      cache,
    });

    expect(provider.calls).toBe(0);
    expect(result.requested).toEqual([]);
    expect(result.explanations['resource.aws_s3_bucket.deploys']).toEqual({
      label: 'Legacy bucket label.',
      detail: 'Legacy hover.',
    });
  });
});

describe('canSendExplain', () => {
  it('allows Claude Code without a key and blocks key-based providers until one is stored', () => {
    expect(canSendExplain('openai-compatible', undefined)).toBe(true);
    expect(canSendExplain('claude-code', undefined)).toBe(true);
    expect(canSendExplain('openai', undefined)).toBe(false);
    expect(canSendExplain('openai', 'sk-test-key')).toBe(true);
    expect(canSendExplain('anthropic', '')).toBe(false);
  });
});

describe('readExplanation', () => {
  it('normalizes strings, label objects, and summary aliases', () => {
    expect(readExplanation('Creates the bucket.')).toEqual({
      label: 'Creates the bucket.',
      detail: '',
    });
    expect(readExplanation({ label: 'Creates the bucket.', detail: 'Private.' })).toEqual({
      label: 'Creates the bucket.',
      detail: 'Private.',
    });
    expect(readExplanation({ summary: 'Creates the bucket.', detail: 'Private.' })).toEqual({
      label: 'Creates the bucket.',
      detail: 'Private.',
    });
  });
});
