/**
 * Filesystem-based skill discovery.
 *
 * Scans the same directories pi uses to find skills, reads SKILL.md
 * frontmatter, deduplicates by name (first wins), and computes each
 * skill's disable state from settings.json, the extension's
 * `disable-model-invocation` map and frontmatter, in that order.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { parse as parseYaml } from 'yaml';

import { DisableMode, SettingsScope } from './enums.js';
import { estimateTokens } from './parser.js';
import type { LoadSkillsOptions, Settings, SkillExclusionTarget, SkillInfo } from './types.js';
import { getRequiredItem, isRecord } from './utils.js';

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
// Directory scanning
// ---------------------------------------------------------------------------

interface RawSkill {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation: boolean;
}

interface SkillPatternRules {
  excludes: string[];
  forceIncludes: string[];
  forceExcludes: string[];
}

interface ScopedSkillPatternRules extends SkillPatternRules {
  baseDir: string;
}

interface SkillDisableRules extends SkillPatternRules {
  exactPaths: Set<string>;
}

/** One path to scan for skills, and where Pi reads the exclusions of what it finds. */
interface SkillScanTarget {
  path: string;
  exclusion: SkillExclusionTarget;
  /** The package entry's own `skills` filter, for package targets. */
  packageRules?: ScopedSkillPatternRules;
}

interface LocatedSkill extends RawSkill {
  exclusion: SkillExclusionTarget;
  /** Pi's settings for this file's scope exclude it. */
  excluded: boolean;
}

interface IgnoreRule {
  baseDir: string;
  pattern: string;
  negated: boolean;
  directoryOnly: boolean;
  rooted: boolean;
}

const IGNORE_FILE_NAMES = ['.gitignore', '.ignore', '.fdignore'];

function loadRawSkill(filePath: string, skills: RawSkill[], visitedRealPaths: Set<string>): void {
  try {
    let realPath: string;
    try {
      realPath = fs.realpathSync(filePath);
    } catch {
      realPath = filePath;
    }

    if (visitedRealPaths.has(realPath)) {
      return;
    }
    visitedRealPaths.add(realPath);

    const content = fs.readFileSync(filePath, 'utf8');
    const parentDirName = path.basename(path.dirname(filePath));
    const { name, description, disableModelInvocation } = parseFrontmatter(content, parentDirName);

    if (!description) {
      return;
    }

    skills.push({ name, description, filePath, disableModelInvocation });
  } catch {
    // Skip invalid skill files
  }
}

function toPosixPath(input: string): string {
  return input.split(path.sep).join('/');
}

function parseIgnoreRule(line: string, baseDir: string): IgnoreRule | null {
  const trimmed = line.trim();
  if (!trimmed || (trimmed.startsWith('#') && !trimmed.startsWith('\\#'))) {
    return null;
  }

  let pattern = trimmed;
  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith('\\!')) {
    pattern = pattern.slice(1);
  }
  if (pattern.startsWith('\\#')) {
    pattern = pattern.slice(1);
  }

  const rooted = pattern.startsWith('/');
  if (rooted) {
    pattern = pattern.slice(1);
  }

  const directoryOnly = pattern.endsWith('/');
  if (directoryOnly) {
    pattern = pattern.slice(0, -1);
  }

  return {
    baseDir,
    pattern: toPosixPath(pattern),
    negated,
    directoryOnly,
    rooted,
  };
}

function addIgnoreRules(dir: string, rules: IgnoreRule[]): void {
  for (const filename of IGNORE_FILE_NAMES) {
    const ignorePath = path.join(dir, filename);
    if (!fs.existsSync(ignorePath)) {
      continue;
    }

    try {
      const content = fs.readFileSync(ignorePath, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const rule = parseIgnoreRule(line, dir);
        if (rule) {
          rules.push(rule);
        }
      }
    } catch {
      // Ignore unreadable ignore files
    }
  }
}

function ignoreRuleMatches(rule: IgnoreRule, entryPath: string, isDirectory: boolean): boolean {
  if (rule.directoryOnly && !isDirectory) {
    return false;
  }

  const relativePath = toPosixPath(path.relative(rule.baseDir, entryPath));
  if (!relativePath || relativePath.startsWith('../') || relativePath === '..') {
    return false;
  }

  if (rule.rooted || rule.pattern.includes('/')) {
    return relativePath === rule.pattern || relativePath.startsWith(`${rule.pattern}/`);
  }

  return relativePath.split('/').includes(rule.pattern);
}

