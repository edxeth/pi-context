/**
 * Skill Visibility Store.
 *
 * Persists Skill Visibility State without writing to any SKILL.md:
 *   1. Pi's settings — native `-path` entries for Disabled skills (and a `+path`
 *      when Enabled must override a pattern), in the list Pi reads for each
 *      skill's scope: the user settings.json, the trusted project's
 *      .pi/settings.json, or the package entry's `skills` filter. Pi applies
 *      them at /reload or the next start;
 *   2. pi-context.json — `skills["disable-model-invocation"]`: `true` for
 *      Manual, `false` for Enabled when the skill's SKILL.md ships `true`. The
 *      extension applies this map at runtime (see skill-invocation-override.ts),
 *      from the next message on, in every session that loads the extension.
 *      Sessions and tools without the extension see each skill as its SKILL.md says.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { updateContextSettingsWhileLocked } from './context-settings.js';
import { DisableMode, SettingsScope } from './enums.js';
import { parseFrontmatter } from './skills.js';
import type {
  Settings,
  SkillExclusionTarget,
  SkillInfo,
  SkillLocation,
  ContextSettings,
} from './types.js';
import { isRecord } from './utils.js';
import { withFileLock } from './with-file-lock.js';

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
// Exact entries
// ---------------------------------------------------------------------------

function toPosixPath(input: string): string {
  return input.split(path.sep).join('/');
}

/** An exact entry's path as Pi compares it (normalizeExactPattern in Pi's package manager). */
function normalizeExactEntry(entryPath: string): string {
  const withoutDot =
    entryPath.startsWith('./') || entryPath.startsWith('.\\') ? entryPath.slice(2) : entryPath;
  let normalized = withoutDot;
  if (withoutDot === '~') {
    normalized = os.homedir();
  } else if (withoutDot.startsWith('~/')) {
    normalized = path.join(os.homedir(), withoutDot.slice(2));
  } else if (withoutDot.startsWith('file://')) {
    normalized = fileURLToPath(withoutDot);
  }
  return toPosixPath(normalized);
}

/**
 * Whether an exact `-path`/`+path` entry names this skill file, by Pi's rule
 * (matchesAnyExactPattern): the file, relative to `baseDir` or absolute, and for a
 * SKILL.md also its directory.
 */
function namesFile(entryPath: string, skillFilePath: string, baseDir: string): boolean {
  const normalized = normalizeExactEntry(entryPath);
  const file = path.resolve(skillFilePath);
  if (
    normalized === toPosixPath(path.relative(baseDir, file)) ||
    normalized === toPosixPath(file)
  ) {
    return true;
  }
  if (path.basename(file) !== 'SKILL.md') {
    return false;
  }
  const dir = path.dirname(file);
  return normalized === toPosixPath(path.relative(baseDir, dir)) || normalized === toPosixPath(dir);
}

type EntrySign = '-' | '+';

/** `child` relative to `parent` when it is strictly inside it, else undefined. */
function relativeInside(parent: string, child: string): string | undefined {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative
    : undefined;
}

/**
 * The exact entry for a skill file: its directory for SKILL.md, else the file. In a
 * list with one base dir (a package filter) it is relative to that base when inside
 * it. A top-level `skills` list is matched against several base dirs (the agent dir
 * and ~/.agents for the user; .pi and every ancestor .agents for a project, see
 * addAutoDiscoveredResources in Pi's package-manager.js), where a relative entry
 * would also name a folder of the same name under another base. There the entry
 * names only this path: `~/…` under HOME, which Pi expands (normalizeExactPattern
 * calls normalizePath in Pi's utils/paths.js), else absolute.
 */
function exactEntry(sign: EntrySign, skillFilePath: string, list: EntryList): string {
  const resolved = path.normalize(path.resolve(skillFilePath));
  const subject = path.basename(resolved) === 'SKILL.md' ? path.dirname(resolved) : resolved;
  if (list.singleBase) {
    return `${sign}${relativeInside(list.baseDir, subject) ?? subject}`;
  }
  const underHome = relativeInside(os.homedir(), subject);
  return `${sign}${underHome === undefined ? subject : `~/${toPosixPath(underHome)}`}`;
}

function hasEntry(
  entries: readonly string[],
  sign: EntrySign,
  skillFilePath: string,
  baseDir: string,
): boolean {
  return entries.some(
    (entry) => entry.startsWith(sign) && namesFile(entry.slice(1), skillFilePath, baseDir),
  );
}

