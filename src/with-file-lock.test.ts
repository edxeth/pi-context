import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { withFileLock } from './with-file-lock.js';

const dirs: string[] = [];
function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-lock-'));
  dirs.push(dir);
  return path.join(dir, 'settings.json');
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('withFileLock (proper-lockfile protocol)', () => {
  it('holds <file>.lock while running and removes it afterwards, also on failure', () => {
    const file = tempFile();
    expect(withFileLock(file, () => fs.existsSync(`${file}.lock`))).toBeTruthy();
    expect(fs.existsSync(`${file}.lock`)).toBeFalsy();
    expect(() =>
      withFileLock(file, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(fs.existsSync(`${file}.lock`)).toBeFalsy();
  });

  // F3: never run the write while another process (for example Pi) holds the lock.
  it('fails without running the operation while a fresh lock is held', () => {
    const file = tempFile();
    fs.mkdirSync(`${file}.lock`);
    const operation = vi.fn<() => void>();
    expect(() => withFileLock(file, operation)).toThrow(/Cannot lock .*\.lock exists/);
    expect(operation).not.toHaveBeenCalled();
    expect(fs.existsSync(`${file}.lock`)).toBeTruthy();
  });

  // F3b: an old lock is never taken over; the error names it so the user can delete it.
  it('fails on an old lock too and names the lock path', () => {
    const file = tempFile();
    fs.mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    const operation = vi.fn<() => void>();
    expect(() => withFileLock(file, operation)).toThrow(
      new RegExp(`${file}\\.lock exists.*crashed process`),
    );
    expect(operation).not.toHaveBeenCalled();
    expect(fs.existsSync(`${file}.lock`)).toBeTruthy();
  });

  it('does not remove a lock another process put in place of its own', () => {
    const file = tempFile();
    withFileLock(file, () => {
      // Simulate our lock being removed and another process taking the path.
      fs.rmSync(`${file}.lock`, { recursive: true });
      fs.mkdirSync(`${file}.lock`);
    });
    expect(fs.existsSync(`${file}.lock`)).toBeTruthy();
  });
});
