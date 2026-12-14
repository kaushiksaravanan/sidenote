import { randomInt } from 'node:crypto';
import ts from 'typescript';
import type { PromptBlock } from './prompt';
import { JSON_OUTPUT_INSTRUCTION } from './provider';

const fileNames: Record<string, string> = {
  typescript: 'input.ts', javascript: 'input.js',
  typescriptreact: 'input.tsx', javascriptreact: 'input.jsx',
};

// A small random offset keeps aliases short. Only the request-local map can restore them.
const sessionOffset = randomInt(100);
export function supportsCompact(language: string): boolean {
  return Object.hasOwn(fileNames, language);
}

export function compactRequest(blocks: readonly PromptBlock[], text: string, language: string) {
  if (!supportsCompact(language)) {
    throw new Error('Compact mode supports JavaScript, TypeScript, JSX and TSX.');
  }
  const name = fileNames[language];
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs: true, jsx: ts.JsxEmit.Preserve };
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  // An in-memory compiler host keeps analysis within the current document.
  const host: ts.CompilerHost = {
    getSourceFile: path => path === name ? file : undefined, fileExists: path => path === name,
    readFile: path => path === name ? text : undefined, writeFile: () => {},
    getDefaultLibFileName: () => '', getCurrentDirectory: () => '',
    getCanonicalFileName: path => path, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
  };
  const program = ts.createProgram([name], options, host);
  if (program.getSyntacticDiagnostics(file).length) {
    throw new Error('Fix syntax errors before using compact mode.');
  }
  const checker = program.getTypeChecker();
  const aliases = new Map<ts.Symbol | string, string>();
  const originals = new Map<string, string>();
  function alias(key: ts.Symbol | string, prefix: string, original?: string): string {
    let value = aliases.get(key);
    if (value === undefined) {
      value = prefix + (sessionOffset + aliases.size);
      aliases.set(key, value);
      if (original !== undefined) {
        originals.set(value, original);
      }
    }
    return value;
  }
  function symbol(node: ts.Node): string {
    const raw = node.getText(file);
    return alias(checker.getSymbolAtLocation(node) ?? 'unresolved:' + raw, 'v', raw);
  }
  const lines = new Map<number, string[]>();
  const ids = new Map<string, string>();
  const ranges = blocks.map((block, index) => {
    const { startLine, endLine } = block;
    if (startLine === undefined || endLine === undefined || endLine < startLine) {
      throw new Error('Missing source range for compact explanation.');
    }
    for (let i = startLine; i <= endLine; i++) {
      if (!lines.has(i)) { lines.set(i, []); }
    }
    const id = 'B' + index;
    ids.set(id, block.id);
    return [id, startLine + 1, endLine + 1];
  });
  const calls: string[] = [];
  const information = { aliasedIdentifiers: 0, maskedValues: 0, omittedComments: 0 };
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false);
  let previousTokenEnd = 0;

  function countComments(nextTokenStart: number): void {
    if (nextTokenStart <= previousTokenEnd) { return; }
    // Scan gaps between parsed tokens so strings, templates and regexes stay intact.
    scanner.setText(text, previousTokenEnd, nextTokenStart - previousTokenEnd);
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      if (kind !== ts.SyntaxKind.SingleLineCommentTrivia && kind !== ts.SyntaxKind.MultiLineCommentTrivia) {
        continue;
      }
      const first = file.getLineAndCharacterOfPosition(scanner.getTokenStart()).line;
      const last = file.getLineAndCharacterOfPosition(scanner.getTokenEnd() - 1).line;
      for (let line = first; line <= last; line++) {
        if (lines.has(line)) {
          information.omittedComments++;
          break;
        }
      }
    }
  }

  function visit(node: ts.Node): void {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) { return; }
    const start = node.getStart(file);
    const line = file.getLineAndCharacterOfPosition(start).line;
    if (lines.has(line) && ts.isCallExpression(node)) {
      const target = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      const callee = ts.isIdentifier(target) || ts.isPrivateIdentifier(target) ? symbol(target) : '?';
      calls.push((line + 1) + '>' + callee);
    }
    const children = node.getChildren(file);
    if (children.length) {
      children.forEach(visit);
      return;
    }
    if (node.kind === ts.SyntaxKind.SyntaxList || node.kind === ts.SyntaxKind.EndOfFileToken) { return; }
    countComments(start);
    previousTokenEnd = Math.max(previousTokenEnd, node.getEnd());
    const row = lines.get(line);
    if (!row) { return; }
    let token: string;
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      token = symbol(node);
      information.aliasedIdentifiers++;
    } else if (ts.isNumericLiteral(node) && (node.text === '0' || node.text === '1')) {
      token = node.text;
    } else {
      // Only grammar tokens may pass verbatim. Other leaves (strings, JSX text,
      // regexes, template fragments, numbers) expose their type and equality.
      const syntax = ts.tokenToString(node.kind);
      if (syntax === undefined) {
        information.maskedValues++;
      }
      token = syntax ?? alias(node.kind + ':' + node.getText(file), ts.isNumericLiteral(node) ? 'number' : ts.SyntaxKind[node.kind]);
    }
    row.push(token);
  }
  visit(file);
  countComments(text.length);
  const code = [...lines.entries()].sort(([a], [b]) => a - b)
    .filter(([, row]) => row.length).map(([line, row]) => (line + 1) + ' ' + row.join(' '));
  const graph = { ranges, code, calls };
  const prompt = [
    JSON_OUTPUT_INSTRUCTION,
    'Explain each block range using numbered lines and call edges (line>callee, ?=dynamic).',
    'Names are aliases. Preserve v-number aliases exactly. Literals are masked except 0, 1 and language keywords.',
    'Reply with JSON {"blocks":[{"id":"B0","label":"one short sentence","detail":"one supporting fact"}]}. Do not invent ids.',
    JSON.stringify(graph),
  ].join('\n');
  const restore = (value: string) => value.replace(/\bv\d+\b/g, match => originals.get(match) ?? match);
  return { prompt, ids, restore, graph, information };
}