/**
 * One list Pi reads exact entries from. In an `autoload: false` package entry the
 * last entry that matches a file decides (applyAutoloadDisabledPatterns), so the
 * list is `ordered`; everywhere else `-path` wins over `+path` over `!pattern`.
 */
interface EntryList {
  entries: string[];
  baseDir: string;
  ordered: boolean;
  /** Pi matches the list against `baseDir` alone (a package filter), not several base dirs. */
  singleBase: boolean;
}

function lastEntryNames(list: EntryList, sign: EntrySign, skillFilePath: string): boolean {
  const last = list.entries.at(-1);
  return (
    last !== undefined &&
    last.startsWith(sign) &&
    namesFile(last.slice(1), skillFilePath, list.baseDir)
  );
}

/**
 * Add the entry so that it decides for the file, unless an entry already does:
 * anywhere in the list, or last in an ordered list. Returns the new entries.
 */
function withEntry(list: EntryList, sign: EntrySign, skillFilePath: string): string[] {
  const decided = list.ordered
    ? lastEntryNames(list, sign, skillFilePath)
    : hasEntry(list.entries, sign, skillFilePath, list.baseDir);
  return decided ? list.entries : [...list.entries, exactEntry(sign, skillFilePath, list)];
}

/**
 * Remove the entries that name the file with this sign. In an ordered list whose
 * last entry is one of them, only that one goes: it is the one `withEntry` added.
 */
function withoutEntry(list: EntryList, sign: EntrySign, skillFilePath: string): string[] {
  if (list.ordered && lastEntryNames(list, sign, skillFilePath)) {
    return list.entries.slice(0, -1);
  }
  return list.entries.filter(
    (entry) => !(entry.startsWith(sign) && namesFile(entry.slice(1), skillFilePath, list.baseDir)),
  );
}

/**
 * Remove only the entry `withEntry` writes for the file, in the form it writes it.
 * In an ordered list only a last such entry goes, as in `withoutEntry`.
 */
function withoutWrittenEntry(list: EntryList, sign: EntrySign, skillFilePath: string): string[] {
  const written = exactEntry(sign, skillFilePath, list);
  if (list.ordered) {
    return list.entries.at(-1) === written ? list.entries.slice(0, -1) : list.entries;
  }
  return list.entries.filter((entry) => entry !== written);
}

function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

// ---------------------------------------------------------------------------
// Settings lists
// ---------------------------------------------------------------------------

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

function findPackageEntry(
  doc: SettingsDocument,
  source: string,
  skillName: string,
): { packages: readonly unknown[]; index: number } {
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
  return { packages, index };
}

/**
 * Whether the user settings' entry of the package keeps the file out with a `-path`. Pi
 * applies a project `autoload: false` entry over the user entry of the same package
 * (findAutoloadDeltaBase in Pi's package manager), so that `-path` still decides once
 * the project's own is gone. Entries are matched by the same source string.
 */
function userEntryExcludes(
  userDoc: SettingsDocument,
  source: string,
  packageRoot: string,
  skillFilePath: string,
): boolean {
  const listed = userDoc.data.packages;
  if (!Array.isArray(listed)) {
    return false;
  }
  const packages: readonly unknown[] = listed;
  return packages.some(
    (entry) =>
      packageSourceOf(entry) === source &&
      isRecord(entry) &&
      Array.isArray(entry.skills) &&
      hasEntry(
        entry.skills.filter((item): item is string => typeof item === 'string'),
        '-',
        skillFilePath,
        packageRoot,
      ),
  );
}

/** Whether the package entry has `"skills": []`, which loads none of its skills. */
function hasEmptySkillsFilter(doc: SettingsDocument, source: string, skillName: string): boolean {
  const { packages, index } = findPackageEntry(doc, source, skillName);
  const entry = packages[index];
  return isRecord(entry) && Array.isArray(entry.skills) && entry.skills.length === 0;
}

/**
 * Change the `skills` filter of the package entry whose source is `source`, as
 * Pi's `pi config` does: a string entry becomes `{ source }` to hold a filter, and
 * goes back to the string when only `source` is left. A filter this save empties
 * held only exact entries, which load every skill, so it is removed rather than
 * left as `[]`, which loads none. An existing `[]` is never changed.
 */
