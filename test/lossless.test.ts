import { describe, expect, it } from 'vitest';
import { describeUncachedBlocks, toPromptBlock } from '../src/llm/batch';
import { losslessRequest } from '../src/llm/lossless';

describe('lossless prompt', () => {
  it('recovers every original block, including overlaps and conflicting or missing ranges', () => {
    const blocks = [
      { source: '  return "café";\r\n}', startLine: 11, endLine: 12 },
      { source: 'function café() {\r\n  return "café";\r\n}', startLine: 10, endLine: 12 },
      { source: '}\n// tail\n', startLine: 12, endLine: 14 },
      { source: 'conflicting line', startLine: 11, endLine: 11 },
      { source: '  no range\n' },
      { source: '' },
    ].map((block, index) => ({ ...block, id: 'hash' + index, path: 'name' + index }));

    const request = losslessRequest(blocks);
    const data: typeof request.payload = JSON.parse(request.prompt.split('\n').at(-1)!);
    expect(data.chunks).toHaveLength(4);
    expect(data.chunks[0]).toBe('function café() {\r\n  return "café";\r\n}\n// tail\n');
    expect(data.blocks.map(({ id, path, span: [chunk, start, count] }) => ({
      id: request.ids.get(id),
      path,
      source: data.chunks[chunk].split('\n').slice(start, start + count).join('\n'),
    }))).toEqual(blocks.map(({ id, path, source }) => ({ id, path, source })));
  });

  it('maps reply IDs to existing block hashes and caches separately from source mode', async () => {
    const block = { path: 'example', source: 'def example():\n    return 1', languageId: 'python' };
    const id = toPromptBlock(block, undefined).id;
    const entries = new Map<string, unknown>([[id, { label: 'Source label', detail: '' }]]);
    let calls = 0;
    const input = {
      blocks: [block],
      promptOptions: { mode: 'lossless' as const },
      cache: {
        lookup: (key: string) => entries.get(key),
        write: (key: string, value: unknown) => { entries.set(key, value); },
      },
      provider: { id: 'openai' as const, async send({ prompt }: { prompt: string }) {
        calls++;
        expect(prompt).toContain('"chunks"');
        expect(prompt).not.toContain(id);
        return { text: JSON.stringify({ blocks: [{ id: 'B0', label: 'Returns one', detail: 'Python' }] }) };
      } },
    };
    const first = await describeUncachedBlocks(input);
    expect(first.accepted).toEqual([{ id, label: 'Returns one', detail: 'Python' }]);
    expect((await describeUncachedBlocks(input)).cached).toEqual(first.accepted);
    expect((await describeUncachedBlocks({ ...input, promptOptions: { mode: 'source' } })).cached[0].label)
      .toBe('Source label');
    expect(calls).toBe(1);
  });
});
