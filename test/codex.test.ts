import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { initializeConfig } from '../src/config';
import { explainFailureNotice, getProvider, type SpawnFn } from '../src/llm/provider';

function setup(model: string, login = 'Logged in using ChatGPT') {
  initializeConfig({
    getSection: () => ({ get: <T>(key: string) => ({ provider: 'codex', model } as Record<string, unknown>)[key] as T }),
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
  });
  const reply = '{"blocks":[{"id":"B0","label":"Doubles the argument.","detail":"Returns the value multiplied by two."}]}';
  const prompts: string[] = [];
  const schemas: unknown[] = [];
  const spawn = vi.fn<SpawnFn>((_command, args, options) => {
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = new Writable({
      write(chunk: Buffer, _encoding, next) {
        prompts.push(chunk.toString());
        next();
      },
      final(next) {
        if (args[0] === 'login') {
          stderr.end(login);
        } else {
          const schemaPath = args[args.indexOf('--output-schema') + 1]!;
          schemas.push(JSON.parse(readFileSync(join(String(options?.cwd), schemaPath), 'utf8')));
          stdout.end(reply + '\n');
        }
        next();
        child.emit('close', 0);
      },
    });
    return child;
  });
  const provider = getProvider({ spawn, env: { CODEX_API_KEY: 'test-key', OpenAI_API_KEY: 'test-key' } });
  return { provider, reply, spawn, prompts, schemas };
}

describe('Codex provider', () => {
  it('uses ChatGPT sign-in, sends the prompt on stdin and requests schema output with the selected model', async () => {
    const { provider, reply, spawn, prompts, schemas } = setup('gpt-6-luna');
    expect(provider.id).toBe('codex');
    expect(await provider.send({ prompt: 'Explain block B0.' })).toEqual({ text: reply });
    expect(spawn.mock.calls[0]?.[1]).toEqual(['login', 'status']);
    const [, args, options] = spawn.mock.calls[1]!;
    expect(args.slice(-3)).toEqual(['--model', 'gpt-6-luna', '-']);
    expect(args).toContain('read-only');
    expect(prompts).toEqual(['Explain block B0.']);
    expect(schemas).toEqual([expect.objectContaining({ required: ['blocks'], additionalProperties: false })]);
    expect(options?.env).toEqual({});
    expect(existsSync(String(options?.cwd))).toBe(false);
  });

  it('lets Codex select its default when the model setting is empty', async () => {
    const { provider, spawn } = setup('');
    await provider.send({ prompt: 'Explain block B0.' });
    expect(spawn.mock.calls[1]?.[1]).not.toContain('--model');
  });

  it('rejects API-key login before sending code and offers ChatGPT sign-in', async () => {
    const { provider, spawn, prompts } = setup('', 'Logged in using an API key');
    const failure = await provider.send({ prompt: 'Explain block B0.' }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: 'auth', provider: 'codex' });
    expect(explainFailureNotice(failure)).toMatchObject({ message: expect.stringContaining('codex login'), offerSetApiKey: false });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(prompts).toEqual([]);
  });
});
