import { mkdir, mkdtemp, rm, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claimFirstRecall, readLinesNewestFirst } from '../memory-hook-adapters.js';

let directory: string;
let savedDataDirectory: string | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'memory-hook-'));
  savedDataDirectory = process.env.CGC_DATA_DIR;
  process.env.CGC_DATA_DIR = directory;
});

afterEach(async () => {
  if (savedDataDirectory === undefined) delete process.env.CGC_DATA_DIR;
  else process.env.CGC_DATA_DIR = savedDataDirectory;
  await rm(directory, { recursive: true, force: true });
});

const collect = async (path: string): Promise<string[]> => {
  const lines: string[] = [];
  for await (const line of readLinesNewestFirst(path)) lines.push(line);
  return lines;
};

describe('reading a transcript from the end', () => {
  it('yields the lines newest first, with or without a trailing newline', async () => {
    await writeFile(join(directory, 'a.jsonl'), '{"n":1}\n{"n":2}\n{"n":3}\n');
    await writeFile(join(directory, 'b.jsonl'), '{"n":1}\n{"n":2}');

    expect(await collect(join(directory, 'a.jsonl'))).toEqual(['{"n":3}', '{"n":2}', '{"n":1}']);
    expect(await collect(join(directory, 'b.jsonl'))).toEqual(['{"n":2}', '{"n":1}']);
  });

  it('reads a line longer than one read chunk, and non-ASCII text, intact', async () => {
    const long = `{"text":"${'é'.repeat(1_500_000)}"}`;
    await writeFile(join(directory, 'c.jsonl'), `{"n":1}\n${long}\n{"n":3}\n`);

    const lines = await collect(join(directory, 'c.jsonl'));

    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('{"n":3}');
    expect(lines[1] === long).toBe(true);
    expect(lines[2]).toBe('{"n":1}');
  });

  it('yields nothing for an empty file and rejects a missing file', async () => {
    await writeFile(join(directory, 'empty.jsonl'), '');

    expect(await collect(join(directory, 'empty.jsonl'))).toEqual([]);
    await expect(collect(join(directory, 'missing.jsonl'))).rejects.toThrow(/ENOENT/);
  });
});

describe('claiming the first recall of a session', () => {
  it('lets the first claim for a session id win and refuses every later one', async () => {
    expect(await claimFirstRecall('5a5f38fb-c975-4b44-b2aa-be00646b01e9')).toBe(true);
    expect(await claimFirstRecall('5a5f38fb-c975-4b44-b2aa-be00646b01e9')).toBe(false);
    expect(await claimFirstRecall('agent-575eb825-5245-44e6-baf0-de9a0b58b90d')).toBe(true);
  });

  it('refuses a session id that is not a safe file name', async () => {
    expect(await claimFirstRecall('../../etc/passwd')).toBe(false);
  });

  it('removes markers older than a week when it adds one', async () => {
    const sessions = join(directory, 'memory-hook', 'sessions');
    await mkdir(sessions, { recursive: true });
    const stale = join(sessions, 'old-session');
    await writeFile(stale, '');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await utimes(stale, eightDaysAgo, eightDaysAgo);

    await claimFirstRecall('new-session');

    expect(await claimFirstRecall('old-session')).toBe(true);
  });
});
