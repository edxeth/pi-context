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

import { DisableMode } from './enums.js';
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

function getSkillRelativePath(skillFilePath: string, agentDir: string): string {
  const skillDir = path.dirname(skillFilePath);

  if (skillDir.startsWith(`${agentDir}${path.sep}`) || skillDir === agentDir) {
    return path.relative(agentDir, skillDir);
  }

  // Fall back to absolute path.
  return skillDir;
}

function normalizeChangePath(filePath: string): string {
  return path.normalize(path.resolve(filePath));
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

/** Pi's `skills` settings entries after the changes: `-path` for Disabled, none otherwise. */
function nextSkillEntries(
  existingSkills: string[],
  changes: Map<string, DisableMode>,
  skillsByName: Map<string, SkillInfo>,
  settingsBaseDir: string,
  agentDir: string,
): string[] {
  const pathsToDisable = new Set<string>();
  const pathsToUndisable = new Set<string>();

  for (const [skillName, newMode] of changes) {
    const skill = skillsByName.get(skillName);
    if (!skill) {
      continue;
    }
    const target = newMode === DisableMode.DISABLED ? pathsToDisable : pathsToUndisable;
    for (const fp of skill.allPaths) {
      target.add(normalizeChangePath(fp));
    }
  }

  // Remove disable entries for skills set to Enabled or Manual.
  const newSkills: string[] = [];
  for (const entry of existingSkills) {
    if (!entry.startsWith('-')) {
      newSkills.push(entry);
      continue;
    }

    const entryDir = resolvePathFromBase(entry.slice(1), settingsBaseDir);
    const shouldRemove = [...pathsToUndisable].some((fp) => {
      const skillDir = path.dirname(fp);
      return entryDir === skillDir || entryDir === fp;
    });

    if (!shouldRemove) {
      newSkills.push(entry);
    }
  }

  // Add new disable entries.
  const existingDisableDirs = new Set(
    newSkills
      .filter((s) => s.startsWith('-'))
      .map((s) => resolvePathFromBase(s.slice(1), settingsBaseDir)),
  );

  for (const fp of pathsToDisable) {
    const skillDir = path.dirname(fp);
    if (existingDisableDirs.has(skillDir) || existingDisableDirs.has(fp)) {
      continue;
    }

    const relPath = getSkillRelativePath(fp, agentDir);
    newSkills.push(`-${relPath}`);
    existingDisableDirs.add(skillDir);
  }

  return newSkills;
}

function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

/** Persist Skill Visibility State changes to settings.json and pi-token-burden.json. */
export class SkillVisibilityStore {
  private readonly settingsPath: string;
  private readonly stateFilePath: string;
  private readonly agentDir?: string;

  constructor(settingsPath: string, stateFilePath: string, agentDir?: string) {
    this.settingsPath = settingsPath;
    this.stateFilePath = stateFilePath;
    this.agentDir = agentDir;
  }

  /**
   * Apply the changes as one transaction: both locks are held for the whole
   * save, always in the order pi-token-burden.json, then settings.json (the
   * migration uses the same order). Fresh reads, the computation, both writes
   * and any rollback happen inside them, so a concurrent save can neither
   * interleave nor be undone by this one's rollback. Never writes a SKILL.md.
   */
  applyChanges(changes: Map<string, DisableMode>, skillsByName: Map<string, SkillInfo>): void {
    const agentDir = this.agentDir ?? path.join(process.env.HOME ?? '', '.pi', 'agent');
    withFileLock(this.stateFilePath, () => {
      withFileLock(this.settingsPath, () => {
        this.applyWhileLocked(changes, skillsByName, agentDir);
      });
    });
  }

  private applyWhileLocked(
    changes: Map<string, DisableMode>,
    skillsByName: Map<string, SkillInfo>,
    agentDir: string,
  ): void {
    const settings = loadSettings(this.settingsPath);
    const existingSkills = settings.skills ?? [];
    const newSkills = nextSkillEntries(
      existingSkills,
      changes,
      skillsByName,
      path.dirname(this.settingsPath),
      agentDir,
    );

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

    if (sameEntries(existingSkills, newSkills)) {
      return;
    }
    try {
      settings.skills = newSkills;
      saveSettings(settings, this.settingsPath);
    } catch (error) {
      // Still under both locks: only this save's entries are put back.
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
