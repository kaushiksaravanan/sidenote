import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Block } from '../src/blocks/types';
import { fingerprintBlocks } from '../src/shared/dependencies';
import { readSharedNotes, SHARED_NOTES_FILE, writeSharedFile } from '../src/shared/store';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'sidenote-shared-test-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function block(path: string, source: string, line: number): Block {
  return { path, source, startLine: line, endLine: line, languageId: 'typescript',
    name: path, kind: 'function', depth: 0, children: [] };
}

describe('shared note fingerprints', () => {
  it('invalidates changed dependencies, including transitive references, while preserving unrelated fingerprints', async () => {
    const file = join(root, 'app.ts');
    const dependency = join(root, 'limits.ts');
    const source = [
      'import { readLimit, another } from "./limits";',
      'const extra = 4;',
      'export function viaHelper() { return readLimit() + extra; }',
      'export function readOther() { return another; }',
    ];
    const blocks = [block('viaHelper', source[2]!, 2), block('readOther', source[3]!, 3)];
    const firstDependency = 'const max = 10;\nexport function readLimit() { return max; }\nexport const another = 25;\n';
    await writeFile(dependency, firstDependency);
    const analyze = () => fingerprintBlocks(root, file, source.join('\n'), blocks);
    const first = analyze();
    expect(first.get('viaHelper')?.localDeclarations).toContain('extra = 4');
    expect(first.get('viaHelper')?.localDeclarations.join(' ')).not.toContain('max = 10');

    await writeFile(dependency, firstDependency.replace('10', '15'));
    const changed = analyze();
    expect(changed.get('viaHelper')?.hash).not.toBe(first.get('viaHelper')?.hash);
    expect(changed.get('readOther')?.hash).toBe(first.get('readOther')?.hash);

    source[1] = 'const extra = 9;';
    const changedLocal = analyze();
    expect(changedLocal.get('viaHelper')?.hash).not.toBe(changed.get('viaHelper')?.hash);
    expect(changedLocal.get('readOther')?.hash).toBe(changed.get('readOther')?.hash);
  });

  it('is portable across clones and different line endings', () => {
    const lines = ['function a() {', '  return 1;', '}'];
    const one = { ...block('a', lines.join('\n'), 0), endLine: 2 };
    const other = { ...one, source: lines.join('\r\n') };
    const first = fingerprintBlocks(root, join(root, 'a.ts'), one.source, [one]);
    const clone = join(root, 'another-checkout');
    expect(fingerprintBlocks(clone, join(clone, 'a.ts'), other.source, [other])).toEqual(first);
  });
});

describe('Git-trackable notes', () => {
  it('merges unrelated files, retains a concurrent edit to the same file, and stores only relative paths and notes', async () => {
    const note = { hash: 'a'.repeat(64), label: 'Summary', detail: 'Details' };
    const notes = new Map([['a', note]]);
    await expect(writeSharedFile(root, 'src/a.ts', undefined, notes)).resolves.toBe(true);
    await expect(writeSharedFile(root, 'src/b.ts', undefined, notes)).resolves.toBe(true);
    await expect(writeSharedFile(root, 'src/a.ts', undefined, new Map())).resolves.toBe(false);
    expect(await readSharedNotes(root)).toEqual(new Map([['src/a.ts', notes], ['src/b.ts', notes]]));
    const stored = await readFile(join(root, SHARED_NOTES_FILE), 'utf8');
    expect(stored).not.toContain(root);
    expect(JSON.parse(stored).files['src/a.ts'].a).toEqual(note);
  });
});
