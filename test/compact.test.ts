import { describe, expect, it } from 'vitest';
import { compactRequest } from '../src/llm/compact';
import { describeUncachedBlocks, resolvePromptMode } from '../src/llm/batch';
import { losslessRequest } from '../src/llm/lossless';
import { JSON_OUTPUT_INSTRUCTION } from '../src/llm/provider';

const source = [
  'function secretOrder(secretQty: number) {',
  '  // secretComment',
  '  function secretSave(x: number) { return secretApi(x, "secretValue", 78945); }',
  '  if (secretQty > 0) return secretSave(secretQty);',
  '}',
].join('\n');
const root = { id: 'privateHash', source, path: 'privatePath', startLine: 0, endLine: 4, languageId: 'typescript' };
const child = { ...root, id: 'otherHash', startLine: 2, endLine: 2, path: 'privateChild' };

describe('compact prompt', () => {
  it('emits nested source once, resolves call references and restores whole aliases locally', () => {
    const request = compactRequest([root, child], source, 'typescript');
    expect(request.prompt).not.toMatch(/secret|private|78945|otherHash/);
    const graph = JSON.parse(request.prompt.split('\n').at(-1)!);
    expect(graph.ranges).toEqual([['B0', 1, 5], ['B1', 3, 3]]);
    expect(graph.code.filter((line: string) => line.startsWith('3 '))).toHaveLength(1);
    expect(request.restore(graph.calls.join(' '))).toBe('3>secretApi 4>secretSave');
    expect(request.ids.get('B1')).toBe(child.id);
    expect(request.information).toEqual({ aliasedIdentifiers: 9, maskedValues: 2, omittedComments: 1 });
  });
  it('masks JSX, regex and template text and distinguishes shadowed bindings', () => {
    const text = 'function leak(x:any){ {let x=/sensitivePattern/; x.test(`sensitive${1}`);} return <p>sensitive{x}</p>;}';
    const request = compactRequest([{ ...root, endLine: 0 }], text, 'typescriptreact');
    expect(request.prompt).not.toMatch(/sensitive|leak|Pattern/);
    const ids = new Set(request.prompt.match(/\bv\d+\b/g));
    expect([...ids].filter(id => request.restore(id) === 'x')).toHaveLength(2);
  });
  it('rejects unsupported or unparseable input before sending', () => {
    expect(() => compactRequest([root], source, 'python')).toThrow();
    expect(() => compactRequest([root], 'function (', 'typescript')).toThrow();
  });

  it('counts only comments intersecting the selected lines and skips comment-like literal text', () => {
    const text = [
      '// outside the block',
      '',
      '/** Doc comment */',
      'function example() {',
      '  return ["// string", /[/*]/, `/* template */`]; // trailing comment',
      '} // final comment',
      '',
      '// also outside',
    ].join('\n');
    const request = compactRequest([{ ...root, startLine: 2, endLine: 5 }], text, 'typescript');
    expect(request.information).toEqual({ aliasedIdentifiers: 1, maskedValues: 3, omittedComments: 3 });
  });

  it('shows how different return values can have the same compact prompt', () => {
    const [success, failure] = [200, 404].map(status => ({
      ...root, endLine: 0, source: `function response() { return ${status}; }`,
    }));
    expect(compactRequest([success], success.source, 'typescript').prompt)
      .toBe(compactRequest([failure], failure.source, 'typescript').prompt);
    expect(losslessRequest([success]).prompt).not.toBe(losslessRequest([failure]).prompt);
  });
  it('sends only the compact request, validates reply IDs, restores names and reuses the cache', async () => {
    const entries = new Map<string, unknown>();
    let calls = 0;
    const input = {
      blocks: [root], fileKey: 'compact-v1:fixture',
      promptOptions: { mode: 'compact' as const, text: source, language: 'typescript' },
      cache: { lookup: (id: string) => entries.get(id), write: (id: string, item: unknown) => { entries.set(id, item); } },
      provider: { id: 'openai' as const, async send({ prompt }: { prompt: string }) {
        calls++;
        expect(prompt).not.toContain('secret');
        const alias = prompt.match(/4>(v\d+)/)![1];
        return {text: JSON.stringify({blocks: [
          {id:'B0', label:'Calls ' + alias, detail:alias}, {id:'bad',label:'x',detail:'x'},
        ]})};
      }},
    };
    const first = await describeUncachedBlocks(input);
    expect(first.accepted[0].label).toBe('Calls secretSave');
    expect(first.rejected).toHaveLength(1);
    expect((await describeUncachedBlocks(input)).cached).toEqual(first.accepted);
    expect(calls).toBe(1);
  });

  it('includes the JSON-only instruction and normalizes prompt modes', () => {
    const request = compactRequest([root], source, 'typescript');
    expect(request.prompt.startsWith(JSON_OUTPUT_INSTRUCTION)).toBe(true);
    expect(resolvePromptMode('compact')).toBe('compact');
    expect(resolvePromptMode('lossless')).toBe('lossless');
    expect(resolvePromptMode('other')).toBe('source');
    expect(resolvePromptMode(undefined)).toBe('source');
  });
});