function updatePackageSkills(
  doc: SettingsDocument,
  source: string,
  skillName: string,
  update: (entries: string[], ordered: boolean) => string[],
): void {
  const { packages, index } = findPackageEntry(doc, source, skillName);
  const entry: unknown = packages[index];
  const filter: Record<string, unknown> = isRecord(entry) ? { ...entry } : { source };
  const current = stringList(filter.skills, `the "skills" filter of ${source} in ${doc.path}`);
  const next = update(current, filter.autoload === false);
  if (sameEntries(current, next)) {
    return;
  }
  if (Array.isArray(filter.skills) && current.length === 0) {
    throw new Error(
      `Cannot change skill "${skillName}": package ${source} in ${doc.path} has "skills": [], which loads none of its skills; edit that filter by hand`,
    );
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

/** The list Pi reads the exact entries of one skill location from, as it is now. */
function readLocationEntries(
  doc: SettingsDocument,
  location: SkillLocation,
  skillName: string,
): EntryList {
  let read: EntryList | undefined;
  updateLocationEntries(doc, location, skillName, (list) => {
    read = list;
    return list.entries;
  });
  if (!read) {
    throw new Error(`Cannot read the skill entries for ${location.filePath} in ${doc.path}`);
  }
  return read;
}

/** Whether Pi reads both locations' exact entries from the same list. */
function sameEntryList(a: SkillExclusionTarget, b: SkillExclusionTarget): boolean {
  if (a.scope !== b.scope) {
    return false;
  }
  if (a.kind === 'settings' || b.kind === 'settings') {
    return a.kind === b.kind;
  }
  return a.source === b.source;
}

/** Change the list Pi reads the exact entries of one skill location from. */
function updateLocationEntries(
  doc: SettingsDocument,
  location: SkillLocation,
  skillName: string,
  update: (list: EntryList) => string[],
): void {
  const { exclusion } = location;
  if (exclusion.kind === 'package') {
    updatePackageSkills(doc, exclusion.source, skillName, (entries, ordered) =>
      update({ entries, baseDir: exclusion.packageRoot, ordered, singleBase: true }),
    );
  } else {
    updateTopLevelSkills(doc, (entries) =>
      update({ entries, baseDir: exclusion.baseDir, ordered: false, singleBase: false }),
    );
  }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Write a changed settings file. A file this save would leave as `{}` is removed
 * instead: Pi reads an absent file the same way, and a Disabled → Enabled round
 * trip then leaves no file it created behind. Returns whether the file was removed.
 */
function writeSettingsDocument(doc: SettingsDocument): boolean {
  if (Object.keys(doc.data).length === 0) {
    if (doc.original === undefined) {
      return false;
    }
    fs.rmSync(doc.path, { force: true });
    return true;
  }
  fs.mkdirSync(path.dirname(doc.path), { recursive: true });
  // Pi's format, plus the file's own trailing newline if it had one.
  const newline = doc.original?.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(doc.path, `${JSON.stringify(doc.data, null, 2)}${newline}`);
  return false;
}

/** A file's text before this save; `original` is undefined when it did not exist. */
type FileSnapshot = Pick<SettingsDocument, 'path' | 'original'>;

function snapshotFile(filePath: string): FileSnapshot {
  return {
    path: filePath,
    original: fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined,
  };
}

/** Put a file back as it was before this save; returns the error, if any. */
function restoreFile(file: FileSnapshot): string | undefined {
  try {
    if (file.original === undefined) {
      fs.rmSync(file.path, { force: true });
    } else {
      fs.writeFileSync(file.path, file.original);
    }
    return undefined;
  } catch (error) {
    return `${file.path}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Remove a directory if it is empty; anything in it, or a race, leaves it. */
function removeDirIfEmpty(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // Not empty, already gone, or not ours to remove.
  }
}

/** Whether a change moves the skill into or out of Disabled, the only moves Pi's settings hold. */
function changesExclusion(skill: SkillInfo, newMode: DisableMode): boolean {
  return (newMode === DisableMode.DISABLED) !== (skill.mode === DisableMode.DISABLED);
}

/** Persist Skill Visibility State changes to Pi's settings files and pi-context.json. */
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
   * always in the order pi-context.json, settings.json, then the project's
   * .pi/settings.json when a change needs it. Fresh reads, the computation, the
   * writes and any rollback happen inside them, so a concurrent save can neither
   * interleave nor be undone by this one's rollback. Never writes a SKILL.md.
   *
   * `skillsByName` comes from `loadAllSkills`; each skill's `mode` is its saved mode.
   */
  applyChanges(changes: Map<string, DisableMode>, skillsByName: Map<string, SkillInfo>): void {
    const projectSettingsPath = this.projectSettingsPathFor(changes, skillsByName);
    let removedProjectFile = false;
    withFileLock(this.stateFilePath, () => {
      withFileLock(this.settingsPath, () => {
        if (projectSettingsPath === undefined) {
          this.applyWhileLocked(changes, skillsByName, undefined);
          return;
        }
        withFileLock(projectSettingsPath, () => {
          removedProjectFile = this.applyWhileLocked(changes, skillsByName, projectSettingsPath);
        });
      });
    });
    if (removedProjectFile && projectSettingsPath !== undefined) {
      // The project's .pi/ held only the settings file this save removed.
      removeDirIfEmpty(path.dirname(projectSettingsPath));
    }
  }

  /**
   * The project settings path when a change moves a project-scope skill into or out
   * of Disabled; fails when the project is untrusted.
   */
  private projectSettingsPathFor(
    changes: Map<string, DisableMode>,
    skillsByName: Map<string, SkillInfo>,
  ): string | undefined {
    for (const [skillName, newMode] of changes) {
      const skill = skillsByName.get(skillName);
      if (
        !skill ||
        !changesExclusion(skill, newMode) ||
        !skill.locations.some((location) => location.exclusion.scope === SettingsScope.PROJECT)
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

  /** Returns whether the project settings file was removed. */
  private applyWhileLocked(
    changes: Map<string, DisableMode>,
    skillsByName: Map<string, SkillInfo>,
    projectSettingsPath: string | undefined,
  ): boolean {
    const userDoc = readSettingsDocument(this.settingsPath);
    const projectDoc =
      projectSettingsPath === undefined ? undefined : readSettingsDocument(projectSettingsPath);
    const docFor = (location: SkillLocation): SettingsDocument => {
      if (location.exclusion.scope === SettingsScope.USER) {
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
      if (changesExclusion(skill, newMode)) {
        if (newMode === DisableMode.DISABLED) {
          this.exclude(skill, docFor);
        } else {
          this.include(skill, newMode, docFor, skillsByName);
        }
      }
      if (newMode !== DisableMode.DISABLED) {
        this.removeStaleUserEntries(skill, userDoc);
      }
    }

    // Every file a write was attempted on is restored to its bytes before this save,
    // the failing one too: a failed write may already have truncated it. Still under
    // every lock, so no other writer's change is undone.
    const attempted: FileSnapshot[] = [];
    let removedProjectFile = false;
    try {
      attempted.push(snapshotFile(this.stateFilePath));
      updateContextSettingsWhileLocked(this.stateFilePath, (current): ContextSettings => ({
        ...current,
        skillInvocation: nextSkillInvocation(current.skillInvocation, changes, skillsByName),
      }));
      for (const doc of [userDoc, projectDoc]) {
        if (doc?.changed) {
          attempted.push(doc);
          const removed = writeSettingsDocument(doc);
          removedProjectFile ||= removed && doc === projectDoc;
        }
      }
    } catch (error) {
      const restoreErrors = attempted
        .map((file) => restoreFile(file))
        .filter((message) => message !== undefined);
      const message = error instanceof Error ? error.message : String(error);
      const restoreNote =
        restoreErrors.length > 0 ? `; could not restore ${restoreErrors.join('; ')}` : '';
      throw new Error(`Failed to save settings: ${message}${restoreNote}`, { cause: error });
    }
    return removedProjectFile;
  }

  /**
   * Disabled: a `-path` for every file Pi would otherwise load. `-path` wins over
   * `+path`, `!pattern` and include filters in every list Pi reads, so nothing
   * else is touched and Enabled can take exactly this entry out again.
   */
  private exclude(skill: SkillInfo, docFor: (location: SkillLocation) => SettingsDocument): void {
    for (const location of skill.locations) {
      updateLocationEntries(docFor(location), location, skill.name, (list) =>
        location.enabledWithoutExclusions ||
        hasEntry(list.entries, '+', location.filePath, list.baseDir)
          ? withEntry(list, '-', location.filePath)
          : list.entries,
      );
    }
  }

  /**
   * Enabled or Manual from Disabled. First remove the `-path` entries in the form
   * Disabled writes them; when Pi then loads a file of the skill, every other entry
   * stays, such as one the user wrote to keep out another copy of a duplicate name.
   * Otherwise remove every `-path` entry that names a file of the skill; a relative
   * one can also name another skill's file under another base dir, which then gets
   * an exact `-path` of its own so that it stays out. When a `!pattern`, a package
   * include filter or `[]` would still exclude every file, add a `+path` for the
   * first file that can take one, as `pi config` does. A package's `"skills": []`
   * never gets an entry.
   */
  private include(
    skill: SkillInfo,
    newMode: DisableMode,
    docFor: (location: SkillLocation) => SettingsDocument,
    skillsByName: Map<string, SkillInfo>,
  ): void {
    const restored = skill.locations.filter((location) => {
      let removed = false;
      updateLocationEntries(docFor(location), location, skill.name, (list) => {
        const next = withoutWrittenEntry(list, '-', location.filePath);
        removed = next.length < list.entries.length;
        return next;
      });
      return removed;
    });
    // In an ordered list the last entry that names a file decides; patterns are not
    // matched here, so a -path that is not last counts as overridden.
    const excludedByEntry = (location: SkillLocation, name: string): boolean => {
      const list = readLocationEntries(docFor(location), location, name);
      return list.ordered
        ? lastEntryNames(list, '-', location.filePath)
        : hasEntry(list.entries, '-', location.filePath, list.baseDir);
    };
    if (
      !restored.some(
        (location) => location.enabledWithoutExclusions && !excludedByEntry(location, skill.name),
      )
    ) {
      this.removeEveryExclusion(skill, docFor, skillsByName, excludedByEntry);
    }
    // A project autoload: false entry only changes what the user entry of the same
    // package loads, so a -path there needs a +path here, placed last, to override it.
    for (const location of skill.locations) {
      const { exclusion } = location;
      if (exclusion.kind !== 'package' || exclusion.scope !== SettingsScope.PROJECT) {
        continue;
      }
      const userDoc = docFor({
        ...location,
        exclusion: { ...exclusion, scope: SettingsScope.USER },
      });
      if (userEntryExcludes(userDoc, exclusion.source, exclusion.packageRoot, location.filePath)) {
        updateLocationEntries(docFor(location), location, skill.name, (list) =>
          list.ordered ? withEntry(list, '+', location.filePath) : list.entries,
        );
      }
    }
    if (skill.locations.some((location) => location.enabledWithoutExclusions)) {
      return;
    }
    const target = skill.locations.find(
      (location) =>
        location.exclusion.kind !== 'package' ||
        !hasEmptySkillsFilter(docFor(location), location.exclusion.source, skill.name),
    );
    if (!target) {
      throw new Error(
        `Cannot set skill "${skill.name}" to ${newMode}: its package entry has "skills": [], which loads none of its skills; edit that filter by hand`,
      );
    }
    updateLocationEntries(docFor(target), target, skill.name, (list) =>
      withEntry(list, '+', target.filePath),
    );
  }

  /** Remove every `-path` that names a file of the skill, keeping other skills' files out. */
  private removeEveryExclusion(
    skill: SkillInfo,
    docFor: (location: SkillLocation) => SettingsDocument,
    skillsByName: Map<string, SkillInfo>,
    excludedByEntry: (location: SkillLocation, name: string) => boolean,
  ): void {
    // Files of other skills that Pi reads from the same lists and that a -path keeps out now.
    const keptOut = [...skillsByName.values()]
      .filter((other) => other.name !== skill.name)
      .flatMap((other) =>
        other.locations
          .filter(
            (location) =>
              location.enabledWithoutExclusions &&
              skill.locations.some((own) => sameEntryList(own.exclusion, location.exclusion)),
          )
          .map((location) => ({ name: other.name, location })),
      )
      .filter(({ name, location }) => excludedByEntry(location, name));
    for (const location of skill.locations) {
      updateLocationEntries(docFor(location), location, skill.name, (list) =>
        withoutEntry(list, '-', location.filePath),
      );
    }
    for (const { name, location } of keptOut) {
      updateLocationEntries(docFor(location), location, name, (list) =>
        withEntry(list, '-', location.filePath),
      );
    }
  }

  /**
   * Earlier versions wrote every `-path` into the user settings, where Pi ignores
   * it for project and package skills; drop those entries for this skill.
   */
  private removeStaleUserEntries(skill: SkillInfo, userDoc: SettingsDocument): void {
    for (const location of skill.locations) {
      const { exclusion } = location;
      if (exclusion.kind === 'settings' && exclusion.scope === SettingsScope.USER) {
        continue;
      }
      updateTopLevelSkills(userDoc, (entries) =>
        withoutEntry(
          { entries, baseDir: this.agentDir, ordered: false, singleBase: false },
          '-',
          location.filePath,
        ),
      );
    }
  }
}
