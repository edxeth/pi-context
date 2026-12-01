/**
 * Token Burden Settings File.
 *
 * pi-token-burden keeps its own state in `<agentDir>/pi-token-burden.json`,
 * outside Pi's `settings.json` and outside every skill directory:
 *
 *   {
 *     "skills": { "disable-model-invocation": { "pen-design": true } },
 *     "tools": ["-mcpScript"]
 *   }
 *
 * `skills["disable-model-invocation"]` maps a skill name to the value of Pi's
 * frontmatter key of the same name: `true` hides the skill from the model
 * (Manual), `false` shows it even when its SKILL.md ships `true`, and an absent
 * name leaves the decision to the SKILL.md. `tools` lists tools switched off in
 * the Tools view, in Pi's `-name` form.
 *
 * Reading never throws. A missing file means no settings. An unreadable file,
 * invalid JSON or a value of the wrong type is an error and applies nothing from
 * the file; an unknown key or a `tools` entry that is not `-name` is a warning.
 * Writes keep unknown keys and ignored `tools` entries, and refuse to replace a
 * file that has an error.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SettingsProblem, SettingsReadResult, TokenBurdenSettings } from './types.js';
import { isRecord } from './utils.js';
import { withFileLock } from './withFileLock.js';

const SETTINGS_FILE_NAME = 'pi-token-burden.json';
const SKILLS_KEY = 'skills';
const INVOCATION_KEY = 'disable-model-invocation';
const TOOLS_KEY = 'tools';

interface DecodedFile extends SettingsReadResult {
  /** The parsed JSON object, kept so writes preserve unknown keys. */
  readonly raw: Record<string, unknown>;
  /** `tools` entries that are not `-name`; writes keep them. */
  readonly ignoredToolEntries: readonly unknown[];
}

const EMPTY_SETTINGS: TokenBurdenSettings = { skillInvocation: new Map(), disabledTools: [] };

/** Path of the settings file inside Pi's agent directory. */
export function tokenBurdenSettingsPath(agentDir: string): string {
  return path.join(agentDir, SETTINGS_FILE_NAME);
}

function hasError(problems: readonly SettingsProblem[]): boolean {
  return problems.some((problem) => problem.level === 'error');
}

function failed(problems: SettingsProblem[], message: string): DecodedFile {
  return {
    settings: EMPTY_SETTINGS,
    problems: [...problems, { level: 'error', message }],
    raw: {},
    ignoredToolEntries: [],
  };
}

function unknownKeyWarnings(
  filePath: string,
  value: Record<string, unknown>,
  known: readonly string[],
  prefix: string,
): SettingsProblem[] {
  return Object.keys(value)
    .filter((key) => !known.includes(key))
    .map((key) => ({
      level: 'warning' as const,
      message: `${filePath}: unknown key "${prefix}${key}"`,
    }));
}

function decodeObject(filePath: string, data: unknown): DecodedFile {
  if (!isRecord(data)) {
    return failed([], `${filePath}: must contain a JSON object, got ${JSON.stringify(data)}`);
  }
  const problems = unknownKeyWarnings(filePath, data, [SKILLS_KEY, TOOLS_KEY], '');

  const skillInvocation = new Map<string, boolean>();
  const skills = data[SKILLS_KEY];
  if (skills !== undefined) {
    if (!isRecord(skills)) {
      return failed(
        problems,
        `${filePath}: "skills" must be an object, got ${JSON.stringify(skills)}`,
      );
    }
    problems.push(...unknownKeyWarnings(filePath, skills, [INVOCATION_KEY], 'skills.'));
    const invocation = skills[INVOCATION_KEY];
    if (invocation !== undefined) {
      if (!isRecord(invocation)) {
        return failed(
          problems,
          `${filePath}: "skills.${INVOCATION_KEY}" must be an object of skill names to booleans, got ${JSON.stringify(invocation)}`,
        );
      }
      for (const [name, value] of Object.entries(invocation)) {
        if (typeof value !== 'boolean') {
          return failed(
            problems,
            `${filePath}: "skills.${INVOCATION_KEY}.${name}" must be true or false, got ${JSON.stringify(value)}`,
          );
        }
        skillInvocation.set(name, value);
      }
    }
  }

  const disabledTools: string[] = [];
  const ignoredToolEntries: unknown[] = [];
  const tools = data[TOOLS_KEY];
  if (tools !== undefined) {
    if (!Array.isArray(tools)) {
      return failed(
        problems,
        `${filePath}: "tools" must be an array, got ${JSON.stringify(tools)}`,
      );
    }
    for (const entry of tools) {
      if (typeof entry === 'string' && entry.startsWith('-') && entry.length > 1) {
        const name = entry.slice(1);
        if (!disabledTools.includes(name)) {
          disabledTools.push(name);
        }
        continue;
      }
      ignoredToolEntries.push(entry);
      problems.push({
        level: 'warning',
        message: `${filePath}: "tools" entry ${JSON.stringify(entry)} ignored; only "-name" entries switch a tool off`,
      });
    }
  }

  return { settings: { skillInvocation, disabledTools }, problems, raw: data, ignoredToolEntries };
}

