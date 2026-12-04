import type { Skill } from '@earendil-works/pi-coding-agent';

import type { DisableMode, ToolEnvelope } from './enums.js';

/** One model-facing skill catalog entry parsed from the system prompt. */
export interface SkillEntry {
  name: string;
  description: string;
  location: string;
  chars: number;
  tokens: number;
}

/** Minimal row shape accepted by fuzzy filtering. */
export interface FilterItem {
  label: string;
  tokens: number;
}

/** One labeled width allocation in the token-budget bar. */
export interface BarSegment {
  label: string;
  width: number;
}

/** Serialized token cost for one active or inactive tool definition. */
export interface ToolEntry {
  name: string;
  chars: number;
  tokens: number;
  content: string;
}

/** Active, inactive, and provider-specific tool-definition costs. */
interface ToolSectionData {
  active: ToolEntry[];
  inactive: ToolEntry[];
  variants?: ToolEntry[];
  countedEnvelope?: ToolEnvelope;
}

/** One measured Budget Section and its optional drill-down data. */
export interface PromptSection {
  label: string;
  chars: number;
  tokens: number;
  /** Raw text of this section from the system prompt. */
  content?: string;
  /** Exact source file to edit when this section is file-backed. */
  editPath?: string;
  tools?: ToolSectionData;
  children?: {
    label: string;
    chars: number;
    tokens: number;
    content?: string;
    editPath?: string;
  }[];
}

/** Complete Token Budget Pipeline result for one assembled prompt. */
export interface ParsedPrompt {
  sections: PromptSection[];
  totalChars: number;
  totalTokens: number;
  skills: SkillEntry[];
  /** Whether Pi's prompt string contains a measurable skill-catalog span. */
  skillsCatalogPresent?: boolean;
  /**
   * Where Pi's native `<skills>` section sits in the measured prompt, right
   * before its `<cwd>` section (an empty span when the prompt has no catalog
   * there), with the section's measured tokens. Skill toggle predictions
   * re-render only this span. Absent when the parser could not locate it.
   */
  skillsSlot?: SkillsSlot;
}

/** The measured prompt and the span of Pi's native skill catalog in it. */
export interface SkillsSlot {
  readonly prompt: string;
  readonly start: number;
  readonly end: number;
  readonly tokens: number;
}

/** Structured prompt inputs exposed by current Pi command contexts. */
export interface SystemPromptOptions {
  customPrompt?: string;
  appendSystemPrompt?: string;
  cwd: string;
  contextFiles?: { path: string; content: string }[];
  skills?: SystemPromptSkill[];
  selectedTools?: string[];
  hiddenTools?: string[];
}

/** Skill metadata returned by Pi's structured system-prompt options. */
export interface SystemPromptSkill {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation: boolean;
}

/** Item displayed in the interactive table (section or child). */
export interface TableItem {
  label: string;
  tokens: number;
  chars: number;
  /** Percentage of total system prompt tokens. */
  pct: number;
  /** Whether this item can be drilled into (has children). */
  drillable: boolean;
  /** Raw text of this section from the system prompt. */
  content?: string;
  /** Exact source file to edit when this row is file-backed. */
  editPath?: string;
  tools?: ToolSectionData;
  /** Children shown when drilling down. */
  children?: TableItem[];
}

// ---------------------------------------------------------------------------
// Skill toggle types
// ---------------------------------------------------------------------------

/** Discovered skill metadata plus its current visibility and token cost. */
export interface SkillInfo {
  name: string;
  description: string;
  filePath: string;
  allPaths: string[];
  mode: DisableMode;
  tokens: number;
  hasDuplicates: boolean;
}

/** Render-ready skill row including pending-session state. */
export interface SkillManagementRow {
  skill: SkillInfo;
  label: string;
  mode: DisableMode;
  hasChanged: boolean;
  hasDuplicates: boolean;
  tokens: number;
}

/** Pi settings fields used by skill discovery and visibility persistence. */
export interface Settings {
  skills?: string[];
  packages?: unknown[];
  [key: string]: unknown;
}

/** Result emitted when the user exits a Skill Management Session. */
export interface SkillToggleResult {
  applied: boolean;
  changes: Map<string, DisableMode>;
}

/** Observable save outcome returned to the command handler. */
export type SkillSaveOutcome =
  | { ok: true; saved: false }
  | { ok: true; saved: true; summary: string }
  | { ok: false; saved: false; errorMessage: string };

// ---------------------------------------------------------------------------
// Extension settings file (pi-token-burden.json)
// ---------------------------------------------------------------------------

/** One problem found while reading pi-token-burden.json. */
export interface SettingsProblem {
  readonly level: 'error' | 'warning';
  readonly message: string;
}

/** Decoded content of pi-token-burden.json. */
export interface TokenBurdenSettings {
  /** Skill name to `disable-model-invocation` value; an absent name leaves it to SKILL.md. */
  readonly skillInvocation: ReadonlyMap<string, boolean>;
  /** Tools switched off in the Tools view, without the leading `-`. */
  readonly disabledTools: readonly string[];
}

/** Settings plus the problems found; settings are empty when any problem is an error. */
export interface SettingsReadResult {
  readonly settings: TokenBurdenSettings;
  readonly problems: readonly SettingsProblem[];
}

/** What one legacy-settings migration did; `migrated` is false when no old key was moved. */
export interface MigrationReport {
  readonly migrated: boolean;
  /** SKILL.md files the old line was removed from. */
  readonly cleanedFiles: readonly string[];
  /** SKILL.md files left alone because their committed HEAD ships the line. */
  readonly authorShippedFiles: readonly string[];
  readonly problems: readonly SettingsProblem[];
}

/** Inputs of one legacy-settings migration run. */
export interface MigrationInput {
  /** Pi's settings.json. */
  readonly settingsPath: string;
  /** The extension's pi-token-burden.json. */
  readonly stateFilePath: string;
  /** SKILL.md path of each discovered skill, by name; called only when old Manual names exist. */
  readonly discoverSkillFiles: () => ReadonlyMap<string, string>;
}

/** Where to look for skills; mirrors the inputs of Pi's own skill discovery. */
export interface LoadSkillsOptions {
  /** Pi's agent directory (`getAgentDir()`, honours PI_CODING_AGENT_DIR): user skills, settings base, packages. */
  agentDir: string;
  /** The session's working directory (`ctx.cwd`): root of project skills. */
  cwd: string;
  /** `ctx.isProjectTrusted()`: Pi loads project skills only when true. */
  projectTrusted: boolean;
  /** Scan only these paths instead of the default roots (tests). */
  overrideDirs?: string[];
  /** The extension's `disable-model-invocation` map. */
  skillInvocation?: ReadonlyMap<string, boolean>;
}

/** The skill fields Pi's catalog renders. */
export type PromptSkill = Pick<
  Skill,
  'name' | 'description' | 'filePath' | 'disableModelInvocation'
>;

/** Tool selection that decides whether and how Pi renders the skill catalog. */
export interface PromptToolSelection {
  readonly selectedTools?: readonly string[];
  readonly hiddenTools?: readonly string[];
}
