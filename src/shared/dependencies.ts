import { createHash } from 'node:crypto';
import { sep } from 'node:path';
import ts from 'typescript';
import type { Block } from '../blocks/types';
import { hashBlock } from '../blocks/hash';
import { repositoryPath } from './store';

const sourceExtension = /\.[cm]?[jt]sx?$/i;

export type BlockDependencies = { hash: string; localDeclarations: string[] };

/** Fingerprint declarations reachable from each block, including relative JS/TS imports. */
export function fingerprintBlocks(
  root: string,
  file: string,
  text: string,
  blocks: readonly Block[],
): Map<string, BlockDependencies> {
  const normalized = (value: string) => value.replace(/\r\n/g, '\n');
  const result = new Map(blocks.map((block) => [
    block.path, { hash: hashBlock({ ...block, source: normalized(block.source) }), localDeclarations: [] as string[] },
  ]));
  if (blocks.length === 0 || !sourceExtension.test(file)) {
    return result;
  }
  file = file.split(sep).join('/');

  const options: ts.CompilerOptions = {
    allowJs: true,
    noLib: true,
    types: [],
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  const belongsToRepo = (path: string) =>
    repositoryPath(root, path) !== undefined && repositoryPath(root, ts.sys.realpath?.(path) ?? path) !== undefined;
  host.getCurrentDirectory = () => root;
  host.fileExists = (path) => path === file || (sourceExtension.test(path) && belongsToRepo(path) && ts.sys.fileExists(path));
  host.directoryExists = (path) => belongsToRepo(path) && ts.sys.directoryExists(path);
  host.readFile = (path) => path === file ? text : (host.fileExists(path) ? ts.sys.readFile(path) : undefined);
  host.getSourceFile = (path, version) => {
    const contents = host.readFile(path);
    return contents === undefined ? undefined : ts.createSourceFile(path, contents, version, true);
  };
  host.resolveModuleNames = (names, from) => names.map((name) =>
    name.startsWith('.') ? ts.resolveModuleName(name, from, options, host).resolvedModule : undefined,
  );
  const program = ts.createProgram([file], options, host);
  const source = program.getSourceFile(file);
  if (!source) {
    return result;
  }
  const checker = program.getTypeChecker();
  const references = new Map<ts.Node, ts.Declaration[]>();
  function declarationsIn(node: ts.Node): ts.Declaration[] {
    const cached = references.get(node);
    if (cached) {
      return cached;
    }
    const declarations = new Set<ts.Declaration>();
    function visit(child: ts.Node): void {
      if (ts.isIdentifier(child)) {
        const symbol = checker.getSymbolAtLocation(child);
        if (symbol) {
          for (const declaration of symbol.declarations ?? []) {
            declarations.add(declaration);
          }
          if (symbol.flags & ts.SymbolFlags.Alias) {
            for (const declaration of checker.getAliasedSymbol(symbol).declarations ?? []) {
              declarations.add(declaration);
            }
          }
        }
      }
      ts.forEachChild(child, visit);
    }
    visit(node);
    const list = [...declarations];
    references.set(node, list);
    return list;
  }

  const lineStarts = source.getLineStarts();
  for (const block of blocks) {
    const start = lineStarts[block.startLine] ?? text.length;
    const end = lineStarts[block.endLine + 1] ?? text.length;
    const seen = new Set<ts.Node>();
    const signatures = new Set<string>();
    const local = new Set<string>();
    function follow(declaration: ts.Declaration): void {
      if (seen.has(declaration)) {
        return;
      }
      seen.add(declaration);
      const owner = declaration.getSourceFile();
      if (owner === source && declaration.getStart(owner) >= start && declaration.end <= end) {
        return;
      }
      // A whole namespace import would make every export a dependency. Property
      // accesses resolve their own symbol, so track only the alias and used members.
      if (ts.isSourceFile(declaration)) {
        return;
      }
      const path = repositoryPath(root, owner.fileName);
      if (path !== undefined) {
        const code = normalized(declaration.getText(owner));
        signatures.add(JSON.stringify([path, code]));
        if (owner === source) {
          local.add(code);
        }
        for (const dependency of declarationsIn(declaration)) {
          follow(dependency);
        }
      }
    }
    function visitRange(node: ts.Node): void {
      if (node.end <= start || node.getFullStart() >= end) {
        return;
      }
      if (node.getStart(source) >= start && node.end <= end) {
        declarationsIn(node).forEach(follow);
      } else {
        ts.forEachChild(node, visitRange);
      }
    }
    ts.forEachChild(source, visitRange);
    const ownHash = result.get(block.path)!.hash;
    const hash = createHash('sha256').update(JSON.stringify([ownHash, ...[...signatures].sort()])).digest('hex');
    result.set(block.path, { hash, localDeclarations: [...local].sort() });
  }
  return result;
}