function decodeText(text: string, filePath: string): DecodedFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failed([], `${filePath} is not valid JSON: ${message}`);
  }
  return decodeObject(filePath, data);
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function readDecoded(filePath: string): DecodedFile | undefined {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    const message = error instanceof Error ? error.message : String(error);
    return failed([], `cannot read ${filePath}: ${message}`);
  }
  return decodeText(text, filePath);
}

/** Decode settings file text. Pure: the path only labels problems. */
export function parseTokenBurdenSettings(text: string, filePath: string): SettingsReadResult {
  const { settings, problems } = decodeText(text, filePath);
  return { settings, problems };
}

function render(
  raw: Record<string, unknown>,
  ignoredToolEntries: readonly unknown[],
  settings: TokenBurdenSettings,
): string {
  const rawSkills = raw[SKILLS_KEY];
  const content = {
    ...raw,
    [SKILLS_KEY]: {
      ...(isRecord(rawSkills) ? rawSkills : {}),
      [INVOCATION_KEY]: Object.fromEntries(settings.skillInvocation),
    },
    [TOOLS_KEY]: [...ignoredToolEntries, ...settings.disabledTools.map((name) => `-${name}`)],
  };
  return `${JSON.stringify(content, null, 2)}\n`;
}

/** Encode settings as the formatted JSON text of a fresh settings file. */
export function serializeTokenBurdenSettings(settings: TokenBurdenSettings): string {
  return render({}, [], settings);
}

/** Read the settings file; never throws. */
export function readTokenBurdenSettings(filePath: string): SettingsReadResult {
  const decoded = readDecoded(filePath);
  if (!decoded) {
    return { settings: EMPTY_SETTINGS, problems: [] };
  }
  if (hasError(decoded.problems)) {
    return { settings: EMPTY_SETTINGS, problems: decoded.problems };
  }
  return { settings: decoded.settings, problems: decoded.problems };
}

function resolveExisting(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    // Not there yet: the write creates it.
    return filePath;
  }
}

/**
 * Write `content` through a temporary file and a rename, so readers never see a
 * partial file. A symlink stays a symlink: the file it points to is replaced.
 */
export function writeFileAtomically(
  filePath: string,
  content: string | Buffer,
  mode?: number,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const target = resolveExisting(filePath);
  const tempPath = `${target}.${String(process.pid)}.${String(Date.now())}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, mode === undefined ? undefined : { mode });
    fs.renameSync(tempPath, target);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * Read, change and write the settings file under its lock, so concurrent
 * sessions never lose each other's changes: `change` always sees the latest
 * content. Throws, naming the file, when the lock cannot be taken, the current
 * file has an error (it is left as it is) or the write fails.
 */
export function updateTokenBurdenSettings(
  filePath: string,
  change: (current: TokenBurdenSettings) => TokenBurdenSettings,
): void {
  withFileLock(filePath, () => {
    updateTokenBurdenSettingsWhileLocked(filePath, change);
  });
}

/** `updateTokenBurdenSettings` for a caller that already holds the file's lock. */
export function updateTokenBurdenSettingsWhileLocked(
  filePath: string,
  change: (current: TokenBurdenSettings) => TokenBurdenSettings,
): void {
  const decoded = readDecoded(filePath) ?? {
    settings: EMPTY_SETTINGS,
    problems: [],
    raw: {},
    ignoredToolEntries: [],
  };
  const errors = decoded.problems.filter((problem) => problem.level === 'error');
  if (errors.length > 0) {
    throw new Error(
      `Not changing ${filePath} because it has an error: ${errors.map((e) => e.message).join('; ')}`,
    );
  }
  writeFileAtomically(
    filePath,
    render(decoded.raw, decoded.ignoredToolEntries, change(decoded.settings)),
  );
}
