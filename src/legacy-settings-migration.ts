/**
 * One-time move of the extension's state out of Pi's settings.json.
 *
 * Versions up to 0.6.5 kept Manual skill names in `tokenBurdenManualSkills` and
 * disabled tools in `tokenBurdenDisabledTools`, and wrote
 * `disable-model-invocation: true` into each Manual skill's SKILL.md. When
 * either old key is present, this migration:
 *
 *   1. copies the names into `pi-token-burden.json` (an entry already there wins);
 *   2. removes the line the old version wrote from each Manual skill's SKILL.md,
 *      unless the file sits in a Git checkout whose committed HEAD version has
 *      `disable-model-invocation: true` (the author shipped it);
 *   3. deletes both old keys from settings.json.
 *
 * The steps are idempotent and run in that order, so a run that stops halfway
 * repeats safely at the next session start; once the keys are gone it does nothing.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { parseFrontmatter } from './skills.js';
import {
  readTokenBurdenSettings,
  updateTokenBurdenSettingsWhileLocked,
  writeFileAtomically,
} from './token-burden-settings.js';
import type { MigrationInput, MigrationReport, SettingsProblem } from './types.js';
import { isRecord } from './utils.js';
import { withFileLock } from './withFileLock.js';

const execFileAsync = promisify(execFile);

const LEGACY_MANUAL_SKILLS_KEY = 'tokenBurdenManualSkills';
const LEGACY_DISABLED_TOOLS_KEY = 'tokenBurdenDisabledTools';
const LEGACY_MANUAL_LINE = 'disable-model-invocation: true';
const GIT_TIMEOUT_MS = 10_000;
const GIT_TEXT_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_BLOB_MAX_BYTES = 64 * 1024 * 1024;

/** Pi's settings.json as written, so a rewrite keeps every key; undefined when absent or unparsable. */
function readSettingsObject(settingsPath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // A missing or broken settings.json holds no old keys to move.
    return undefined;
  }
}

function stringEntries(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Remove the `disable-model-invocation: true` line the old version appended to
 * a SKILL.md frontmatter. It is the exact inverse of that writer, so the
 * author's bytes come back; other lines and other values stay.
 */
export function removeLegacyManualLine(content: string): string {
  if (!content.startsWith('---\n')) {
    return content;
  }
  const endIndex = content.indexOf('\n---', 3);
  if (endIndex === -1) {
    return content;
  }
  const lines = content.slice(4, endIndex).split('\n');
  const kept = lines.filter((line) => line !== LEGACY_MANUAL_LINE);
  if (kept.length === lines.length) {
    return content;
  }
  return `---\n${kept.join('\n')}\n---${content.slice(endIndex + 4)}`;
}

function findGitMarker(startDir: string): boolean {
  let dir = startDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return false;
    }
    dir = parent;
  }
}

/** A Git command that ran to completion; a non-zero exit is a value, not an error. */
interface GitExit {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run Git; throws when it could not run to completion (missing, timeout, output limit). */
async function runGit(args: string[]): Promise<GitExit> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_TEXT_MAX_BUFFER,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    if (
      isRecord(error) &&
      typeof error.code === 'number' &&
      error.killed !== true &&
      typeof error.stdout === 'string' &&
      typeof error.stderr === 'string'
    ) {
      return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr };
    }
    throw new Error(`git ${args.join(' ')} did not complete: ${describeError(error)}`, {
      cause: error,
    });
  }
}