function isIgnored(entryPath: string, isDirectory: boolean, rules: IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (ignoreRuleMatches(rule, entryPath, isDirectory)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function getEntryKind(
  entry: fs.Dirent,
  entryPath: string,
): { isDirectory: boolean; isFile: boolean } | null {
  let isDirectory = entry.isDirectory();
  let isFile = entry.isFile();
  if (entry.isSymbolicLink()) {
    try {
      const stats = fs.statSync(entryPath);
      isDirectory = stats.isDirectory();
      isFile = stats.isFile();
    } catch {
      return null;
    }
  }

  return { isDirectory, isFile };
}

/** Discover skill documents below one filesystem root without following cycles. */
export function scanSkillDir(
  dir: string,
  skills: RawSkill[],
  visitedRealPaths: Set<string>,
  visitedDirs?: Set<string>,
  includeRootFiles?: boolean,
  ignoreRules?: IgnoreRule[],
): void {
  if (!fs.existsSync(dir)) {
    return;
  }

  const visited = visitedDirs ?? new Set<string>();
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    realDir = dir;
  }
  if (visited.has(realDir)) {
    return;
  }
  visited.add(realDir);

  const rules = ignoreRules ?? [];
  addIgnoreRules(dir, rules);

  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name !== 'SKILL.md') {
        continue;
      }

      const entryPath = path.join(dir, entry.name);
      const kind = getEntryKind(entry, entryPath);
      if (!kind?.isFile || isIgnored(entryPath, false, rules)) {
        continue;
      }

      loadRawSkill(entryPath, skills, visitedRealPaths);
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      if (entry.name === 'node_modules') {
        continue;
      }

      const entryPath = path.join(dir, entry.name);
      const kind = getEntryKind(entry, entryPath);
      if (!kind) {
        continue;
      }

      if (isIgnored(entryPath, kind.isDirectory, rules)) {
        continue;
      }

      if (kind.isDirectory) {
        scanSkillDir(entryPath, skills, visitedRealPaths, visited, false, rules);
      } else if ((includeRootFiles ?? false) && kind.isFile && entry.name.endsWith('.md')) {
        loadRawSkill(entryPath, skills, visitedRealPaths);
      }
    }
  } catch {
    // Skip inaccessible directories
  }
}

function shouldIncludeRootSkillFiles(sourcePath: string): boolean {
  return !toPosixPath(path.normalize(sourcePath)).includes('/.agents/skills');
}

