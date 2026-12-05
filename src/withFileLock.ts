/**
 * Cross-process file lock compatible with proper-lockfile, which Pi uses for
 * settings.json (`lockfile.lockSync(path, { realpath: false })`).
 *
 * Protocol: the lock is the directory `<file>.lock`, created atomically with
 * mkdir. This helper never takes over an existing lock, stale or not: telling a
 * dead holder from a live one by mtime can remove a live Pi lock. Pi's
 * proper-lockfile cleans its own stale locks; a lock this helper left behind
 * after a crash is named in the error so the user can delete it.
 *
 * Ownership: on acquire a unique token file goes inside the lock directory;
 * release removes the directory only while that token is still there, so a
 * lock another process created at the same path is never removed.
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const RETRY_DELAY_MS = 20;
const MAX_ATTEMPTS = 50;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** Create the lock directory and our token in it; returns the token path. */
function acquire(lockPath: string): string {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      fs.mkdirSync(lockPath);
      const tokenPath = path.join(
        lockPath,
        `pi-token-burden-${String(process.pid)}-${randomUUID()}`,
      );
      fs.writeFileSync(tokenPath, '');
      return tokenPath;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
    }
    sleepSync(RETRY_DELAY_MS);
  }
  throw new Error(
    `Cannot lock ${lockPath.slice(0, -'.lock'.length)}: ${lockPath} exists. Another Pi process may be writing it; if no Pi is running, it may be left over from a crashed process and can be deleted.`,
  );
}

/** Remove the lock only while our token is still in it. */
function release(lockPath: string, tokenPath: string): void {
  try {
    fs.rmSync(tokenPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      // Not ours any more: someone removed or replaced the lock.
      return;
    }
    throw error;
  }
  fs.rmdirSync(lockPath);
}

/** Remove the directories this lock created, deepest first, while they are empty. */
function removeCreatedDirs(dir: string, firstCreated: string): void {
  let current = dir;
  for (;;) {
    try {
      fs.rmdirSync(current);
    } catch {
      // Not empty (the operation wrote a file) or already gone: keep the rest.
      return;
    }
    if (current === firstCreated) {
      return;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
}

/**
 * Run `operation` while holding the lock of `filePath`. Throws without running
 * it when the lock cannot be taken within about a second; always releases a
 * lock it took. The lock needs the file's directory; when this call had to create
 * it and the operation left it empty, it is removed again.
 */
export function withFileLock<T>(filePath: string, operation: () => T): T {
  const dir = path.dirname(filePath);
  const firstCreated = fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${filePath}.lock`;
  try {
    const tokenPath = acquire(lockPath);
    try {
      return operation();
    } finally {
      release(lockPath, tokenPath);
    }
  } finally {
    if (firstCreated !== undefined) {
      removeCreatedDirs(dir, firstCreated);
    }
  }
}
