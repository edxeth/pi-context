import type { SystemMessage, Tool } from '@earendil-works/pi-ai';
import type { Skill } from '@earendil-works/pi-coding-agent';

import type { DisableMode, SettingsScope, ToolEnvelope } from './enums.js';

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

/** One drill-down row of a Budget Section. */
export interface PromptSectionChild {
  label: string;
  chars: number;
  tokens: number;
  content?: string;
  editPath?: string;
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
  /** One line shown above the drill-down rows. */
  note?: string;
  tools?: ToolSectionData;
  children?: PromptSectionChild[];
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
  /** One-line tool snippets Pi lists in `<tools>`, keyed by tool name. */
  toolSnippets?: Record<string, string>;
  /** Guideline bullets each tool adds to `<rules>`, keyed by tool name. */
  toolGuidelines?: Record<string, string[]>;
  /** Guideline bullets added to `<rules>`. */
  promptGuidelines?: string[];
  /** Tagged sections keyed by name; an empty text leaves Pi's own section. */
  sections?: Record<string, string>;
}

/** Skill metadata returned by Pi's structured system-prompt options. */
export interface SystemPromptSkill {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation: boolean;
}

// ---------------------------------------------------------------------------
// Request Snapshot types
// ---------------------------------------------------------------------------

/** System and conversation text read from a provider request payload. */
export interface PayloadTexts {
  /** Text the payload sends as system or developer instructions, in payload order. */
  readonly system: readonly string[];
  /** Text of user and tool-result entries, in payload order. */
  readonly conversation: readonly string[];
  /** The payload is Pi's transcript itself (pi-messages): `system` is its current prompt. */
  readonly transcript?: true;
}

/** What pi-token-burden keeps of a provider payload: its measurement, never the object. */
export interface CapturedPayload {
  /** Text of the payload; undefined when its shape is unknown. */
  readonly texts: PayloadTexts | undefined;
  /** Tool declarations of the payload, copied; undefined when its shape is unknown. */
  readonly tools: PayloadTools | undefined;
}

/** A tool entry an earlier payload of the session sent, with the declaration it was made from. */
export interface SentToolEntry {
  readonly name: string;
  /** `JSON.stringify(toToolDeclaration(tool))` of the declaration. */
  readonly declaration: string;
  /** The entry as sent, without a cache marker. */
  readonly entry: unknown;
}

/** Tool declarations read from a provider request payload. */
export interface PayloadTools {
  /** Names of the tools the payload declares anywhere, at the top level or in the conversation. */
  readonly names: ReadonlySet<string>;
  /** Each value that carries tool declarations or tool changes, as sent. */
  readonly pieces: readonly unknown[];
  /** Role of the message list's first system or developer message: the role of Pi's tool notices. */
  readonly systemRole?: string;
  /** The cache marker on the conversation's last block (Anthropic `cache_control`), if any. */
  readonly cacheControl?: unknown;
}

