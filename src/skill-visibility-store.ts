/**
 * Skill Visibility Store.
 *
 * Persists Skill Visibility State without writing to any SKILL.md:
 *   1. Pi's settings.json — native `-path` entries for Disabled skills
 *      (Pi applies them at /reload or the next start);
 *   2. pi-token-burden.json — `skills["disable-model-invocation"]`: `true` for
 *      Manual, `false` for Enabled when the skill's SKILL.md ships `true`. The
 *      extension applies this map at runtime (see skill-invocation-override.ts),
 *      from the next message on, in every session that loads the extension.
 *      Sessions and tools without the extension see each skill as its SKILL.md says.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DisableMode, SettingsScope } from './enums.js';
import { parseFrontmatter } from './skills.js';
import { updateTokenBurdenSettingsWhileLocked } from './token-burden-settings.js';
import type { Settings, SkillInfo, TokenBurdenSettings } from './types.js';
import { isRecord } from './utils.js';
import { withFileLock } from './withFileLock.js';

// ---------------------------------------------------------------------------
// Settings file I/O
// ---------------------------------------------------------------------------

function decodeSettings(value: unknown): Settings {
  if (!isRecord(value)) {
    return {};
  }

  const settings: Settings = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'skills') {
      if (Array.isArray(entry) && entry.every((item) => typeof item === 'string')) {
        settings.skills = entry;
      }
      continue;
    }

    if (key === 'packages') {
      if (Array.isArray(entry)) {
        settings.packages = entry;
      }
      continue;
    }

    settings[key] = entry;
  }
  return settings;
}

/** Load and validate known Pi settings fields while preserving extension keys. */
export function loadSettings(settingsPath: string): Settings {
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      return decodeSettings(parsed);
    }
  } catch {
    // Ignore
  }
  return {};
}

/** Persist Pi settings as formatted JSON, creating the parent directory. */
export function saveSettings(settings: Settings, settingsPath: string): void {
  const dir = path.dirname(settingsPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
}

// ---------------------------------------------------------------------------
// Apply changes
// ---------------------------------------------------------------------------

function resolvePathFromBase(input: string, baseDir: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') {
    return path.normalize(os.homedir());
  }
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  if (trimmed.startsWith('~')) {
    return path.join(os.homedir(), trimmed.slice(1));
  }
  if (path.isAbsolute(trimmed)) {
    return path.normalize(trimmed);
  }
  return path.resolve(baseDir, trimmed);
}