async function gitOk(args: string[]): Promise<string> {
  const result = await runGit(args);
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${String(result.exitCode)}): ${result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

/** What the committed HEAD holds for a file. */
type HeadVersion =
  | { readonly kind: 'outside-git' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly content: Buffer };

/**
 * Read the committed HEAD version of `realPath`. "absent" only when Git proves
 * it: HEAD is a readable commit and its tree has no entry at that path. Every
 * other case throws, an unborn branch and a missing or corrupt object included,
 * so the caller leaves the file alone and reports why.
 */
async function readHeadVersion(realPath: string): Promise<HeadVersion> {
  const dir = path.dirname(realPath);
  if (!findGitMarker(dir)) {
    return { kind: 'outside-git' };
  }
  const topLevel = fs.realpathSync(
    (await gitOk(['-C', dir, 'rev-parse', '--show-toplevel'])).trim(),
  );

  // Peeling to a commit reads the commit object, so this fails for an unborn
  // branch and for a missing or corrupt object alike; neither proves anything.
  const head = await runGit(['-C', topLevel, 'rev-parse', '--verify', 'HEAD^{commit}']);
  if (head.exitCode !== 0) {
    const detail = head.stderr.trim();
    throw new Error(
      `HEAD in ${topLevel} is not a readable commit (unborn branch, or a missing or corrupt object), so Git cannot show whether the author shipped the line${detail ? `: ${detail}` : ''}`,
    );
  }

  const relativePath = path.relative(topLevel, realPath).split(path.sep).join('/');
  const listed = await gitOk([
    '--literal-pathspecs',
    '-C',
    topLevel,
    'ls-tree',
    '-z',
    '--full-name',
    '--name-only',
    'HEAD',
    '--',
    relativePath,
  ]);
  if (!listed.split('\0').includes(relativePath)) {
    return { kind: 'absent' };
  }

  const object = `HEAD:${relativePath}`;
  const size = Number((await gitOk(['-C', topLevel, 'cat-file', '-s', object])).trim());
  if (!Number.isSafeInteger(size) || size > GIT_BLOB_MAX_BYTES) {
    throw new Error(`${object} is too large to check (${String(size)} bytes)`);
  }
  try {
    const { stdout } = await execFileAsync('git', ['-C', topLevel, 'cat-file', 'blob', object], {
      encoding: 'buffer',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: size + 1024,
    });
    return { kind: 'present', content: stdout };
  } catch (error) {
    throw new Error(`cannot read ${object}: ${describeError(error)}`, { cause: error });
  }
}

/**
 * The frontmatter writer of pi-token-burden 0.6.5 (`setFrontmatterField` with
 * `disable-model-invocation: true`), kept to prove what it changed in a file.
 */
function applyLegacyWriter(content: string): string {
  const line = LEGACY_MANUAL_LINE;
  if (!content.startsWith('---')) {
    return `---\n${line}\n---\n${content}`;
  }
  const endIndex = content.indexOf('\n---', 3);
  if (endIndex === -1) {
    return `---\n${line}\n---\n${content}`;
  }
  const lines = content.slice(4, endIndex).split('\n');
  const index = lines.findIndex((entry) => {
    const colonIndex = entry.indexOf(':');
    return colonIndex !== -1 && entry.slice(0, colonIndex).trim() === 'disable-model-invocation';
  });
  if (index === -1) {
    lines.push(line);
  } else {
    lines[index] = line;
  }
  return `---\n${lines.join('\n')}\n---${content.slice(endIndex + 4)}`;
}

type CleanupOutcome =
  | { readonly kind: 'cleaned' | 'author-shipped' | 'unchanged' }
  | { readonly kind: 'skipped'; readonly reason: string };

/** The bytes to write back, or the reason the file must stay as it is. */
function cleanedBytes(
  content: string,
  cleaned: string,
  head: HeadVersion,
): { bytes: Buffer } | { reason: string } {
  if (!content.includes('\r')) {
    return { bytes: Buffer.from(cleaned, 'utf8') };
  }
  // The old writer turned CRLF frontmatter into mixed line endings; removing its
  // line does not give the author's bytes back. Restore HEAD only when HEAD
  // proves the file is exactly the old writer's output.
  if (head.kind === 'present') {
    const committed = head.content.toString('utf8');
    if (
      Buffer.from(committed, 'utf8').equals(head.content) &&
      applyLegacyWriter(committed) === content
    ) {
      return { bytes: head.content };
    }
  }
  return {
    reason:
      'it has CRLF line endings and Git HEAD does not prove what the old version changed; remove the disable-model-invocation line by hand if pi-token-burden added it',
  };
}

async function cleanLegacyManualLine(filePath: string): Promise<CleanupOutcome> {
  const realPath = fs.realpathSync(filePath);
  const snapshot = fs.readFileSync(realPath);
  const content = snapshot.toString('utf8');
  const cleaned = removeLegacyManualLine(content);
  if (cleaned === content) {
    return { kind: 'unchanged' };
  }
  const head = await readHeadVersion(realPath);
  if (
    head.kind === 'present' &&
    parseFrontmatter(head.content.toString('utf8'), path.basename(path.dirname(realPath)))
      .disableModelInvocation
  ) {
    return { kind: 'author-shipped' };
  }
  const next = cleanedBytes(content, cleaned, head);
  if ('reason' in next) {
    return { kind: 'skipped', reason: next.reason };
  }
  // Refuse to replace edits saved while Git ran. Accepted residual risk (owner's
  // decision): nothing coordinates with editors, so an editor save that lands
  // between this recheck and the rename inside writeFileAtomically is lost
  // without a report. The window is microseconds, once, in a one-time migration.
  if (!fs.readFileSync(realPath).equals(snapshot)) {
    return { kind: 'skipped', reason: 'it changed while the migration ran (conflict)' };
  }
  writeFileAtomically(realPath, next.bytes, fs.statSync(realPath).mode);
  return { kind: 'cleaned' };
}

/**
 * Run `operation` holding the pi-token-burden.json lock, then the settings.json
 * lock: the order an overlay save takes them in (SkillVisibilityStore.applyChanges).
 */
function withBothSettingsLocks<T>(input: MigrationInput, operation: () => T): T {
  return withFileLock(input.stateFilePath, () => withFileLock(input.settingsPath, operation));
}

/** Move old settings.json keys into the settings file and clean the old SKILL.md lines. */
export async function migrateLegacySettings(input: MigrationInput): Promise<MigrationReport> {
  const cleanedFiles: string[] = [];
  const authorShippedFiles: string[] = [];
  const problems: SettingsProblem[] = [];
  const warn = (message: string): void => {
    problems.push({ level: 'warning', message });
  };
  const outcome = (migrated: boolean): MigrationReport => ({
    migrated,
    cleanedFiles,
    authorShippedFiles,
    problems,
  });

  const settings = readSettingsObject(input.settingsPath);
  if (
    !settings ||
    (!Object.hasOwn(settings, LEGACY_MANUAL_SKILLS_KEY) &&
      !Object.hasOwn(settings, LEGACY_DISABLED_TOOLS_KEY))
  ) {
    return outcome(false);
  }

  // A broken settings file is reported with its own problem (deduplicated with
  // the session's settings check), plus why the old keys stay.
  const stateErrors = readTokenBurdenSettings(input.stateFilePath).problems.filter(
    (problem) => problem.level === 'error',
  );
  if (stateErrors.length > 0) {
    problems.push(...stateErrors);
    warn(`The old keys stay in ${input.settingsPath} until ${input.stateFilePath} is fixed`);
    return outcome(false);
  }

  const manualNames = stringEntries(settings[LEGACY_MANUAL_SKILLS_KEY]);
  const disabledTools = stringEntries(settings[LEGACY_DISABLED_TOOLS_KEY]);
  try {
    withBothSettingsLocks(input, () => {
      updateTokenBurdenSettingsWhileLocked(input.stateFilePath, (current) => {
        const skillInvocation = new Map(current.skillInvocation);
        for (const name of manualNames) {
          if (!skillInvocation.has(name)) {
            skillInvocation.set(name, true);
          }
        }
        return {
          skillInvocation,
          disabledTools: [...new Set([...current.disabledTools, ...disabledTools])],
        };
      });
    });
  } catch (error) {
    warn(`Settings migration skipped: ${describeError(error)}`);
    return outcome(false);
  }

  if (manualNames.length > 0) {
    const skillFiles = await input.discoverSkillFiles();
    for (const name of manualNames) {
      const filePath = skillFiles.get(name);
      if (filePath === undefined) {
        continue;
      }
      try {
        const cleanup = await cleanLegacyManualLine(filePath);
        if (cleanup.kind === 'cleaned') {
          cleanedFiles.push(filePath);
        } else if (cleanup.kind === 'author-shipped') {
          authorShippedFiles.push(filePath);
        } else if (cleanup.kind === 'skipped') {
          warn(`${filePath} left unchanged: ${cleanup.reason}`);
        }
      } catch (error) {
        warn(`${filePath} left unchanged: ${describeError(error)}`);
      }
    }
  }

  // Under both locks, so neither a concurrent Pi write nor an overlay save is
  // lost or torn.
  try {
    const removed = withBothSettingsLocks(input, () => {
      const latest = readSettingsObject(input.settingsPath);
      if (!latest) {
        return false;
      }
      delete latest[LEGACY_MANUAL_SKILLS_KEY];
      delete latest[LEGACY_DISABLED_TOOLS_KEY];
      // Same format and write as Pi's own settings writes.
      fs.writeFileSync(input.settingsPath, JSON.stringify(latest, null, 2));
      return true;
    });
    if (!removed) {
      warn(`Cannot remove the old keys: ${input.settingsPath} is no longer a JSON object`);
      return outcome(false);
    }
  } catch (error) {
    warn(`Cannot remove the old keys from ${input.settingsPath}: ${describeError(error)}`);
    return outcome(false);
  }
  return outcome(true);
}