/** Provider-reported input of one request, from the assistant message's usage. */
export interface ReportedInput {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** The model of a captured request: which API serialized it and how. */
export interface SnapshotModel {
  readonly api?: string;
  readonly provider?: string;
  readonly contextWindow?: number;
  /** Whether the API keeps later system messages in place instead of collapsing them into one. */
  readonly inPlaceSystemMessages: boolean;
}

/**
 * The last model request, as pi-token-burden's hooks saw it. Taken on every request and
 * immutable: it holds copies, never an object a handler can change afterwards. The report
 * computes from it only when it opens.
 */
export interface RequestSnapshot {
  readonly takenAt: number;
  /**
   * The request transcript at pi-token-burden's `context_with_system` handler: system
   * messages copied whole, other messages by role only. Pi's own conversation is read
   * from the session at `leafId`.
   */
  readonly messages: readonly (SystemMessage | { readonly role: string })[];
  /** Session leaf when the request was built: Pi's own prompt state is the branch up to it. */
  readonly leafId: string | null;
  /** Prompt text a `before_agent_start` handler forced for the run, if any. */
  readonly forcedPrompt: string | undefined;
  /**
   * Tools the run's first turn left out of its declarations (`prepareLoadout` hidden
   * declarations). Later turns run the loadout again; the payload's declarations tell
   * them apart, and this is used only when the payload's shape is unknown.
   */
  readonly hiddenTools: readonly string[];
  /** Whether Pi's converter replaced images with a placeholder (`images.blockImages`). */
  readonly blockImages: boolean;
  /**
   * `pi.getActiveTools()` at the request: the request's loadout in Pi's order, which orders
   * Pi's own <tools> and <rules>. Pi keeps the order of tools that stay active and appends
   * a tool turned on, also one turned off and on again before the request, while the
   * transcript keeps the order the tools were first declared in.
   */
  readonly activeTools: readonly string[];
  readonly model: SnapshotModel;
  /**
   * Pi's base prompt options for the request, copied: taken with the request when
   * pi-token-burden can read them then, otherwise when the report first opens.
   */
  readonly baseOptions?: SystemPromptOptions;
  /** pi-token-burden's Manual/Enabled map the run applied (Skill Invocation Override). */
  readonly skillInvocation: ReadonlyMap<string, boolean>;
  /**
   * The provider payload at pi-token-burden's last `before_provider_request` call for the
   * request (a retry calls it again), measured when it was sent.
   */
  readonly payload?: CapturedPayload;
  /**
   * The latest entry each tool got in this session's payloads for the same model, up to this
   * request: how the payload writes a declaration that the last payload no longer holds.
   */
  readonly sentToolEntries?: readonly SentToolEntry[];
  /** What the provider reported for the request's input, once the response ended. */
  readonly reportedInput?: ReportedInput;
}

/** What one Request Snapshot holds, resolved for the report. */
export interface RequestReportInput {
  /**
   * Pi's own prompt sections for the request's head, before any extension changed them:
   * for a request that keeps its head in place (`inPlaceSystemMessages`, no forced
   * prompt) the head as Pi built it, otherwise Pi's current prompt.
   */
  readonly piSections: Readonly<Record<string, string>>;
  /** The request transcript at pi-token-burden's `context_with_system` handler. */
  readonly requestMessages: readonly (SystemMessage | { readonly role: string })[];
  readonly forcedPrompt: string | undefined;
  /** Tools whose declarations the request left out. */
  readonly hiddenTools: readonly string[];
  readonly inPlaceSystemMessages: boolean;
  /** Text of the provider payload; undefined when none was captured or its shape is unknown. */
  readonly payload: PayloadTexts | undefined;
  /** Tool declarations of the provider payload; undefined when its shape is unknown. */
  readonly payloadTools?: PayloadTools;
  /** Pi's own conversation texts, as Pi's converter sends them, before any handler. */
  readonly piConversation: readonly string[];
  /**
   * Pi's sections of an in-place head whose text other extensions' changes cannot be
   * separated from (`unseparableSections`).
   */
  readonly unseparableSections?: readonly string[];
}

/** The parts of the Token Budget Pipeline a Request Snapshot yields. */
export interface RequestReport {
  /** Pi's own prompt for the request: what Pi rendered before any extension changed it. */
  readonly piPrompt: string;
  /** The Extensions Budget Section: every change extensions made, net. */
  readonly extensions: PromptSection;
  /** The patches an in-place request sends after its head, one child each, as sent. */
  readonly promptUpdates?: PromptSection;
  /** Pi's sections whose first-prompt text holds other extensions' changes, inseparably. */
  readonly unseparableSections?: readonly string[];
  /** Tool declarations the request carries, as declared. */
  readonly declaredTools: readonly DeclaredTool[];
  /** Everything the payload sends to declare tools, tool history included. */
  readonly toolWire?: { readonly tokens: number; readonly chars: number; readonly content: string };
  /** Tokens the extension changes add and remove; a replacement counts in both. */
  readonly extensionTotals: { readonly added: number; readonly removed: number };
  /** Pi's own conversation texts the request carries (all of them when the payload is unread). */
  readonly piConversationSent: readonly string[];
}

/** Pi's own skill catalog for the saved settings, as the parser reads it. */
export interface SavedSkillCatalog {
  readonly skills: SkillEntry[];
  readonly catalogPresent: boolean;
}

/** One tool declaration as the model receives it. */
interface DeclaredTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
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
  /** One line shown above the drill-down rows. */
  note?: string;
  tools?: ToolSectionData;
  /** Children shown when drilling down. */
  children?: TableItem[];
}

// ---------------------------------------------------------------------------
// Skill toggle types
// ---------------------------------------------------------------------------

/**
 * Where Pi reads the exact `-path` and `+path` entries for one skill file, as
 * Pi's resolver reports it, so that Disabled takes effect at /reload. Pi applies a
 * scope's `skills` entries only to skills of that scope, and a package's skills
 * only through that package's own entry.
 */