function scanSkillPath(
  sourcePath: string,
  skills: RawSkill[],
  visitedRealPaths: Set<string>,
): void {
  if (!fs.existsSync(sourcePath)) {
    return;
  }

  try {
    const stats = fs.statSync(sourcePath);
    if (stats.isDirectory()) {
      scanSkillDir(
        sourcePath,
        skills,
        visitedRealPaths,
        undefined,
        shouldIncludeRootSkillFiles(sourcePath),
      );
      return;
    }

    if (stats.isFile() && sourcePath.endsWith('.md')) {
      loadRawSkill(sourcePath, skills, visitedRealPaths);
    }
  } catch {
    // Skip inaccessible files/paths
  }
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
// Settings helpers
// ---------------------------------------------------------------------------

function isPatternEntry(entry: string): boolean {
  return (
    entry.startsWith('!') ||
    entry.startsWith('+') ||
    entry.startsWith('-') ||
    entry.includes('*') ||
    entry.includes('?')
  );
}

function resolvePathFromBase(input: string, baseDir: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') {
    return os.homedir();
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

function createSkillDisableRules(settings: Settings, settingsBaseDir: string): SkillDisableRules {
  const rules: SkillDisableRules = {
    exactPaths: new Set<string>(),
    excludes: [],
    forceIncludes: [],
    forceExcludes: [],
  };

  for (const entry of settings.skills ?? []) {
    if (typeof entry !== 'string') {
      continue;
    }

    if (entry.startsWith('!')) {
      rules.excludes.push(entry.slice(1));
      continue;
    }
    if (entry.startsWith('+')) {
      rules.forceIncludes.push(entry.slice(1));
      continue;
    }
    if (entry.startsWith('-')) {
      const rawPath = entry.slice(1);
      const absolutePath = resolvePathFromBase(rawPath, settingsBaseDir);
      rules.exactPaths.add(path.normalize(absolutePath));
      rules.exactPaths.add(path.normalize(path.join(absolutePath, 'SKILL.md')));
      rules.forceExcludes.push(rawPath);
    }
  }

  return rules;
}

function globPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replaceAll(/[$()+./:=?[\\\]^{|}]/g, '\\$&');
  return new RegExp(`^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`);
}

function patternMatchesSkill(
  pattern: string,
  filePath: string,
  skillName: string,
  settingsBaseDir: string,
): boolean {
  const normalizedPattern = toPosixPath(pattern.replace(/^\.\//, ''));
  const normalizedFilePath = toPosixPath(path.normalize(filePath));
  const normalizedDir = toPosixPath(path.dirname(filePath));
  const candidates = [
    skillName,
    path.basename(path.dirname(filePath)),
    normalizedFilePath,
    normalizedDir,
    toPosixPath(path.relative(settingsBaseDir, filePath)),
    toPosixPath(path.relative(settingsBaseDir, path.dirname(filePath))),
  ];

  if (normalizedPattern.includes('*') || normalizedPattern.includes('?')) {
    const matcher = globPatternToRegExp(normalizedPattern);
    return candidates.some((candidate) => matcher.test(candidate));
  }

  return candidates.some(
    (candidate) => candidate === normalizedPattern || candidate.endsWith(`/${normalizedPattern}`),
  );
}

function applyPatternRules(
  disabled: boolean,
  filePath: string,
  skillName: string,
  baseDir: string,
  rules: SkillPatternRules,
): boolean {
  let nextDisabled = disabled;

  if (
    rules.excludes.some((pattern) => patternMatchesSkill(pattern, filePath, skillName, baseDir))
  ) {
    nextDisabled = true;
  }

  if (
    rules.forceIncludes.some((pattern) =>
      patternMatchesSkill(pattern, filePath, skillName, baseDir),
    )
  ) {
    nextDisabled = false;
  }

  if (
    rules.forceExcludes.some((pattern) =>
      patternMatchesSkill(pattern, filePath, skillName, baseDir),
    )
  ) {
    nextDisabled = true;
  }

  return nextDisabled;
}

/** Whether one settings file's `skills` entries exclude a skill file of that scope. */
function isSkillDisabled(
  filePath: string,
  skillName: string,
  rules: SkillDisableRules,
  settingsBaseDir: string,
): boolean {
  const normalized = path.normalize(filePath);
  // Like Pi, an exact directory entry matches only the SKILL.md inside it.
  const dirMatches =
    path.basename(filePath) === 'SKILL.md' && rules.exactPaths.has(path.dirname(filePath));
  const disabled = rules.exactPaths.has(normalized) || dirMatches;

  return applyPatternRules(disabled, filePath, skillName, settingsBaseDir, rules);
}

function getPackageSource(entry: unknown): string | null {
  if (typeof entry === 'string') {
    return entry;
  }
  if (!entry || typeof entry !== 'object') {
    return null;
  }

  if (!('source' in entry)) {
    return null;
  }

  const { source } = entry;
  if (typeof source !== 'string') {
    return null;
  }

  return source;
}

function getPackageSkillPatterns(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object' || !('skills' in entry)) {
    return [];
  }

  const { skills } = entry;
  if (!Array.isArray(skills)) {
    return [];
  }

  return skills.filter((skill): skill is string => typeof skill === 'string');
}

function createScopedSkillPatternRules(
  baseDir: string,
  patterns: string[],
): ScopedSkillPatternRules {
  return {
    baseDir,
    excludes: patterns
      .filter((pattern) => pattern.startsWith('!'))
      .map((pattern) => pattern.slice(1)),
    forceIncludes: patterns
      .filter((pattern) => pattern.startsWith('+'))
      .map((pattern) => pattern.slice(1)),
    forceExcludes: patterns
      .filter((pattern) => pattern.startsWith('-'))
      .map((pattern) => pattern.slice(1)),
  };
}

function isLocalPathLike(source: string): boolean {
  const trimmed = source.trim();
  return (
    trimmed.startsWith('.') ||
    trimmed.startsWith('/') ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed)
  );
}

function parseNpmPackageName(spec: string): string {
  const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
  if (!match) {
    return spec;
  }
  return match[1] ?? spec;
}

/**
 * Candidate roots where Pi installs npm packages, mirroring
 * DefaultPackageManager: <agentDir>/npm/node_modules globally and
 * <cwd>/.pi/npm/node_modules for project-local installs.
 */
function getPiNpmRoots(settingsBaseDir: string): string[] {
  return [
    path.join(settingsBaseDir, 'npm', 'node_modules'),
    path.join(process.cwd(), '.pi', 'npm', 'node_modules'),
  ];
}

function looksLikeGitSource(source: string): boolean {
  return (
    source.startsWith('git:') ||
    source.startsWith('http://') ||
    source.startsWith('https://') ||
    source.startsWith('ssh://') ||
    source.startsWith('git@')
  );
}

function parseGitSource(source: string): { host: string; repoPath: string } | null {
  const trimmed = source.trim();
  const withoutPrefix = trimmed.startsWith('git:') ? trimmed.slice('git:'.length) : trimmed;
  const withoutRef = withoutPrefix.split('#')[0]?.trim() ?? '';

  if (!withoutRef) {
    return null;
  }

  if (
    withoutRef.startsWith('http://') ||
    withoutRef.startsWith('https://') ||
    withoutRef.startsWith('ssh://')
  ) {
    try {
      const parsed = new URL(withoutRef);
      const { host, pathname } = parsed;
      const repoPath = pathname.replace(/^\/+/, '').replace(/\.git$/, '');

      if (!host || !repoPath) {
        return null;
      }

      return { host, repoPath };
    } catch {
      return null;
    }
  }

  if (withoutRef.startsWith('git@')) {
    const atIndex = withoutRef.indexOf('@');
    const colonIndex = withoutRef.indexOf(':');
    if (colonIndex === -1 || colonIndex <= atIndex) {
      return null;
    }

    const host = withoutRef.slice(atIndex + 1, colonIndex);
    const repoPath = withoutRef.slice(colonIndex + 1).replace(/\.git$/, '');

    if (!host || !repoPath) {
      return null;
    }

    return { host, repoPath };
  }

  const firstSlash = withoutRef.indexOf('/');
  if (firstSlash === -1) {
    return null;
  }

  const host = withoutRef.slice(0, firstSlash);
  const repoPath = withoutRef.slice(firstSlash + 1).replace(/\.git$/, '');
  if (!host || !repoPath) {
    return null;
  }

  return { host, repoPath };
}

function resolvePackageRoot(source: string, settingsBaseDir: string): string | null {
  const trimmed = source.trim();

  if (trimmed.startsWith('npm:')) {
    const spec = trimmed.slice('npm:'.length).trim();
    const packageName = parseNpmPackageName(spec);
    const roots = getPiNpmRoots(settingsBaseDir);
    const existing = roots.find((root) => fs.existsSync(path.join(root, packageName)));
    return path.join(existing ?? getRequiredItem(roots, 0), packageName);
  }

  if (looksLikeGitSource(trimmed)) {
    const parsedGit = parseGitSource(trimmed);
    if (!parsedGit) {
      return null;
    }
    return path.join(settingsBaseDir, 'git', parsedGit.host, parsedGit.repoPath);
  }

  if (isLocalPathLike(trimmed)) {
    return resolvePathFromBase(trimmed, settingsBaseDir);
  }

  // Fallback aligns with package-manager behavior for unknown sources.
  return resolvePathFromBase(trimmed, settingsBaseDir);
}

const PI_MANIFEST_RESOURCE_FIELDS = ['extensions', 'skills', 'prompts', 'themes'] as const;

/**
 * Mirrors Pi's DefaultPackageManager: a `pi` manifest that lists any resource
 * decides the package's skills alone; otherwise only `<root>/skills` counts.
 * Pi never scans the package root, so fixtures elsewhere stay out.
 */
function resolvePackageSkillPaths(packageRoot: string): string[] {
  const packageJsonPath = path.join(packageRoot, 'package.json');

  if (fs.existsSync(packageJsonPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      const manifest = isRecord(parsed) && isRecord(parsed.pi) ? parsed.pi : undefined;

      if (manifest && PI_MANIFEST_RESOURCE_FIELDS.some((field) => manifest[field] !== undefined)) {
        const manifestSkills = Array.isArray(manifest.skills) ? manifest.skills : [];
        return manifestSkills
          .filter((entry): entry is string => typeof entry === 'string' && !isPatternEntry(entry))
          .map((entry) => path.resolve(packageRoot, entry));
      }
    } catch {
      // Ignore invalid package.json
    }
  }

  const conventionalSkillsDir = path.join(packageRoot, 'skills');
  return fs.existsSync(conventionalSkillsDir) ? [conventionalSkillsDir] : [];
}

/**
 * The skill paths one settings file adds: plain `skills` entries (excluded by that
 * file's own `skills` list) and packages (excluded by the package entry's filter).
 */
function collectConfiguredSkillSources(
  settings: Settings,
  settingsBaseDir: string,
  scope: SettingsScope,
): SkillScanTarget[] {
  const targets: SkillScanTarget[] = [];

  for (const entry of settings.skills ?? []) {
    if (typeof entry !== 'string') {
      continue;
    }

    const trimmed = entry.trim();
    if (!trimmed || isPatternEntry(trimmed)) {
      continue;
    }

    targets.push({
      path: resolvePathFromBase(trimmed, settingsBaseDir),
      exclusion: { kind: 'settings', scope },
    });
  }

  for (const entry of settings.packages ?? []) {
    const source = getPackageSource(entry);
    if (!source) {
      continue;
    }

    const packageRoot = resolvePackageRoot(source, settingsBaseDir);
    if (!packageRoot) {
      continue;
    }

    const skillPatterns = getPackageSkillPatterns(entry);
    const packageRules =
      skillPatterns.length > 0
        ? createScopedSkillPatternRules(packageRoot, skillPatterns)
        : undefined;
    for (const skillPath of resolvePackageSkillPaths(packageRoot)) {
      targets.push({
        path: skillPath,
        exclusion: { kind: 'package', scope, source, packageRoot },
        ...(packageRules ? { packageRules } : {}),
      });
    }
  }

  return targets;
}

/** Drop repeated paths; the first target for a path wins. */
function uniqueTargets(targets: SkillScanTarget[]): SkillScanTarget[] {
  const seen = new Set<string>();
  const unique: SkillScanTarget[] = [];

  for (const target of targets) {
    const normalized = path.normalize(target.path);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    unique.push(target);
  }

  return unique;
}

// ---------------------------------------------------------------------------
// Ancestor .agents/skills/ directory collection
// ---------------------------------------------------------------------------

function findGitRepoRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      return dir;
    }
    const parent = path.resolve(dir, '..');
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

