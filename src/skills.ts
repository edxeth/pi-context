/**
 * Skill discovery through Pi's own resolver.
 *
 * Pi's `DefaultPackageManager.resolve()` lists every skill file Pi would load at
 * /reload, in Pi's source order, with its scope, its source (settings, auto
 * directory or package), the base directory of its relative entries, and
 * whether Pi's settings exclude it. This module reads each file's frontmatter,
 * groups the files by skill name (first wins, as in Pi), and computes each
 * skill's mode from Pi's exclusion, the extension's `disable-model-invocation`
 * map and frontmatter, in that order.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { DefaultPackageManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { ResolvedResource } from '@earendil-works/pi-coding-agent';
import { parse as parseYaml } from 'yaml';

import { DisableMode, SettingsScope } from './enums.js';
import { estimateTokens } from './parser.js';
import type { LoadSkillsOptions, SkillExclusionTarget, SkillInfo } from './types.js';
import { isRecord } from './utils.js';

// ---------------------------------------------------------------------------
// Frontmatter parsing
// ---------------------------------------------------------------------------

interface FrontmatterResult {
  name: string;
  description: string;
  disableModelInvocation: boolean;
}

/** Decode the skill fields used by discovery from a SKILL.md document. */
export function parseFrontmatter(content: string, fallbackName: string): FrontmatterResult {
  if (!content.startsWith('---')) {
    return {
      name: fallbackName,
      description: '',
      disableModelInvocation: false,
    };
  }

  const normalized = content.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const endIndex = normalized.indexOf('\n---', 3);
  if (endIndex === -1) {
    return {
      name: fallbackName,
      description: '',
      disableModelInvocation: false,
    };
  }

  try {
    const parsed: unknown = parseYaml(normalized.slice(4, endIndex));
    const frontmatter = isRecord(parsed) ? parsed : {};

    const nameValue = frontmatter.name;
    const descriptionValue = frontmatter.description;
    const disableModelInvocationValue = frontmatter['disable-model-invocation'];

    return {
      name: typeof nameValue === 'string' ? nameValue : fallbackName,
      description: typeof descriptionValue === 'string' ? descriptionValue : '',
      disableModelInvocation: disableModelInvocationValue === true,
    };
  } catch {
    return {
      name: fallbackName,
      description: '',
      disableModelInvocation: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Skill files
// ---------------------------------------------------------------------------

interface RawSkill {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation: boolean;
}

// ---------------------------------------------------------------------------
// Token estimation for skill prompt entries
// ---------------------------------------------------------------------------

/** Escape one value for the model-facing skill-catalog XML. */
function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Render one skill as its model-facing XML catalog entry. */
export function formatSkillPromptEntry(skill: {
  name: string;
  description: string;
  filePath: string;
}): string {
  return [
    '  <skill>',
    `    <name>${escapeXml(skill.name)}</name>`,
    `    <description>${escapeXml(skill.description)}</description>`,
    `    <location>${escapeXml(skill.filePath)}</location>`,
    '  </skill>',
  ].join('\n');
}

/** Count one model-facing skill catalog entry. */
export function estimateSkillPromptTokens(skill: {
  name: string;
  description: string;
  filePath: string;
}): number {
  return estimateTokens(formatSkillPromptEntry(skill));
}

// ---------------------------------------------------------------------------
// Pi's resolver
// ---------------------------------------------------------------------------

type PiSettings = ReturnType<SettingsManager['getGlobalSettings']>;
type PiSettingsStorage = Parameters<typeof SettingsManager.fromStorage>[0];

/**
 * Pi's resolved skill files for these settings. Missing git and npm packages are
 * skipped, never installed: Pi installs them itself at /reload or startup.
 */
async function resolveSkillFiles(
  settingsManager: SettingsManager,
  options: LoadSkillsOptions,
): Promise<ResolvedResource[]> {
  const packageManager = new DefaultPackageManager({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    commandOutput: 'capture',
  });
  const resolved = await packageManager.resolve(() => Promise.resolve('skip'));
  return resolved.skills;
}

function isExclusionEntry(entry: unknown): boolean {
  return typeof entry === 'string' && entry.startsWith('-');
}

/**
 * The same settings without any `-path` entry in a top-level `skills` list or a
 * package's `skills` filter. A package filter emptied this way held only
 * exclusions, which means "every skill", so the key goes rather than become `[]`.
 */
function settingsWithoutExclusions(settings: PiSettings): PiSettings {
  const next: PiSettings = { ...settings };
  if (Array.isArray(settings.skills)) {
    next.skills = settings.skills.filter((entry) => !isExclusionEntry(entry));
  }
  if (Array.isArray(settings.packages)) {
    next.packages = settings.packages.map((entry) => {
      if (typeof entry === 'string' || !Array.isArray(entry.skills) || entry.skills.length === 0) {
        return entry;
      }
      const { skills, ...rest } = entry;
      const kept = skills.filter((skill) => !isExclusionEntry(skill));
      return kept.length > 0 ? { ...rest, skills: kept } : rest;
    });
  }
  return next;
}

/** Read-only settings storage that serves fixed user and project settings. */
function fixedSettingsStorage(global: PiSettings, project: PiSettings): PiSettingsStorage {
  const texts = { global: JSON.stringify(global), project: JSON.stringify(project) };
  return {
    withLock: (scope, read) => {
      read(texts[scope]);
    },
  };
}

function settingsScopeOf(resource: ResolvedResource): SettingsScope | undefined {
  if (resource.metadata.scope === 'user') {
    return SettingsScope.USER;
  }
  if (resource.metadata.scope === 'project') {
    return SettingsScope.PROJECT;
  }
  return undefined;
}

/** Where Pi reads the `+path`/`-path` entries for one resolved skill file. */
function exclusionTargetOf(
  resource: ResolvedResource,
  scope: SettingsScope,
  options: LoadSkillsOptions,
): SkillExclusionTarget | undefined {
  const { metadata } = resource;
  if (metadata.origin === 'package') {
    const packageRoot = metadata.packageRoot ?? metadata.baseDir;
    return packageRoot === undefined
      ? undefined
      : { kind: 'package', scope, source: metadata.source, packageRoot };
  }
  // Auto-discovered files carry their base (agent dir, ~/.agents, <cwd>/.pi or an
  // ancestor .agents); files from a settings `skills` path use that file's directory.
  const settingsDir =
    scope === SettingsScope.USER ? options.agentDir : path.join(options.cwd, '.pi');
  return { kind: 'settings', scope, baseDir: metadata.baseDir ?? settingsDir };
}

interface ResolvedSkill extends RawSkill {
  enabled: boolean;
  enabledWithoutExclusions: boolean;
  exclusion: SkillExclusionTarget;
}

function readRawSkill(filePath: string): RawSkill | undefined {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const parentDirName = path.basename(path.dirname(filePath));
    const { name, description, disableModelInvocation } = parseFrontmatter(content, parentDirName);
    // Pi's loader skips a skill whose description is empty after trimming.
    return description.trim() === ''
      ? undefined
      : { name, description, filePath, disableModelInvocation };
  } catch {
    // Pi skips a skill file it cannot read, too.
    return undefined;
  }
}

function realPathOf(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

// ---------------------------------------------------------------------------
// Main loader
// ---------------------------------------------------------------------------

/**
 * Discover every skill Pi would load at /reload, Disabled ones included.
 *
 * Pi's resolver reads the user settings, and the project's `.pi/settings.json`
 * only in a trusted project. Mode precedence: Disabled (Pi excludes every file of
 * the skill), then `skillInvocation` (the extension's `disable-model-invocation`
 * map, true = Manual), then frontmatter.
 */
export async function loadAllSkills(
  options: LoadSkillsOptions,
): Promise<{ skills: SkillInfo[]; byName: Map<string, SkillInfo> }> {
  const skillInvocation: ReadonlyMap<string, boolean> = options.skillInvocation ?? new Map();
  const settingsManager = SettingsManager.create(options.cwd, options.agentDir, {
    projectTrusted: options.projectTrusted,
  });
  const resolved = await resolveSkillFiles(settingsManager, options);
  // The same resolution without the -path entries of one settings file: whether each
  // file of that scope loads once its own exclusions are gone, so that Enabled knows
  // when it also needs a +path. The other file keeps its entries, as it does on a save:
  // Pi applies a project `autoload: false` package entry over the user entry of the
  // same package, whose -path then still decides.
  const global = settingsManager.getGlobalSettings();
  const project = settingsManager.getProjectSettings();
  const enabledWithout = async (
    globalSettings: PiSettings,
    projectSettings: PiSettings,
  ): Promise<Map<string, boolean>> => {
    const manager = SettingsManager.fromStorage(
      fixedSettingsStorage(globalSettings, projectSettings),
      { projectTrusted: options.projectTrusted },
    );
    const resources = await resolveSkillFiles(manager, options);
    return new Map(resources.map((resource) => [resource.path, resource.enabled]));
  };
  const enabledWithoutExclusions = {
    [SettingsScope.USER]: await enabledWithout(settingsWithoutExclusions(global), project),
    [SettingsScope.PROJECT]: await enabledWithout(global, settingsWithoutExclusions(project)),
  };

  const located: ResolvedSkill[] = [];
  const visitedRealPaths = new Set<string>();
  for (const resource of resolved) {
    const scope = settingsScopeOf(resource);
    const exclusion = scope === undefined ? undefined : exclusionTargetOf(resource, scope, options);
    const realPath = realPathOf(resource.path);
    if (!exclusion || visitedRealPaths.has(realPath)) {
      continue;
    }
    const raw = readRawSkill(resource.path);
    if (!raw) {
      continue;
    }
    visitedRealPaths.add(realPath);
    located.push({
      ...raw,
      enabled: resource.enabled,
      enabledWithoutExclusions:
        enabledWithoutExclusions[exclusion.scope].get(resource.path) ?? false,
      exclusion,
    });
  }

  // Group by name — first occurrence wins, as in Pi.
  const locatedByName = new Map<string, ResolvedSkill[]>();
  for (const raw of located) {
    const sameName = locatedByName.get(raw.name);
    if (sameName) {
      sameName.push(raw);
    } else {
      locatedByName.set(raw.name, [raw]);
    }
  }

  const byName = new Map<string, SkillInfo>();
  for (const [name, sameName] of locatedByName) {
    const [first] = sameName;
    if (!first) {
      continue;
    }
    const allExcluded = sameName.every((raw) => !raw.enabled);
    const hidden = skillInvocation.get(name) ?? first.disableModelInvocation;
    byName.set(name, {
      name,
      description: first.description,
      filePath: first.filePath,
      locations: sameName.map((raw) => ({
        filePath: raw.filePath,
        enabled: raw.enabled,
        enabledWithoutExclusions: raw.enabledWithoutExclusions,
        exclusion: raw.exclusion,
      })),
      mode: allExcluded ? DisableMode.DISABLED : hidden ? DisableMode.MANUAL : DisableMode.ENABLED,
      tokens: estimateSkillPromptTokens(first),
      hasDuplicates: sameName.length > 1,
    });
  }

  const skills = [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name));
  return { skills, byName };
}
