import type { ProviderId } from '../config';
import { LlmError } from './provider';

/**
 * Proposed JSON shape for one explained block (issue #9; not locked by Kuzey).
 *
 * `id` is the SHA-256 from `hashBlock`. `label` is the one-line margin text
 * (Full / Truncate). `detail` is the 2–3 line hover body (Screen 3).
 */
export type BlockDescription = {
  id: string;
  label: string;
  detail: string;
};

/** Block fields the model needs. `id` is the cache hash, already computed. */
export type PromptBlock = {
  startLine?: number;
  endLine?: number;
  id: string;
  path: string;
  source: string;
  kind?: string;
  languageId?: string;
};

export type RejectedBlock = {
  id: string | undefined;
  reason: 'malformed' | 'unknown_id' | 'duplicate';
};

export type ParsedBlockResponse = {
  accepted: BlockDescription[];
  rejected: RejectedBlock[];
};

/**
 * Envelope the model must return. OpenAI `json_object` mode requires an
 * object (not a top-level array), so results are wrapped in `blocks`.
 */
export const BLOCK_RESPONSE_ENVELOPE = {
  blocks: [
    {
      id: '<id from the request>',
      label: '<one-line margin description>',
      detail: '<2-3 line hover: what it does, naming, and inputs>',
    },
  ],
} as const;

export const BLOCK_JSON_INSTRUCTION = [
  'Respond with JSON only. Do not include markdown fences or extra prose.',
  'Return an object of the form:',
  JSON.stringify(BLOCK_RESPONSE_ENVELOPE),
  'Rules:',
  '- One entry per block, echoing that block\'s id exactly.',
  '- label: one short sentence for the editor margin.',
  '- detail: two or three short lines covering what it does, naming, and inputs.',
  '- Do not invent ids. Do not explain blocks that were not provided.',
].join('\n');

/**
 * Build one user prompt for a batch of uncached blocks. The same string is
 * sent through every `LlmProvider` (`send({ prompt })`): Claude Code on stdin,
 * OpenAI / compatible as the user message, Anthropic as the user message.
 *
 * The request lists blocks as JSON so source text cannot break delimiters.
 */
export function buildPrompt(blocks: readonly PromptBlock[]): string {
  const payload = {
    blocks: blocks.map((block) => ({
      id: block.id,
      path: block.path,
      kind: block.kind ?? '',
      language: block.languageId ?? '',
      source: block.source,
    })),
  };

  return `${BLOCK_JSON_INSTRUCTION}

Blocks to explain:
${JSON.stringify(payload)}`;
}

/**
 * Validate a provider `text` payload against the batch schema.
 *
 * Whole-body failures (non-JSON, extra prose, missing envelope) throw
 * `LlmError` with `kind: 'parse'` — nothing from that body should be cached
 * or shown as a label.
 *
 * Per-entry failures (unknown id, missing fields, duplicates) are skipped so
 * valid siblings from the same response are kept.
 */
export function parseBlockResponse(
  text: string,
  requestedIds: ReadonlySet<string>,
  provider: ProviderId,
): ParsedBlockResponse {
  const value = parseJsonEnvelope(text, provider);
  const entries = entriesFromEnvelope(value, provider);

  const accepted: BlockDescription[] = [];
  const rejected: RejectedBlock[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const parsed = readDescription(entry);
    if (parsed === undefined) {
      rejected.push({
        id: readId(entry),
        reason: 'malformed',
      });
      continue;
    }

    if (!requestedIds.has(parsed.id)) {
      rejected.push({ id: parsed.id, reason: 'unknown_id' });
      continue;
    }

    if (seen.has(parsed.id)) {
      rejected.push({ id: parsed.id, reason: 'duplicate' });
      continue;
    }

    seen.add(parsed.id);
    accepted.push(parsed);
  }

  return { accepted, rejected };
}

function parseJsonEnvelope(text: string, provider: ProviderId): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw parseError(provider);
  }

  const unfenced = stripMarkdownFence(trimmed);
  try {
    return JSON.parse(unfenced) as unknown;
  } catch {
    throw parseError(provider);
  }
}

/**
 * Allow a single surrounding ``` / ```json fence (models wrap JSON even when
 * asked not to). Any other prefix or suffix is extra prose and fails closed.
 */
function stripMarkdownFence(text: string): string {
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  return match?.[1]?.trim() ?? text;
}

function entriesFromEnvelope(value: unknown, provider: ProviderId): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }

  if (typeof value !== 'object' || value === null) {
    throw parseError(provider);
  }

  const record = value as Record<string, unknown>;
  if (Array.isArray(record.blocks)) {
    return record.blocks;
  }

  if (readDescription(value) !== undefined) {
    return [value];
  }

  throw parseError(provider);
}

function readDescription(value: unknown): BlockDescription | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const id = readId(record);
  const label = readString(record, ['label', 'summary']);
  const detail = readString(record, ['detail']);
  if (id === undefined || label === undefined || detail === undefined) {
    return undefined;
  }
  if (label.length === 0) {
    return undefined;
  }

  return { id, label, detail };
}

function readId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  return readString(value as Record<string, unknown>, ['id', 'hash']);
}

function readString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      return value.trim();
    }
  }
  return undefined;
}

function parseError(provider: ProviderId): LlmError {
  return new LlmError({
    kind: 'parse',
    message: 'The provider returned a response that could not be parsed.',
    provider,
  });
}
