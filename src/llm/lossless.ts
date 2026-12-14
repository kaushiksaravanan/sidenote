import { BLOCK_JSON_INSTRUCTION, type PromptBlock } from './prompt';

type SourceSpan = [chunk: number, firstLine: number, lineCount: number];

/** Share overlapping source lines, keeping positions relative to the transmitted chunks. */
export function losslessRequest(blocks: readonly PromptBlock[]) {
  const chunks: string[][] = [];
  const spans: SourceSpan[] = [];
  const ids = new Map<string, string>();
  const ordered = blocks.map((block, index) => ({ block, index })).sort((a, b) =>
    (a.block.startLine ?? Infinity) - (b.block.startLine ?? Infinity) ||
    (b.block.endLine ?? -1) - (a.block.endLine ?? -1),
  );
  let shared: { index: number; startLine: number; lines: string[] } | undefined;

  for (const { block, index } of ordered) {
    const lines = block.source.split('\n');
    const start = block.startLine;
    if (start === undefined || block.endLine !== start + lines.length - 1) {
      spans[index] = [chunks.push(lines) - 1, 0, lines.length];
      continue;
    }
    const offset = shared ? start - shared.startLine : -1;
    if (shared && offset >= 0 && offset <= shared.lines.length) {
      const sharedLines = shared.lines;
      const overlap = Math.min(lines.length, sharedLines.length - offset);
      if (lines.slice(0, overlap).every((line, i) => line === sharedLines[offset + i])) {
        for (let i = overlap; i < lines.length; i++) {
          sharedLines.push(lines[i]);
        }
        spans[index] = [shared.index, offset, lines.length];
        continue;
      }
      // Conflicting ranges can come from non-editor callers. Keep both texts intact.
      spans[index] = [chunks.push(lines) - 1, 0, lines.length];
      continue;
    }
    const chunk = chunks.push(lines) - 1;
    shared = { index: chunk, startLine: start, lines };
    spans[index] = [chunk, 0, lines.length];
  }

  const payload = {
    chunks: chunks.map(lines => lines.join('\n')),
    blocks: blocks.map((block, index) => {
      const id = 'B' + index;
      ids.set(id, block.id);
      return { id, path: block.path, kind: block.kind ?? '', language: block.languageId ?? '', span: spans[index] };
    }),
  };
  const prompt = [
    BLOCK_JSON_INSTRUCTION,
    'Each span is [chunk index, first line index, line count], with zero-based indices.',
    'Split the referenced chunk on newline characters and use only the lines in the span.',
    'Blocks to explain:',
    JSON.stringify(payload),
  ].join('\n');
  return { prompt, ids, payload };
}
