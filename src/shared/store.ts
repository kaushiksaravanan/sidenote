import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { BlockExplanation } from '../render/margin';

export const SHARED_NOTES_FILE = '.sidenote.json';
export type SharedNote = BlockExplanation & { hash: string };
export type SharedFile = Map<string, SharedNote>;
export type SharedNotes = Map<string, SharedFile>;

export function repositoryPath(root: string, file: string): string | undefined {
  const path = relative(root, file);
  const segments = path.split(sep);
  if (isAbsolute(path) || segments.some((part) => part === '..' || part === '.git' || part === 'node_modules')) {
    return undefined;
  }
  return segments.join('/');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readSharedNotes(root: string): Promise<SharedNotes> {
  const file = join(root, SHARED_NOTES_FILE);
  let raw: string;
  try {
    if (!(await lstat(file)).isFile()) {
      throw new Error(`${SHARED_NOTES_FILE} must be a regular file.`);
    }
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return new Map();
    }
    throw error;
  }
  const data: unknown = JSON.parse(raw);
  if (!record(data) || data.version !== 1 || !record(data.files)) {
    throw new Error(`${SHARED_NOTES_FILE} has an unsupported format.`);
  }
  const files: SharedNotes = new Map();
  for (const [path, blocks] of Object.entries(data.files)) {
    if (path.includes('\\') || /^[a-z]:/i.test(path) || path.split('/').some((part) => !part || part === '..' || part === '.')
      || !record(blocks)) {
      throw new Error(`${SHARED_NOTES_FILE} has an invalid file entry.`);
    }
    const notes: SharedFile = new Map();
    for (const [key, note] of Object.entries(blocks)) {
      if (!record(note) || typeof note.hash !== 'string' || !/^[a-f0-9]{64}$/.test(note.hash)
        || typeof note.label !== 'string' || !note.label.trim() || typeof note.detail !== 'string') {
        throw new Error(`${SHARED_NOTES_FILE} has an invalid block entry.`);
      }
      notes.set(key, { hash: note.hash, label: note.label, detail: note.detail });
    }
    files.set(path, notes);
  }
  return files;
}

function sorted<T>(entries: Map<string, T>): Record<string, T> {
  return Object.fromEntries([...entries.keys()].sort().map((key) => [key, entries.get(key)!]));
}

/** Write only this file's notes and keep entries added by other saves or pulls. */
export async function writeSharedFile(
  root: string,
  path: string,
  previous: SharedFile | undefined,
  next: SharedFile,
): Promise<boolean> {
  const previousText = previous && JSON.stringify(sorted(previous));
  const nextText = JSON.stringify(sorted(next));
  if (previousText === nextText) {
    return true;
  }

  const lockPath = join(tmpdir(), `sidenote-${createHash('sha256').update(root).digest('hex')}.lock`);
  const lock = await open(lockPath, 'wx');
  const target = join(root, SHARED_NOTES_FILE);
  const temporary = join(root, `${SHARED_NOTES_FILE}.${randomUUID()}.tmp`);
  try {
    const files = await readSharedNotes(root);
    const current = files.get(path);
    if ((current && JSON.stringify(sorted(current))) !== previousText) {
      return false;
    }
    files.set(path, next);
    const content = { version: 1, files: sorted(new Map([...files].map(([key, notes]) => [key, sorted(notes)]))) };
    await writeFile(temporary, JSON.stringify(content, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, target);
    return true;
  } finally {
    try {
      await lock.close();
    } finally {
      await Promise.all([rm(temporary, { force: true }), rm(lockPath, { force: true })]);
    }
  }
}
