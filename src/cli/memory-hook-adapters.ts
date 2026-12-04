import { mkdir, open, readdir, rm, stat } from 'fs/promises';
import { join } from 'path';

import { resolveDataDirectory } from '../core/utils/data-directory.js';

const SESSION_MARKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TRANSCRIPT_CHUNK_BYTES = 1024 * 1024;

/** A task's rows are near the end, but a runaway transcript is not read past this many bytes from the end. */
const TRANSCRIPT_MAX_SCAN_BYTES = 64 * 1024 * 1024;

const sessionMarkerDirectory = (): string => join(resolveDataDirectory(process.env), 'memory-hook', 'sessions');

/** One empty file per session id; creating it exclusively makes the first claim win. */
export const claimFirstRecall = async (sessionId: string): Promise<boolean> => {
  if (!SAFE_SESSION_ID.test(sessionId)) return false;
  const directory = sessionMarkerDirectory();
  await mkdir(directory, { recursive: true });
  try {
    await (await open(join(directory, sessionId), 'wx')).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  await removeOldSessionMarkers(directory);
  return true;
};

const removeOldSessionMarkers = async (directory: string): Promise<void> => {
  const cutoff = Date.now() - SESSION_MARKER_MAX_AGE_MS;
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    if ((await stat(path)).mtimeMs < cutoff) await rm(path, { force: true });
  }
};

/** Yields a file's lines from the last to the first, reading from the end in chunks so a large transcript is never loaded whole. */
export async function* readLinesNewestFirst(path: string): AsyncGenerator<string> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const stopAt = Math.max(0, size - TRANSCRIPT_MAX_SCAN_BYTES);
    let position = size;
    let carry = Buffer.alloc(0);
    while (position > stopAt) {
      const length = Math.min(TRANSCRIPT_CHUNK_BYTES, position - stopAt);
      position -= length;
      const chunk = Buffer.alloc(length);
      await file.read(chunk, 0, length, position);
      let rest = Buffer.concat([chunk, carry]);
      let newline = rest.lastIndexOf(0x0a);
      while (newline !== -1) {
        const line = rest.subarray(newline + 1).toString('utf8');
        if (line) yield line;
        rest = rest.subarray(0, newline);
        newline = rest.lastIndexOf(0x0a);
      }
      carry = rest;
    }
    if (carry.length > 0 && stopAt === 0) yield carry.toString('utf8');
  } finally {
    await file.close();
  }
}