function collectAncestorAgentsSkillDirs(startDir: string): string[] {
  const dirs: string[] = [];
  const resolved = path.resolve(startDir);
  const gitRoot = findGitRepoRoot(resolved);

  let dir = resolved;
  for (;;) {
    dirs.push(path.join(dir, '.agents', 'skills'));
    if (gitRoot && dir === gitRoot) {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return dirs;
}

// ---------------------------------------------------------------------------
// Main loader
// ---------------------------------------------------------------------------

/**
 * Discover all skills from the filesystem, matching pi scan order.
 *
 * Mode precedence: a Disabled exclusion, then `skillInvocation` (the
 * extension's `disable-model-invocation` map, true = Manual), then frontmatter.
 * A file counts as excluded only by the settings Pi applies to its scope: the
 * user settings for user skills, the project's `.pi/settings.json` for project
 * skills, and the package entry's own `skills` filter for package skills.
 */
export function loadAllSkills(
  settings: Settings,
  options: LoadSkillsOptions,
): { skills: SkillInfo[]; byName: Map<string, SkillInfo> } {
  const { agentDir, cwd, projectTrusted, overrideDirs } = options;
  const skillInvocation: ReadonlyMap<string, boolean> = options.skillInvocation ?? new Map();
  // Pi reads the project settings only in a trusted project.
  const projectSettings: Settings = projectTrusted ? (options.projectSettings ?? {}) : {};
  const baseDirs: Record<SettingsScope, string> = {
    [SettingsScope.USER]: agentDir,
    [SettingsScope.PROJECT]: path.join(cwd, '.pi'),
  };
  const disableRules: Record<SettingsScope, SkillDisableRules> = {
    [SettingsScope.USER]: createSkillDisableRules(settings, baseDirs[SettingsScope.USER]),
    [SettingsScope.PROJECT]: createSkillDisableRules(
      projectSettings,
      baseDirs[SettingsScope.PROJECT],
    ),
  };
  const userTarget = (dir: string): SkillScanTarget => ({
    path: dir,
    exclusion: { kind: 'settings', scope: SettingsScope.USER },
  });
  const projectTarget = (dir: string): SkillScanTarget => ({
    path: dir,
    exclusion: { kind: 'settings', scope: SettingsScope.PROJECT },
  });

  const defaultScanTargets = [
    // Pi loads project skills only from a trusted project.
    ...(projectTrusted
      ? [path.join(cwd, '.pi', 'skills'), ...collectAncestorAgentsSkillDirs(cwd)].map(projectTarget)
      : []),
    // Pi's user skill roots: <agentDir>/skills and ~/.agents/skills.
    userTarget(path.join(agentDir, 'skills')),
    userTarget(path.join(os.homedir(), '.agents', 'skills')),
  ];

  const scanTargets = uniqueTargets([
    ...(overrideDirs?.map(userTarget) ?? defaultScanTargets),
    ...collectConfiguredSkillSources(
      projectSettings,
      baseDirs[SettingsScope.PROJECT],
      SettingsScope.PROJECT,
    ),
    ...collectConfiguredSkillSources(settings, baseDirs[SettingsScope.USER], SettingsScope.USER),
  ]);

  const located: LocatedSkill[] = [];
  const visitedRealPaths = new Set<string>();
  for (const target of scanTargets) {
    const found: RawSkill[] = [];
    scanSkillPath(target.path, found, visitedRealPaths);
    for (const raw of found) {
      const filePath = path.resolve(raw.filePath);
      const { exclusion } = target;
      const excluded =
        exclusion.kind === 'settings'
          ? isSkillDisabled(
              filePath,
              raw.name,
              disableRules[exclusion.scope],
              baseDirs[exclusion.scope],
            )
          : target.packageRules !== undefined &&
            applyPatternRules(
              false,
              filePath,
              raw.name,
              exclusion.packageRoot,
              target.packageRules,
            );
      located.push({ ...raw, exclusion, excluded });
    }
  }

  // Group by name — first occurrence wins.
  const byName = new Map<string, SkillInfo>();
  const locatedByName = new Map<string, LocatedSkill[]>();

  for (const raw of located) {
    const sameName = locatedByName.get(raw.name);
    if (sameName) {
      sameName.push(raw);
      continue;
    }
    locatedByName.set(raw.name, [raw]);
    byName.set(raw.name, {
      name: raw.name,
      description: raw.description,
      filePath: raw.filePath,
      locations: [],
      mode: DisableMode.ENABLED,
      tokens: estimateSkillPromptTokens(raw),
      hasDuplicates: false,
    });
  }

  // Fill in locations and compute mode.
  for (const [name, skill] of byName) {
    const sameName = locatedByName.get(name) ?? [];
    skill.locations = sameName.map((raw) => ({ filePath: raw.filePath, exclusion: raw.exclusion }));
    skill.hasDuplicates = sameName.length > 1;

    const allDisabled = sameName.every((raw) => raw.excluded);
    const hidden = skillInvocation.get(name) ?? sameName[0]?.disableModelInvocation ?? false;
    if (allDisabled) {
      skill.mode = DisableMode.DISABLED;
    } else if (hidden) {
      skill.mode = DisableMode.MANUAL;
    }
  }

  const skills = [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name));
  return { skills, byName };
}