export type SkillExclusionTarget =
  /** The top-level `skills` list of that scope's settings file; relative entries resolve from `baseDir`. */
  | { kind: 'settings'; scope: SettingsScope; baseDir: string }
  /** The `skills` filter of the `packages` entry whose `source` is `source`, paths relative to `packageRoot`. */
  | { kind: 'package'; scope: SettingsScope; source: string; packageRoot: string };

/** One file that provides a skill, and where Pi reads its exclusion. */
export interface SkillLocation {
  filePath: string;
  /** Pi loads this file at /reload. */
  enabled: boolean;
  /** Pi would load this file if no `-path` entry named it (a `!pattern`, a package's include filter or `[]` can still exclude it). */
  enabledWithoutExclusions: boolean;
  exclusion: SkillExclusionTarget;
}

/** Discovered skill metadata plus its current visibility and token cost. */
export interface SkillInfo {
  name: string;
  description: string;
  filePath: string;
  /** Every file that provides this skill name, first one first. */
  locations: SkillLocation[];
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
  /** The mode applies only after /reload (moved into or out of Disabled). */
  afterReload: boolean;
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
  readonly discoverSkillFiles: () => Promise<ReadonlyMap<string, string>>;
}

/** Where to look for skills; mirrors the inputs of Pi's own skill discovery. */
export interface LoadSkillsOptions {
  /** Pi's agent directory (`getAgentDir()`, honours PI_CODING_AGENT_DIR): user skills, settings base, packages. */
  agentDir: string;
  /** The session's working directory (`ctx.cwd`): root of project skills. */
  cwd: string;
  /** `ctx.isProjectTrusted()`: Pi reads `<cwd>/.pi/settings.json` and loads project skills only when true. */
  projectTrusted: boolean;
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

/** The measured request, as the next request starts from it. */
export interface MeasuredRequestState {
  /** The request transcript (`RequestSnapshot.messages`). */
  readonly messages: RequestSnapshot['messages'];
  readonly forcedPrompt: string | undefined;
  /** Whether the model keeps later system messages in place. */
  readonly inPlace: boolean;
  /** Pi's own sections for the request, rendered for its loadout: not the head's. */
  readonly piSections: Readonly<Record<string, string>>;
  /** The payload's tool declarations; undefined when its shape is unknown. */
  readonly payloadTools: PayloadTools | undefined;
  /** Whether the payload is Pi's transcript itself (`pi-messages`). */
  readonly transcriptPayload: boolean;
  /** Tools whose declarations the request left out (`prepareLoadout`). */
  readonly hiddenTools: readonly string[];
  /** See `RequestSnapshot.sentToolEntries`. */
  readonly sentToolEntries?: readonly SentToolEntry[];
}

/** What the user's changes make of the next request on Pi's side. */
export interface NextRequestChange {
  /** Pi's own sections for the next request; undefined when Pi's options are unknown. */
  readonly piSections: Readonly<Record<string, string>> | undefined;
  /** The tools the next request declares, in Pi's order, without hidden declarations. */
  readonly declaredTools: readonly Tool[];
  /** Why the next request's tool declarations cannot be predicted; they are then left out. */
  readonly toolsNotPredicted?: string;
}

/**
 * A tool as `pi.getAllTools()` lists it: no `constrainedSampling`, and the registered
 * description, which a `prepareLoadout` hook may rewrite in the declaration.
 */
interface RegisteredTool {
  readonly name: string;
  readonly description: string;
  readonly exposure?: string;
}

/** Pi's tool state now, after the user's toggles. */
export interface LiveTools {
  /** `pi.getActiveTools()`: the active tools, hidden declarations included. */
  readonly live: readonly string[];
  /**
   * The declarations Pi's loadout hides now (`hiddenTools` of Pi's base options, which Pi
   * rebuilds on every `setActiveTools`); undefined when Pi's options cannot be read.
   */
  readonly hidden: readonly string[] | undefined;
  readonly registered: readonly RegisteredTool[];
}

/** The next request against the measured one. */
export interface NextRequestPrediction {
  /** Token change of the measured total, without the parts in `notPredicted`. */
  readonly delta: number;
  /** Parts of the change that cannot be predicted, as short phrases. */
  readonly notPredicted: readonly string[];
}