/** Whether a skill's own SKILL.md ships `disable-model-invocation: true`. */
function frontmatterHidesSkill(skill: SkillInfo): boolean {
  let content: string;
  try {
    content = fs.readFileSync(skill.filePath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read ${skill.filePath} for skill "${skill.name}": ${message}`, {
      cause: error,
    });
  }
  return parseFrontmatter(content, skill.name).disableModelInvocation;
}

/** The settings-file map after the changes: Manual = true, Enabled = false only over a shipped flag. */
function nextSkillInvocation(
  current: ReadonlyMap<string, boolean>,
  changes: Map<string, DisableMode>,
  skillsByName: Map<string, SkillInfo>,
): Map<string, boolean> {
  const next = new Map(current);
  for (const [skillName, newMode] of changes) {
    const skill = skillsByName.get(skillName);
    if (!skill) {
      continue;
    }
    if (newMode === DisableMode.MANUAL) {
      next.set(skillName, true);
    } else if (newMode === DisableMode.ENABLED && frontmatterHidesSkill(skill)) {
      next.set(skillName, false);
    } else {
      next.delete(skillName);
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Pi settings documents
// ---------------------------------------------------------------------------

/** One Pi settings file as read for an update; `original` is its text, if it existed. */
interface SettingsDocument {
  path: string;
  original: string | undefined;
  data: Record<string, unknown>;
  changed: boolean;
}

/** Read a settings file for an update; fails rather than overwrite a file it cannot read. */
function readSettingsDocument(settingsPath: string): SettingsDocument {
  if (!fs.existsSync(settingsPath)) {
    return { path: settingsPath, original: undefined, data: {}, changed: false };
  }
  const original = fs.readFileSync(settingsPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = original.trim() === '' ? {} : JSON.parse(original);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot update ${settingsPath}: it is not valid JSON (${message})`, {
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    throw new Error(`Cannot update ${settingsPath}: it is not a JSON object`);
  }
  return { path: settingsPath, original, data: parsed, changed: false };
}

function stringList(value: unknown, what: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value;
  }
  throw new Error(`Cannot update ${what}: it is not a list of strings`);
}

function packageSourceOf(entry: unknown): string | undefined {
  if (typeof entry === 'string') {
    return entry;
  }
  return isRecord(entry) && typeof entry.source === 'string' ? entry.source : undefined;
}

// ---------------------------------------------------------------------------
// Exclusion entries
// ---------------------------------------------------------------------------

/** What an exact Pi entry names for a skill file: its directory for SKILL.md, else the file. */
function exclusionSubject(skillFilePath: string): string {
  const resolved = path.normalize(path.resolve(skillFilePath));
  return path.basename(resolved) === 'SKILL.md' ? path.dirname(resolved) : resolved;
}

/** The `-path` entry Pi matches for a skill file: relative to `baseDir` when inside it. */
function exclusionEntry(skillFilePath: string, baseDir: string): string {
  const subject = exclusionSubject(skillFilePath);
  const relative = path.relative(baseDir, subject);
  const inside = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  return `-${inside ? relative : subject}`;
}

/** Whether an entry is a `-path` exclusion of this skill file (its directory or the file). */
function excludesFile(entry: string, skillFilePath: string, baseDir: string): boolean {
  if (!entry.startsWith('-')) {
    return false;
  }
  const target = resolvePathFromBase(entry.slice(1), baseDir);
  const file = path.normalize(path.resolve(skillFilePath));
  return target === file || target === path.dirname(file);
}

/** Add the exclusion unless one already names the file; returns the new list. */
function withExclusion(entries: string[], skillFilePath: string, baseDir: string): string[] {
  return entries.some((entry) => excludesFile(entry, skillFilePath, baseDir))
    ? entries
    : [...entries, exclusionEntry(skillFilePath, baseDir)];
}

function withoutExclusion(entries: string[], skillFilePath: string, baseDir: string): string[] {
  return entries.filter((entry) => !excludesFile(entry, skillFilePath, baseDir));
}

function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

/** Change a settings file's top-level `skills` list. */
function updateTopLevelSkills(
  doc: SettingsDocument,
  update: (entries: string[]) => string[],
): void {
  const current = stringList(doc.data.skills, `"skills" in ${doc.path}`);
  const next = update(current);
  if (sameEntries(current, next)) {
    return;
  }
  // An empty top-level list means the same as none: leave no residue of this save.
  if (next.length > 0) {
    doc.data.skills = next;
  } else {
    delete doc.data.skills;
  }
  doc.changed = true;
}

/**
 * Change the `skills` filter of the package entry whose source is `source`, as
 * Pi's `pi config` does: a string entry becomes `{ source }` to hold a filter, and
 * goes back to the string when only `source` is left. An empty `skills` list would
 * unload every skill of the package, so an emptied list is removed.
 */
function updatePackageSkills(
  doc: SettingsDocument,
  source: string,
  skillName: string,
  update: (entries: string[]) => string[],
): void {
  const listed = doc.data.packages;
  if (!Array.isArray(listed)) {
    throw new Error(
      `Cannot change skill "${skillName}": ${doc.path} has no "packages" list with ${source}`,
    );
  }
  const packages: readonly unknown[] = listed;
  const index = packages.findIndex((entry) => packageSourceOf(entry) === source);
  if (index === -1) {
    throw new Error(`Cannot change skill "${skillName}": package ${source} is not in ${doc.path}`);
  }
  const entry: unknown = packages[index];
  const filter: Record<string, unknown> = isRecord(entry) ? { ...entry } : { source };
  const current = stringList(filter.skills, `the "skills" filter of ${source} in ${doc.path}`);
  const next = update(current);
  if (sameEntries(current, next)) {
    return;
  }
  if (next.length > 0) {
    filter.skills = next;
  } else {
    delete filter.skills;
  }
  const onlySource = Object.keys(filter).length === 1 && 'source' in filter;
  const nextPackages = [...packages];
  nextPackages[index] = onlySource ? source : filter;
  doc.data.packages = nextPackages;
  doc.changed = true;
}

function writeSettingsDocument(doc: SettingsDocument): void {
  fs.mkdirSync(path.dirname(doc.path), { recursive: true });
  fs.writeFileSync(doc.path, JSON.stringify(doc.data, null, 2));
}

/** Put a settings file back as it was before this save. */
function restoreSettingsDocument(doc: SettingsDocument): void {
  if (doc.original === undefined) {
    fs.rmSync(doc.path, { force: true });
  } else {
    fs.writeFileSync(doc.path, doc.original);
  }
}

/** Persist Skill Visibility State changes to Pi's settings files and pi-token-burden.json. */
export class SkillVisibilityStore {
  private readonly settingsPath: string;
  private readonly stateFilePath: string;
  private readonly agentDir: string;
  private readonly projectSettingsPath: string | undefined;

  /**
   * @param settingsPath Pi's user settings, `<agentDir>/settings.json`.
   * @param projectSettingsPath The project's `.pi/settings.json`; undefined when the
   *   project is not trusted, since Pi then neither reads it nor loads project skills.
   */
  constructor(
    settingsPath: string,
    stateFilePath: string,
    agentDir: string,
    projectSettingsPath?: string,
  ) {
    this.settingsPath = settingsPath;
    this.stateFilePath = stateFilePath;
    this.agentDir = agentDir;
    this.projectSettingsPath = projectSettingsPath;
  }

  /**
   * Apply the changes as one transaction: the locks are held for the whole save,
   * always in the order pi-token-burden.json, settings.json, then the project's
   * .pi/settings.json when a change needs it (the migration uses the same order
   * for the first two). Fresh reads, the computation, the writes and any rollback
   * happen inside them, so a concurrent save can neither interleave nor be undone
   * by this one's rollback. Never writes a SKILL.md.
   */
  applyChanges(changes: Map<string, DisableMode>, skillsByName: Map<string, SkillInfo>): void {
    const projectSettingsPath = this.projectSettingsPathFor(changes, skillsByName);
    withFileLock(this.stateFilePath, () => {
      withFileLock(this.settingsPath, () => {
        if (projectSettingsPath === undefined) {
          this.applyWhileLocked(changes, skillsByName, undefined);
          return;
        }
        withFileLock(projectSettingsPath, () => {
          this.applyWhileLocked(changes, skillsByName, projectSettingsPath);
        });
      });
    });
  }

  /** The project settings path when a change has a project-scope location; fails when untrusted. */
  private projectSettingsPathFor(
    changes: Map<string, DisableMode>,
    skillsByName: Map<string, SkillInfo>,
  ): string | undefined {
    for (const skillName of changes.keys()) {
      const skill = skillsByName.get(skillName);
      if (
        !skill?.locations.some((location) => location.exclusion.scope === SettingsScope.PROJECT)
      ) {
        continue;
      }
      if (this.projectSettingsPath === undefined) {
        throw new Error(
          `Cannot change skill "${skillName}": it comes from the project, whose .pi/settings.json Pi reads only in a trusted project`,
        );
      }
      return this.projectSettingsPath;
    }
    return undefined;
  }

  private applyWhileLocked(
    changes: Map<string, DisableMode>,
    skillsByName: Map<string, SkillInfo>,
    projectSettingsPath: string | undefined,
  ): void {
    const userDoc = readSettingsDocument(this.settingsPath);
    const projectDoc =
      projectSettingsPath === undefined ? undefined : readSettingsDocument(projectSettingsPath);
    const docFor = (scope: SettingsScope): SettingsDocument => {
      if (scope === SettingsScope.USER) {
        return userDoc;
      }
      if (!projectDoc) {
        throw new Error('Project settings are needed but were not opened');
      }
      return projectDoc;
    };

    for (const [skillName, newMode] of changes) {
      const skill = skillsByName.get(skillName);
      if (!skill) {
        continue;
      }
      const disable = newMode === DisableMode.DISABLED;
      for (const { filePath, exclusion } of skill.locations) {
        const doc = docFor(exclusion.scope);
        const update = (entries: string[], baseDir: string): string[] =>
          disable
            ? withExclusion(entries, filePath, baseDir)
            : withoutExclusion(entries, filePath, baseDir);
        if (exclusion.kind === 'package') {
          updatePackageSkills(doc, exclusion.source, skillName, (entries) =>
            update(entries, exclusion.packageRoot),
          );
        } else {
          updateTopLevelSkills(doc, (entries) => update(entries, path.dirname(doc.path)));
        }
        if (!disable) {
          // Earlier versions wrote every -path into the user settings, where Pi
          // ignores it for project and package skills; drop those too.
          updateTopLevelSkills(userDoc, (entries) =>
            withoutExclusion(entries, filePath, this.agentDir),
          );
        }
      }
    }

    const before = new Map<string, boolean | undefined>();
    updateTokenBurdenSettingsWhileLocked(this.stateFilePath, (current): TokenBurdenSettings => {
      for (const name of changes.keys()) {
        before.set(name, current.skillInvocation.get(name));
      }
      return {
        ...current,
        skillInvocation: nextSkillInvocation(current.skillInvocation, changes, skillsByName),
      };
    });

    const written: SettingsDocument[] = [];
    try {
      for (const doc of [userDoc, projectDoc]) {
        if (doc?.changed) {
          writeSettingsDocument(doc);
          written.push(doc);
        }
      }
    } catch (error) {
      // Still under every lock: only this save's changes are put back.
      for (const doc of written) {
        restoreSettingsDocument(doc);
      }
      updateTokenBurdenSettingsWhileLocked(this.stateFilePath, (current): TokenBurdenSettings => {
        const skillInvocation = new Map(current.skillInvocation);
        for (const [name, value] of before) {
          if (value === undefined) {
            skillInvocation.delete(name);
          } else {
            skillInvocation.set(name, value);
          }
        }
        return { ...current, skillInvocation };
      });
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to save settings: ${message}`, { cause: error });
    }
  }
}
