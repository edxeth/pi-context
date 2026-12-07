import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import type { TUI } from '@earendil-works/pi-tui';

import type { BasePromptTraceResult, TraceBucket } from './base-trace/index.js';
import { buildTableItems } from './build-table-items.js';
import { DisableMode } from './enums.js';
import {
  applySkillManagementToParsed,
  ensureSkillsSectionForManagement,
  isSkillsBudgetSectionLabel,
  reconcileSkillsWithPrompt,
  SkillManagementSession,
} from './skill-management-session.js';
import { SourceTraceReportCache } from './source-trace-report-cache.js';
import type { SourceTraceReport } from './source-trace-report.js';
import type {
  NextRequestPrediction,
  ParsedPrompt,
  PromptSection,
  PromptSkill,
  PromptToolSelection,
  SavedSkillCatalog,
  SkillInfo,
  SkillToggleResult,
  TableItem,
  ToolEntry,
} from './types.js';
import { buildBarSegments, fuzzyFilter, getRequiredItem } from './utils.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_VISIBLE_ROWS = 8;
/** List rows kept when the overlay shrinks to fit a short terminal. */
const MIN_VISIBLE_ROWS = 3;
/**
 * Pi applies a Disabled `-path` entry only when it loads resources: until /reload or a
 * restart, a skill set to Disabled stays loaded, and one moved out of Disabled stays out.
 */
const DISABLED_AFTER_RELOAD = 'Disabled takes effect after /reload';
const OVERLAY_WIDTH = 80;

/** ANSI SGR codes for section bar colors, by row kind. */
const ROW_COLORS = {
  system: '38;2;23;143;185', // blue
  extra: '38;2;178;129;214', // purple
  context: '38;2;137;210;129', // green
  skills: '38;2;254;188;56', // orange
  metadata: '2', // dim
  tools: '38;2;0;175;175', // teal
  extension: '38;2;215;135;175', // pink
  other: '38;2;228;192;15', // yellow
} as const;

/** Rainbow dot colors for scroll indicator. */
const RAINBOW = [
  '38;2;178;129;214',
  '38;2;215;135;175',
  '38;2;254;188;56',
  '38;2;228;192;15',
  '38;2;137;210;129',
  '38;2;0;175;175',
  '38;2;23;143;185',
];

// ---------------------------------------------------------------------------
// ANSI helpers
// ---------------------------------------------------------------------------

function sgr(code: string, text: string): string {
  if (!code) {
    return text;
  }
  return `\u001B[${code}m${text}\u001B[0m`;
}

function bold(text: string): string {
  return `\u001B[1m${text}\u001B[22m`;
}

function italic(text: string): string {
  return `\u001B[3m${text}\u001B[23m`;
}

function dim(text: string): string {
  return `\u001B[2m${text}\u001B[22m`;
}

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

function rainbowDots(filled: number, total: number): string {
  const dots: string[] = [];
  for (let i = 0; i < total; i++) {
    const color = getRequiredItem(RAINBOW, i % RAINBOW.length);
    dots.push(sgr(color, i < filled ? '●' : '○'));
  }
  return dots.join(' ');
}

/**
 * Legend name and bar color of a row, chosen by the kind of row its label
 * names, so a row keeps its color whatever rows come before it.
 */
function rowStyle(label: string): { name: string; color: string } {
  if (label.startsWith('Context')) {
    return { name: 'Context', color: ROW_COLORS.context };
  }
  if (isSkillsBudgetSectionLabel(label)) {
    return { name: 'Skills', color: ROW_COLORS.skills };
  }
  if (label.startsWith('Metadata')) {
    return { name: 'Meta', color: ROW_COLORS.metadata };
  }
  if (label.startsWith('System prompt')) {
    return { name: 'System', color: ROW_COLORS.system };
  }
  if (label.startsWith('Extra system')) {
    return { name: 'Extra', color: ROW_COLORS.extra };
  }
  if (label.startsWith('Tool')) {
    return { name: 'Tools', color: ROW_COLORS.tools };
  }
  if (label.startsWith('Extensions')) {
    return { name: 'Extensions', color: ROW_COLORS.extension };
  }
  return { name: truncateToWidth(label, 12, '…'), color: ROW_COLORS.other };
}

/** Resolve the user's preferred editor: $VISUAL → $EDITOR → vi. */
export function getEditor(): string {
  return process.env.VISUAL || process.env.EDITOR || 'vi';
}

/** True for sections whose content is generated (not a user-editable file). */
export function isReadOnlySection(label: string): boolean {
  return (
    label.startsWith('System prompt') ||
    label.startsWith('Extra system prompt') ||
    label.startsWith('Metadata')
  );
}

/** Convert a section label to a safe filename slug. */
function sanitizeLabel(label: string): string {
  return label
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '');
}

// ---------------------------------------------------------------------------
// Row rendering helpers
// ---------------------------------------------------------------------------

/** The line buffer and the row builders that one render pass shares between views. */
interface Frame {
  lines: string[];
  innerW: number;
  row: (content: string) => string;
  emptyRow: () => string;
  centerRow: (content: string) => string;
}

function makeRow(innerW: number): (content: string) => string {
  return (content: string): string =>
    `${dim('│')}${truncateToWidth(` ${content}`, innerW, '…', true)}${dim('│')}`;
}

function makeEmptyRow(innerW: number): () => string {
  return (): string => `${dim('│')}${' '.repeat(innerW)}${dim('│')}`;
}

function makeDivider(innerW: number): () => string {
  return (): string => dim(`├${'─'.repeat(innerW)}┤`);
}

function makeCenterRow(innerW: number): (content: string) => string {
  return (content: string): string => {
    const fitted = truncateToWidth(content, innerW, '…');
    const padding = Math.max(0, innerW - visibleWidth(fitted));
    const left = Math.floor(padding / 2);
    return `${dim('│')}${' '.repeat(left)}${fitted}${' '.repeat(padding - left)}${dim('│')}`;
  };
}

// ---------------------------------------------------------------------------
// Zone renderers
// ---------------------------------------------------------------------------

function renderTitleBorder(innerW: number): string {
  const titleText = ' Context ';
  const borderLen = innerW - visibleWidth(titleText);
  const leftBorder = Math.floor(borderLen / 2);
  const rightBorder = borderLen - leftBorder;
  return dim(`╭${'─'.repeat(leftBorder)}${titleText}${'─'.repeat(rightBorder)}╮`);
}

function renderContextWindowBar(
  lines: string[],
  parsed: ParsedPrompt,
  contextWindow: number,
  innerW: number,
  row: (content: string) => string,
  emptyRow: () => string,
  divider: () => string,
): void {
  const pct = (parsed.totalTokens / contextWindow) * 100;
  const label = `${fmt(parsed.totalTokens)} / ${fmt(contextWindow)} o200k-base tokens est. (${pct.toFixed(1)}%)`;
  lines.push(row(label));

  const barWidth = innerW - 4;
  const filled = Math.min(barWidth, Math.max(0, Math.round((pct / 100) * barWidth)));
  const empty = Math.max(0, barWidth - filled);
  const bar = `${sgr('36', '█'.repeat(filled))}${dim('░'.repeat(empty))}`;
  lines.push(row(bar));

  lines.push(emptyRow());
  lines.push(divider());
  lines.push(emptyRow());
}

function renderStackedBar(
  lines: string[],
  parsed: ParsedPrompt,
  innerW: number,
  row: (content: string) => string,
): void {
  const barWidth = innerW - 4;
  // The bar and legend show what the request is made of: a net removal (an Extensions
  // row below zero) has no width.
  const shown = parsed.sections.filter((section) => section.tokens > 0);
  const segments = buildBarSegments(
    shown.map((s) => ({ label: s.label, tokens: s.tokens })),
    barWidth,
  );

  // Stacked bar
  let bar = '';
  for (const segment of segments) {
    bar += sgr(rowStyle(segment.label).color, '█'.repeat(segment.width));
  }
  lines.push(row(bar));

  // Legend: one entry per row, wrapped onto as many lines as it needs.
  const legendWidth = innerW - 2;
  let legendLine = '';
  for (const section of shown) {
    const style = rowStyle(section.label);
    const pct =
      parsed.totalTokens > 0 ? ((section.tokens / parsed.totalTokens) * 100).toFixed(1) : '0.0';
    const entry = `${sgr(style.color, '■')} ${style.name} ${pct}%`;
    const joined = legendLine ? `${legendLine}  ${entry}` : entry;
    if (legendLine && visibleWidth(joined) > legendWidth) {
      lines.push(row(legendLine));
      legendLine = entry;
    } else {
      legendLine = joined;
    }
  }
  if (legendLine) {
    lines.push(row(legendLine));
  }
}

/** The marker in front of a list row: an arrow on the selected row, a dot elsewhere. */
function selectionMarker(isSelected: boolean): string {
  return isSelected ? sgr('36', '▸') : dim('·');
}

/**
 * A list row's content: the lead, the name cut to the space left, and the dimmed suffix at the
 * right edge. `leadWidth` and `reserve` are the columns kept for the lead and the margins.
 */
/** Columns a list row's name keeps before its status tail is cut. */
const MIN_NAME_WIDTH = 12;

/** Whether a row's name, status tail and suffix fit without cutting the name. */
function rowFits(
  leadWidth: number,
  name: string,
  suffix: string,
  innerW: number,
  reserve: number,
  tail: string,
): boolean {
  return (
    visibleWidth(name) + visibleWidth(tail) + visibleWidth(suffix) <= innerW - leadWidth - reserve
  );
}

function alignRow(
  lead: string,
  leadWidth: number,
  name: string,
  suffix: string,
  innerW: number,
  reserve: number,
  /**
   * Status text after the name. The name keeps at least `MIN_NAME_WIDTH` columns (or all of
   * itself when shorter), the tail gets the room left, and the name gets the rest.
   */
  tail = '',
): string {
  const suffixWidth = visibleWidth(suffix);
  const room = Math.max(1, innerW - leadWidth - suffixWidth - reserve);
  const minName = Math.min(visibleWidth(name), MIN_NAME_WIDTH, room);
  const shownTail = truncateToWidth(tail, Math.max(0, room - minName), '…');
  const nameWidth = Math.max(minName, room - visibleWidth(shownTail));
  const truncatedName = truncateToWidth(name, nameWidth, '…') + shownTail;
  const gap = Math.max(1, innerW - leadWidth - visibleWidth(truncatedName) - suffixWidth - 3);
  return `${lead}${truncatedName}${' '.repeat(gap)}${dim(suffix)}`;
}

/** A bordered list row with a selection marker, a label and a right-aligned suffix. */
function renderSelectableRow(
  label: string,
  suffix: string,
  isSelected: boolean,
  innerW: number,
): string {
  const name = isSelected ? bold(sgr('36', label)) : label;
  const content = alignRow(`${selectionMarker(isSelected)} `, 2, name, suffix, innerW, 5);
  return `${dim('│')}${truncateToWidth(` ${content}`, innerW, '…', true)}${dim('│')}`;
}

function renderTableRow(item: TableItem, isSelected: boolean, innerW: number): string {
  const suffix = `${fmt(item.tokens)} tokens   ${item.pct.toFixed(1)}%`;
  return renderSelectableRow(item.label, suffix, isSelected, innerW);
}

// ---------------------------------------------------------------------------
// BudgetOverlay component
// ---------------------------------------------------------------------------

type Mode = 'sections' | 'drilldown' | 'tools' | 'skill-toggle' | 'trace' | 'trace-drilldown';

interface OverlayState {
  mode: Mode;
  selectedIndex: number;
  scrollOffset: number;
  searchActive: boolean;
  searchQuery: string;
  drilldownSection: TableItem | null;
  toolsSection: TableItem | null;
  /** Collapsible groups of the Tools view that are open. */
  toolsExpanded: Set<ToolGroup>;
  confirmingDiscard: boolean;
  traceReport: SourceTraceReport | null;
  traceLoading: boolean;
  traceDrilldownBucket: TraceBucket | null;
}

/** Pi names every MCP server tool `mcp__<server>__<tool>`. */
const MCP_TOOL_PREFIX = 'mcp__';

/** The MCP server a tool belongs to, as Pi's tool namespace names it. */
interface McpServer {
  /** The namespace, for example `mcp__chrome_devtools`: tool names start with it and `__`. */
  key: string;
  /** The server's name in `mcp.json`, for example `chrome-devtools`. */
  label: string;
}

type McpGroup = 'active-mcp' | 'inactive-mcp';

/**
 * A collapsible group of the Tools view: Inactive, Pi's MCP tools in Active and in Inactive, and
 * one group per MCP server inside them (`<MCP group>:<server key>`).
 */
type ToolGroup = 'inactive' | McpGroup | `${McpGroup}:${string}`;

interface ToolGroupRow {
  kind: 'group';
  group: ToolGroup;
  label: string;
  /** For a server group: its tools in this section, which Space turns on or off together. */
  serverTools?: readonly string[];
  /** Token total of the group's tools; the Inactive header carries it in its label. */
  tokens: number;
  /** The group's tools are inactive: its tokens are an if-enabled cost. */
  inactive: boolean;
  depth: number;
  /** A tool in the group is persisted-disabled but active anyway. */
  reasserted: boolean;
  /** Tools in the group that turn on or off from the next message. */
  pendingCount: number;
}

interface ToolRow {
  kind: 'tool';
  /** The tool is in the measured row's inactive list: its tokens are an if-enabled cost. */
  inactive: boolean;
  /** Pi's tool name. */
  name: string;
  /** The name shown: an MCP tool's name without its server, which its group row shows. */
  label: string;
  tokens: number;
  content?: string;
  depth: number;
  /** True when the tool is persisted-disabled but currently active anyway. */
  reasserted: boolean;
  /** Pi's live tools differ from the measured row: the tool is on or off from the next message. */
  pending?: 'on' | 'off';
}

type ToolsRow = ToolGroupRow | ToolRow;

function isMcpTool(tool: ToolEntry): boolean {
  return tool.name.startsWith(MCP_TOOL_PREFIX);
}

/**
 * The MCP server of each `mcp__*` tool from Pi's tool namespaces: the namespace (`mcp__docs`)
 * and its first alias, the server's own name (`docs`).
 */
export function mcpServersOf(
  tools: readonly { name: string; namespace?: { name: string; aliases?: readonly string[] } }[],
): ReadonlyMap<string, McpServer> {
  const servers = new Map<string, McpServer>();
  for (const { name, namespace } of tools) {
    if (name.startsWith(MCP_TOOL_PREFIX) && namespace?.name.startsWith(MCP_TOOL_PREFIX)) {
      const label = namespace.aliases?.[0] ?? namespace.name.slice(MCP_TOOL_PREFIX.length);
      servers.set(name, { key: namespace.name, label });
    }
  }
  return servers;
}

/** Read the server from an MCP tool's name when Pi reports no namespace for it. */
function mcpServerFromName(name: string): McpServer {
  const end = name.indexOf('__', MCP_TOOL_PREFIX.length);
  const key = end === -1 ? name : name.slice(0, end);
  return { key, label: key.slice(MCP_TOOL_PREFIX.length) };
}

function sumToolTokens(tools: readonly ToolEntry[]): number {
  return tools.reduce((sum, tool) => sum + tool.tokens, 0);
}

function toolTokenSuffix(tokens: number, inactive: boolean): string {
  return inactive ? `+${fmt(tokens)} tok if enabled` : `${fmt(tokens)} tok`;
}

/** The token suffix for a narrow overlay: the Inactive group already says "if enabled". */
function shortToolTokenSuffix(tokens: number, inactive: boolean): string {
  return inactive ? `+${fmt(tokens)} tok` : `${fmt(tokens)} tok`;
}

/** What a tool toggle changed. */
export interface ToolToggleResult {
  /** The rebuilt Tools Budget Section for Pi's live tools. */
  section: PromptSection;
  /**
   * Pi's live tools after the change, as the overlay lists them. Pi ignores tools it cannot
   * activate, and other code may have changed tools while the overlay was open.
   */
  active: readonly string[];
}

interface ShowReportOptions {
  contextWindow?: number;
  /** Lines shown under the title: what the report measured and when. */
  notes?: readonly string[];
  discoveredSkills?: SkillInfo[];
  onToggleResult?: (result: SkillToggleResult) => boolean;
  onRunTrace?: () => Promise<BasePromptTraceResult>;
  /**
   * Turn tools on (`active` true) or off in Pi's live tools, as one change, and return the
   * rebuilt Tools Budget Section with the tools Pi changed. Return null to leave the overlay
   * unchanged.
   */
  onToolToggle?: (toolNames: readonly string[], active: boolean) => ToolToggleResult | null;
  /**
   * Pi's live declared tools when the report opens. After a request the Tools row is the
   * request's, which earlier toggles may have changed since; toggles start from these.
   */
  activeTools?: readonly string[];
  /**
   * Tool names persisted as disabled in settings. A tool from this list that
   * is nonetheless active was re-enabled by something other than this
   * extension (for example another extension re-asserting its own tools at
   * session start) and is marked as such in the Tools view.
   */
  persistedDisabledTools?: readonly string[];
  /**
   * The MCP server of each `mcp__*` tool, from Pi's tool namespaces. Tools missing here are
   * grouped by the server part of their name.
   */
  mcpServers?: ReadonlyMap<string, McpServer>;
  /**
   * Pi's tool selection for the measured prompt. It decides whether Pi renders
   * the skill catalog, so skill and tool toggles predict the catalog Pi would
   * send. Without it Pi's default tools are assumed and tool toggles leave the
   * skills row alone.
   */
  promptTools?: PromptToolSelection;
  /** Pi's own skill list for the measured prompt, in Pi's order: predictions re-render it. */
  catalogSkills?: readonly PromptSkill[];
  /** The skills of `catalogSkills` as their SKILL.md files say, before pi-context's map. */
  piSkills?: readonly PromptSkill[];
  /**
   * Set after a request: the rows and total are that request, as measured, and stay so.
   * Tool and skill changes show as an estimate of the next request instead: `predictNext`
   * gets Pi's skill list with the pending visibility states and reads Pi's live tools.
   */
  measuredRequest?: MeasuredRequest;
  /**
   * Set after a request: Pi's own skill catalog for the saved settings (Pi's skills with
   * pi-context's Manual/Enabled map). Skill modes are read from it, not from the
   * catalog the model has, which other extensions may have changed.
   */
  savedSkillCatalog?: SavedSkillCatalog;
}

/** See `ShowReportOptions.measuredRequest`. */
interface MeasuredRequest {
  readonly predictNext: (skills: readonly PromptSkill[]) => NextRequestPrediction;
}

class BudgetOverlay {
  private readonly state: OverlayState = {
    mode: 'sections',
    selectedIndex: 0,
    scrollOffset: 0,
    searchActive: false,
    searchQuery: '',
    drilldownSection: null,
    toolsSection: null,
    toolsExpanded: new Set(),
    confirmingDiscard: false,
    traceReport: null,
    traceLoading: false,
    traceDrilldownBucket: null,
  };

  private tableItems: TableItem[];
  /** What the overlay shows: the measured request after a request, else the prediction. */
  private parsed: ParsedPrompt;
  /** The prediction with pending and saved skill changes; shown unless a request is measured. */
  private predicted: ParsedPrompt;
  private readonly measuredRequest?: MeasuredRequest;
  private originalParsed: ParsedPrompt;
  private originalTotalTokens: number;
  private adjustedTotalTokens: number;
  private readonly contextWindow?: number;
  private readonly notes: readonly string[];
  private readonly skillSession: SkillManagementSession;
  private readonly tui: TUI;
  private readonly done: (value: null) => void;
  private readonly onToggleResult?: (result: SkillToggleResult) => boolean;
  private readonly onToolToggle?: (
    toolNames: readonly string[],
    active: boolean,
  ) => ToolToggleResult | null;
  private readonly traceCache = new SourceTraceReportCache();
  private readonly onRunTrace?: () => Promise<BasePromptTraceResult>;
  private readonly persistedDisabledTools: ReadonlySet<string>;
  private readonly mcpServers: ReadonlyMap<string, McpServer>;
  private activeToolNames: string[] = [];
  /** Pi's live tools when the overlay opened: a toggle back to them is no pending change. */
  private readonly openedToolNames: ReadonlySet<string>;
  /** Tools toggled in this overlay: the persisted list read at open is stale for them. */
  private readonly toggledTools = new Set<string>();
  /** Skill changes were saved in this overlay: the next request differs from the measured one. */
  private skillsSaved = false;
  /** A saved change moved a skill into or out of Disabled, which applies at /reload. */
  private disabledSaved = false;
  /** Tools whose declarations prepareLoadout hides: never listed, they stay selected. */
  private readonly hiddenPromptTools: readonly string[];

  private cachedWidth?: number;
  private cachedRows?: number;
  /** List rows shown: fewer than `MAX_VISIBLE_ROWS` when the terminal is too short. */
  private visibleRows = MAX_VISIBLE_ROWS;
  private cachedLines?: string[];

  constructor(
    tui: TUI,
    parsed: ParsedPrompt,
    done: (value: null) => void,
    options: ShowReportOptions,
  ) {
    const reconciledSkills = reconcileSkillsWithPrompt(
      options.discoveredSkills ?? [],
      options.savedSkillCatalog?.skills ?? parsed.skills,
      options.savedSkillCatalog?.catalogPresent ?? parsed.skillsCatalogPresent ?? true,
    );
    const parsedWithSkillManagement = ensureSkillsSectionForManagement(
      parsed,
      reconciledSkills,
      options.promptTools,
    );

    this.tui = tui;
    this.parsed = parsedWithSkillManagement;
    this.predicted = parsedWithSkillManagement;
    this.hiddenPromptTools = options.promptTools?.hiddenTools ?? [];
    this.measuredRequest = options.measuredRequest;
    this.originalParsed = {
      ...parsedWithSkillManagement,
      sections: parsedWithSkillManagement.sections.map((s) => ({ ...s })),
    };
    this.originalTotalTokens = parsedWithSkillManagement.totalTokens;
    this.adjustedTotalTokens = parsedWithSkillManagement.totalTokens;
    this.contextWindow = options.contextWindow;
    this.notes = options.notes ?? [];
    this.skillSession = new SkillManagementSession(
      reconciledSkills,
      options.promptTools,
      options.catalogSkills,
      options.piSkills,
    );
    this.tableItems = buildTableItems(parsedWithSkillManagement);
    this.done = done;
    this.onToggleResult = options.onToggleResult;
    this.onToolToggle = options.onToolToggle;
    this.onRunTrace = options.onRunTrace;
    this.persistedDisabledTools = new Set(options.persistedDisabledTools ?? []);
    this.mcpServers = options.mcpServers ?? new Map();
    this.activeToolNames = options.activeTools
      ? [...options.activeTools]
      : (parsedWithSkillManagement.sections
          .find((section) => section.tools)
          ?.tools?.active.map((tool) => tool.name) ?? []);
    this.openedToolNames = new Set(this.activeToolNames);
  }

  // -----------------------------------------------------------------------
  // Input handling
  // -----------------------------------------------------------------------

  handleInput(data: string): void {
    if (this.state.mode === 'skill-toggle') {
      this.handleSkillToggleInput(data);
      return;
    }

    if (this.state.mode === 'tools') {
      this.handleToolsInput(data);
      return;
    }

    if (this.state.mode === 'trace' || this.state.mode === 'trace-drilldown') {
      this.handleTraceInput(data);
      return;
    }

    if (this.state.searchActive) {
      this.handleSearchInput(data);
      return;
    }

    if (matchesKey(data, 'escape')) {
      if (this.state.mode === 'drilldown') {
        this.state.mode = 'sections';
        this.state.drilldownSection = null;
        this.resetSelection();
        return;
      }
      this.done(null);
      return;
    }

    if (this.moveSelectionOnArrow(data)) {
      return;
    }

    if (matchesKey(data, 'enter')) {
      this.drillIn();
      return;
    }

    if (data === 'e') {
      if (this.state.mode === 'sections') {
        this.openSectionInEditor();
      } else if (this.state.mode === 'drilldown') {
        this.openDrilldownItemInEditor();
      }
      return;
    }

    if (data === 't') {
      if (this.state.mode === 'sections') {
        const items = this.getVisibleItems();
        const selected = items[this.state.selectedIndex];
        if (selected?.label.startsWith('System prompt')) {
          void this.runTrace();
        }
      }
      return;
    }

    if (data === '/') {
      this.state.searchActive = true;
      this.state.searchQuery = '';
      this.invalidate();
    }
  }

  private handleSearchInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.state.searchActive = false;
      this.state.searchQuery = '';
      this.resetSelection();
      return;
    }

    if (this.moveSelectionOnArrow(data)) {
      return;
    }

    if (matchesKey(data, 'backspace')) {
      if (this.state.searchQuery.length > 0) {
        this.state.searchQuery = this.state.searchQuery.slice(0, -1);
        this.resetSelection();
      }
      return;
    }

    // Printable character
    if (data.length === 1 && (data.codePointAt(0) ?? 0) >= 32) {
      this.state.searchQuery += data;
      this.resetSelection();
    }
  }

  private resetSelection(): void {
    this.state.selectedIndex = 0;
    this.state.scrollOffset = 0;
    this.invalidate();
  }

  /** Move the selection on an up or down arrow; false for any other key. */
  private moveSelectionOnArrow(data: string): boolean {
    if (matchesKey(data, 'up')) {
      this.moveSelection(-1);
      return true;
    }
    if (matchesKey(data, 'down')) {
      this.moveSelection(1);
      return true;
    }
    return false;
  }

  private moveSelection(delta: number): void {
    let itemCount: number;
    if (this.state.mode === 'skill-toggle') {
      itemCount = this.getFilteredSkillRows().length;
    } else if (this.state.mode === 'tools') {
      itemCount = this.getToolsRows().length;
    } else if (this.state.mode === 'trace') {
      itemCount = this.state.traceReport?.buckets.length ?? 0;
    } else if (this.state.mode === 'trace-drilldown') {
      const bucket = this.state.traceDrilldownBucket;
      itemCount = bucket ? (this.state.traceReport?.evidenceForBucket(bucket).length ?? 0) : 0;
    } else {
      itemCount = this.getVisibleItems().length;
    }
    if (itemCount === 0) {
      return;
    }

    let next = this.state.selectedIndex + delta;
    if (next < 0) {
      next = itemCount - 1;
    }
    if (next >= itemCount) {
      next = 0;
    }
    this.selectIndex(next);
    this.invalidate();
  }

  /** Select a row and scroll so that it is visible. */
  private selectIndex(index: number): void {
    this.state.selectedIndex = index;
    if (index < this.state.scrollOffset) {
      this.state.scrollOffset = index;
    } else if (index >= this.state.scrollOffset + this.visibleRows) {
      this.state.scrollOffset = index - this.visibleRows + 1;
    }
  }

  private drillIn(): void {
    if (this.state.mode !== 'sections') {
      return;
    }
    const items = this.getVisibleItems();
    const selected = items[this.state.selectedIndex];
    if (!selected?.drillable) {
      return;
    }

    if (this.skillSession.canManageSection(selected.label)) {
      this.state.mode = 'skill-toggle';
      this.state.selectedIndex = 0;
      this.state.scrollOffset = 0;
      this.state.searchActive = false;
      this.state.searchQuery = '';
      this.invalidate();
      return;
    }

    if (selected.tools) {
      this.state.mode = 'tools';
      this.state.toolsSection = selected;
      this.state.toolsExpanded = new Set();
      this.state.selectedIndex = 0;
      this.state.scrollOffset = 0;
      this.state.searchActive = false;
      this.state.searchQuery = '';
      this.invalidate();
      return;
    }

    this.state.mode = 'drilldown';
    this.state.drilldownSection = selected;
    this.state.selectedIndex = 0;
    this.state.scrollOffset = 0;
    this.state.searchActive = false;
    this.state.searchQuery = '';
    this.invalidate();
  }

  private getVisibleItems(): TableItem[] {
    const baseItems =
      this.state.mode === 'drilldown'
        ? (this.state.drilldownSection?.children ?? [])
        : this.tableItems;

    if (this.state.searchActive && this.state.searchQuery) {
      return fuzzyFilter(baseItems, this.state.searchQuery);
    }

    return baseItems;
  }

  private handleToolsInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.state.mode = 'sections';
      this.state.toolsSection = null;
      this.state.toolsExpanded = new Set();
      this.resetSelection();
      return;
    }

    if (this.moveSelectionOnArrow(data)) {
      return;
    }

    if (matchesKey(data, 'enter') || data === ' ') {
      const row = this.getToolsRows()[this.state.selectedIndex];
      if (!row) {
        return;
      }
      if (row.kind === 'tool') {
        // Pi's live tools decide the direction: the row may show the last request's tools.
        this.toggleTools([row.name], !this.activeToolNames.includes(row.name));
        return;
      }
      if (data === ' ' && row.serverTools) {
        this.toggleServer(row, row.serverTools);
        return;
      }
      const expanded = this.state.toolsExpanded;
      if (!expanded.delete(row.group)) {
        expanded.add(row.group);
      }
      this.invalidate();
      return;
    }

    if (data === 'e') {
      this.openSelectedToolInEditor();
    }
  }

  private getVisibleTools(): ToolEntry[] {
    return (this.state.toolsSection?.tools?.active ?? []).toSorted((a, b) => b.tokens - a.tokens);
  }

  private getInactiveTools(): ToolEntry[] {
    return (this.state.toolsSection?.tools?.inactive ?? []).toSorted((a, b) => b.tokens - a.tokens);
  }

  /**
   * Turn a server's tools in one section to the other side: off in Active, on in Inactive. When
   * all of them already changed (pending after a request), turn them back.
   */
  private toggleServer(row: ToolGroupRow, names: readonly string[]): void {
    // All of the server's tools in the section, also those already live that way, so that the
    // saved settings follow the whole server.
    this.toggleTools(names, this.serverEnables(row, names));
  }

  /**
   * Whether Space on a server row turns its tools on: on in Inactive, off in Active, and back
   * when all of them already changed (pending after a request).
   */
  private serverEnables(row: ToolGroupRow, names: readonly string[]): boolean {
    const allDone = names.every((name) => this.activeToolNames.includes(name) === row.inactive);
    return allDone ? !row.inactive : row.inactive;
  }

  /** Turn tools on (`enable`) or off in Pi's live tools, as one change. */
  private toggleTools(names: readonly string[], enable: boolean): void {
    const result = this.onToolToggle?.(names, enable);
    if (!result) {
      return;
    }
    for (const name of names) {
      if (result.active.includes(name) === enable) {
        this.toggledTools.add(name);
      }
    }
    const nextActiveNames = [...result.active];
    this.activeToolNames = nextActiveNames;
    const nextSection = result.section;
    this.skillSession.setSelectedTools([
      ...nextActiveNames,
      ...this.hiddenPromptTools.filter((name) => !nextActiveNames.includes(name)),
    ]);
    if (this.measuredRequest) {
      // The measured request stays; the toggle goes into the next-request estimate.
      this.recalculateTokens();
      return;
    }
    this.applyToolsSection(nextSection);
  }

  private applyToolsSection(nextSection: PromptSection): void {
    const toolsIndex = this.originalParsed.sections.findIndex((section) => section.tools);
    if (toolsIndex !== -1) {
      const previous = getRequiredItem(this.originalParsed.sections, toolsIndex);
      const sections = this.originalParsed.sections.toSpliced(toolsIndex, 1, nextSection);
      const tokenDelta = nextSection.tokens - previous.tokens;
      const charDelta = nextSection.chars - previous.chars;
      this.originalParsed = {
        ...this.originalParsed,
        sections,
        totalTokens: this.originalParsed.totalTokens + tokenDelta,
        totalChars: this.originalParsed.totalChars + charDelta,
      };
      this.originalTotalTokens += tokenDelta;
    }
    this.recalculateTokens();
    if (this.state.mode === 'tools') {
      this.state.toolsSection = this.tableItems.find((item) => item.tools) ?? null;
      // The toggled tool moved between Active and Inactive, and a group may have gone:
      // keep the row position, within the rebuilt list.
      const rowCount = this.getToolsRows().length;
      this.state.scrollOffset = Math.min(
        this.state.scrollOffset,
        Math.max(0, rowCount - this.visibleRows),
      );
      this.selectIndex(Math.max(0, Math.min(this.state.selectedIndex, rowCount - 1)));
    }
  }

  private getToolsRows(): ToolsRow[] {
    const rows: ToolsRow[] = [];
    this.pushToolRows(rows, this.getVisibleTools(), false, 'active-mcp');

    const inactive = this.getInactiveTools();
    if (inactive.length > 0) {
      rows.push({
        kind: 'group',
        group: 'inactive',
        label: `Inactive (${String(inactive.length)}, +${fmt(sumToolTokens(inactive))} tok if enabled)`,
        tokens: sumToolTokens(inactive),
        inactive: true,
        depth: 0,
        reasserted: false,
        pendingCount: 0,
      });
      if (this.state.toolsExpanded.has('inactive')) {
        this.pushToolRows(rows, inactive, true, 'inactive-mcp');
      }
    }

    return rows;
  }

  /**
   * One row per tool, then Pi's `mcp__*` tools as one collapsible group with their total, and
   * inside it one collapsible group per server.
   */
  private pushToolRows(
    rows: ToolsRow[],
    tools: readonly ToolEntry[],
    inactive: boolean,
    mcpGroup: McpGroup,
  ): void {
    rows.push(
      ...tools
        .filter((tool) => !isMcpTool(tool))
        .map((tool) => this.toolRow(tool, inactive, 0, tool.name)),
    );

    const mcpTools = tools.filter(isMcpTool);
    if (mcpTools.length === 0) {
      return;
    }
    const servers = new Map<string, { server: McpServer; tools: ToolEntry[] }>();
    for (const tool of mcpTools) {
      const server = this.mcpServers.get(tool.name) ?? mcpServerFromName(tool.name);
      const entry = servers.get(server.key) ?? { server, tools: [] };
      entry.tools.push(tool);
      servers.set(server.key, entry);
    }
    const serverRows = [...servers.values()]
      .map(({ server, tools: serverTools }) => {
        const toolRows = serverTools.map((tool) => {
          const prefix = `${server.key}__`;
          const label = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
          return this.toolRow(tool, inactive, 2, label);
        });
        const group: ToolGroupRow = {
          kind: 'group',
          group: `${mcpGroup}:${server.key}`,
          label: `${server.label} (${String(serverTools.length)})`,
          serverTools: serverTools.map((tool) => tool.name),
          tokens: sumToolTokens(serverTools),
          inactive,
          depth: 1,
          reasserted: toolRows.some((row) => row.reasserted),
          pendingCount: toolRows.filter((row) => row.pending).length,
        };
        return { group, toolRows };
      })
      .toSorted((a, b) => b.group.tokens - a.group.tokens);

    rows.push({
      kind: 'group',
      group: mcpGroup,
      label: `MCP tools (${String(mcpTools.length)})`,
      tokens: sumToolTokens(mcpTools),
      inactive,
      depth: 0,
      reasserted: serverRows.some(({ group }) => group.reasserted),
      pendingCount: serverRows.reduce((sum, { group }) => sum + group.pendingCount, 0),
    });
    if (!this.state.toolsExpanded.has(mcpGroup)) {
      return;
    }
    for (const { group, toolRows } of serverRows) {
      rows.push(group);
      if (this.state.toolsExpanded.has(group.group)) {
        rows.push(...toolRows);
      }
    }
  }

  private toolRow(tool: ToolEntry, inactive: boolean, depth: number, label: string): ToolRow {
    const live = this.activeToolNames.includes(tool.name);
    const pending = inactive ? (live ? 'on' : undefined) : live ? undefined : 'off';
    return {
      kind: 'tool',
      inactive,
      name: tool.name,
      label,
      tokens: tool.tokens,
      content: tool.content,
      depth,
      // Re-enabled by something else: persisted off, yet live, and not turned on here.
      reasserted:
        this.persistedDisabledTools.has(tool.name) && live && !this.toggledTools.has(tool.name),
      ...(pending ? { pending } : {}),
    };
  }

  // -----------------------------------------------------------------------
  // Skill toggle
  // -----------------------------------------------------------------------

  private handleSkillToggleInput(data: string): void {
    if (this.state.confirmingDiscard) {
      if (data === 'y' || data === 'Y') {
        this.state.mode = 'sections';
        this.skillSession.discardPending();
        this.state.confirmingDiscard = false;
        this.state.selectedIndex = 0;
        this.state.scrollOffset = 0;
        this.recalculateTokens();
        this.invalidate();
        return;
      }
      if (data === 'n' || data === 'N' || matchesKey(data, 'escape')) {
        this.state.confirmingDiscard = false;
        this.invalidate();
        return;
      }
      return;
    }

    if (this.state.searchActive) {
      this.handleSearchInput(data);
      return;
    }

    if (matchesKey(data, 'escape')) {
      if (this.skillSession.pendingCount > 0) {
        this.state.confirmingDiscard = true;
        this.invalidate();
        return;
      }
      this.state.mode = 'sections';
      this.resetSelection();
      return;
    }

    if (this.moveSelectionOnArrow(data)) {
      return;
    }

    if (matchesKey(data, 'enter') || data === ' ') {
      this.cycleSkillState();
      return;
    }

    if (matchesKey(data, 'ctrl+s')) {
      this.saveSkillChanges();
      return;
    }

    if (data === 'e') {
      this.openSkillInEditor();
      return;
    }

    if (data === '/') {
      this.state.searchActive = true;
      this.state.searchQuery = '';
      this.invalidate();
    }
  }

  private cycleSkillState(): void {
    const visibleRows = this.getFilteredSkillRows();
    const skill = visibleRows[this.state.selectedIndex]?.skill;
    if (!skill) {
      return;
    }

    this.skillSession.cycle(skill.name);
    this.recalculateTokens();
    this.invalidate();
  }

  private recalculateTokens(): void {
    this.predicted = applySkillManagementToParsed(
      {
        ...this.originalParsed,
        totalTokens: this.originalTotalTokens,
      },
      this.skillSession,
    );
    this.adjustedTotalTokens = this.predicted.totalTokens;
    if (!this.measuredRequest) {
      this.parsed = this.predicted;
      this.tableItems = buildTableItems(this.parsed);
    }
    this.invalidate();
  }

  /** Whether Pi's live tools differ from those when the overlay opened. */
  private toolsChanged(): boolean {
    return (
      this.activeToolNames.length !== this.openedToolNames.size ||
      this.activeToolNames.some((name) => !this.openedToolNames.has(name))
    );
  }

  /**
   * The next request's estimated total after a measured request, or undefined while no
   * tool or skill change is pending: the measured total plus what the next request Pi sends
   * changes, without the parts that cannot be predicted, which it names.
   */
  private nextRequestEstimate():
    | {
        total: number;
        delta: number;
        notPredicted: readonly string[];
        afterReload: boolean;
      }
    | undefined {
    const measured = this.measuredRequest;
    const changed = this.toolsChanged() || this.skillSession.pendingCount > 0 || this.skillsSaved;
    if (!measured || !changed) {
      return undefined;
    }
    const { delta, notPredicted } = measured.predictNext(this.skillSession.pendingPromptSkills());
    return {
      total: this.parsed.totalTokens + delta,
      delta,
      notPredicted,
      afterReload: this.disabledSaved || this.skillSession.changesDisabled(),
    };
  }

  private saveSkillChanges(): void {
    if (this.skillSession.pendingCount === 0) {
      return;
    }

    const success =
      this.onToggleResult?.({
        applied: true,
        changes: this.skillSession.changes(),
      }) ?? true;

    if (success) {
      this.disabledSaved ||= this.skillSession.changesDisabled();
      // Update the session to reflect the persisted state so the UI doesn't
      // snap back to stale modes after clearing pending changes.
      this.skillSession.commitPending();

      // Rebase the "original" token counts so subsequent toggles compute
      // deltas against the newly persisted state, not the initial load.
      this.originalTotalTokens = this.adjustedTotalTokens;
      this.originalParsed = {
        ...this.predicted,
        sections: this.predicted.sections.map((s) => ({ ...s })),
      };
      this.skillsSaved = true;

      this.state.confirmingDiscard = false;
    }

    this.invalidate();
  }

  private openSkillInEditor(): void {
    const visibleRows = this.getFilteredSkillRows();
    const skill = visibleRows[this.state.selectedIndex]?.skill;
    if (!skill?.filePath) {
      return;
    }

    this.launchEditor(skill.filePath);
  }

  private openDrilldownItemInEditor(): void {
    const items = this.getVisibleItems();
    const item = items[this.state.selectedIndex];
    if (!item) {
      return;
    }

    if (item.editPath) {
      this.launchEditor(item.editPath);
      return;
    }

    // If it has content (tool definition, etc.), write to temp file
    if (item.content) {
      this.openJsonContentInEditor(item.label, item.content);
    }
  }

  private openSelectedToolInEditor(): void {
    const tool = this.getToolsRows()[this.state.selectedIndex];
    if (tool?.kind !== 'tool' || !tool.content) {
      return;
    }

    this.openJsonContentInEditor(tool.name, tool.content);
  }

  private openSectionInEditor(): void {
    const items = this.getVisibleItems();
    const item = items[this.state.selectedIndex];
    if (!item?.content) {
      return;
    }

    if (item.editPath) {
      this.launchEditor(item.editPath);
      return;
    }

    const slug = sanitizeLabel(item.label);
    const tempPath = join(tmpdir(), `pi-context-${slug}-${randomUUID().slice(0, 8)}.md`);

    const header = '<!-- Read-only view. Edits here have no effect. -->\n\n';

    writeFileSync(tempPath, `${header}${item.content}`, 'utf8');

    // Don't delete the temp file after the editor exits — editors like
    // VS Code (`code`) return immediately and read the file asynchronously.
    // Deleting it would race with the editor opening. The OS cleans /tmp.
    this.launchEditor(tempPath);
  }

  private launchEditor(filePath: string): void {
    const editorCmd = getEditor();
    const editorParts = editorCmd.split(' ');
    const editor = getRequiredItem(editorParts, 0);
    const editorArgs = editorParts.slice(1);

    this.tui.stop();

    try {
      spawnSync(editor, [...editorArgs, filePath], {
        stdio: 'inherit',
      });
    } finally {
      this.tui.start();
      this.tui.requestRender(true);
    }
  }

  private openJsonContentInEditor(label: string, content: string): void {
    const tempPath = join(
      tmpdir(),
      `pi-context-${sanitizeLabel(label)}-${randomUUID().slice(0, 8)}.json`,
    );
    writeFileSync(tempPath, content, 'utf8');
    this.launchEditor(tempPath);
  }

  private getFilteredSkillRows() {
    return this.skillSession.skillRows(this.state.searchActive ? this.state.searchQuery : '');
  }

  // -----------------------------------------------------------------------
  // Trace mode
  // -----------------------------------------------------------------------

  private handleTraceInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      if (this.state.mode === 'trace-drilldown') {
        this.state.mode = 'trace';
        this.state.traceDrilldownBucket = null;
        this.resetSelection();
        return;
      }
      this.state.mode = 'sections';
      this.resetSelection();
      return;
    }

    if (this.moveSelectionOnArrow(data)) {
      return;
    }

    if (matchesKey(data, 'enter') && this.state.mode === 'trace') {
      this.traceDetailDrillIn();
      return;
    }

    if (data === 'r') {
      this.traceCache.clear();
      void this.runTrace({ refresh: true });
      return;
    }

    if (data === 'e' && this.state.mode === 'trace') {
      this.openTraceBucketInEditor();
    }
  }

  private traceDetailDrillIn(): void {
    const report = this.state.traceReport;
    if (!report) {
      return;
    }

    const bucket = report.buckets[this.state.selectedIndex];
    if (!bucket || report.evidenceForBucket(bucket).length === 0) {
      return;
    }

    this.state.mode = 'trace-drilldown';
    this.state.traceDrilldownBucket = bucket;
    this.resetSelection();
  }

  private openTraceBucketInEditor(): void {
    const report = this.state.traceReport;
    if (!report) {
      return;
    }

    const bucket = report.buckets[this.state.selectedIndex];
    // Only file sources open; built-in, shared, unattributed and synthetic sources such as
    // `<sdk:name>` have no file.
    if (!bucket || !isAbsolute(bucket.id)) {
      return;
    }

    this.launchEditor(bucket.id);
  }

  private async runTrace(options?: { refresh?: boolean }): Promise<void> {
    if (!this.onRunTrace || this.state.traceLoading) {
      return;
    }

    // Check cache first
    const baseSection = this.parsed.sections.find((s) => s.label.startsWith('System prompt'));
    if (!baseSection?.content) {
      return;
    }

    this.state.traceLoading = true;
    this.state.mode = 'trace';
    this.invalidate();

    try {
      this.state.traceReport = await this.traceCache.getOrLoad(this.onRunTrace, options);
      this.state.traceLoading = false;
      this.state.selectedIndex = 0;
      this.state.scrollOffset = 0;
    } catch {
      this.state.traceLoading = false;
      this.state.mode = 'sections';
    }
    this.invalidate();
    this.tui.requestRender(true);
  }

  private renderTrace(frame: Frame): void {
    const { lines, innerW, row, emptyRow, centerRow } = frame;
    lines.push(emptyRow());

    if (this.state.traceLoading) {
      lines.push(centerRow(dim(italic('Analyzing extensions…'))));
      lines.push(emptyRow());
      return;
    }

    const report = this.state.traceReport;
    if (!report) {
      lines.push(centerRow(dim(italic('No trace data'))));
      lines.push(emptyRow());
      return;
    }

    if (this.state.mode === 'trace-drilldown' && this.state.traceDrilldownBucket) {
      this.renderTraceDrilldown(frame);
      return;
    }

    // Status line
    const status =
      report.errors.length > 0
        ? sgr(
            '33',
            `Trace partial (${report.errors.length} error${report.errors.length === 1 ? '' : 's'})`,
          )
        : sgr('32', 'Trace complete');
    const breadcrumb = `${bold('System prompt')} → ${status}  ${dim('← esc')}`;
    lines.push(row(breadcrumb));
    lines.push(emptyRow());

    // Bucket rows
    const { buckets } = report;
    if (buckets.length === 0) {
      lines.push(centerRow(dim(italic('No attributable lines found'))));
      lines.push(emptyRow());
      return;
    }

    const startIdx = this.state.scrollOffset;
    const endIdx = Math.min(startIdx + this.visibleRows, buckets.length);

    for (let i = startIdx; i < endIdx; i++) {
      const bucket = getRequiredItem(buckets, i);
      const isSelected = i === this.state.selectedIndex;

      const tokenStr = `${fmt(bucket.tokens)} tokens`;
      const pctStr = `${bucket.pctOfBase.toFixed(1)}%`;
      const countStr = `${bucket.lineCount} line${bucket.lineCount === 1 ? '' : 's'}`;
      const suffix = `${countStr}  ${tokenStr}  ${pctStr}`;
      lines.push(renderSelectableRow(report.bucketLabel(bucket), suffix, isSelected, innerW));
    }

    lines.push(emptyRow());

    this.renderScrollIndicator(lines, row, emptyRow, buckets.length);
  }

  private renderTraceDrilldown({ lines, innerW, row, emptyRow, centerRow }: Frame): void {
    const bucket = this.state.traceDrilldownBucket;
    if (!bucket) {
      return;
    }
    const report = this.state.traceReport;
    const evidence = report?.evidenceForBucket(bucket) ?? [];

    const label = report?.bucketLabel(bucket) ?? bucket.label;
    const breadcrumb = `${bold(label)}  ${dim('← esc to go back')}`;
    lines.push(row(breadcrumb));
    lines.push(emptyRow());

    if (evidence.length === 0) {
      lines.push(centerRow(dim(italic('No evidence lines'))));
      lines.push(emptyRow());
      return;
    }

    const startIdx = this.state.scrollOffset;
    const endIdx = Math.min(startIdx + this.visibleRows, evidence.length);

    for (let i = startIdx; i < endIdx; i++) {
      const e = getRequiredItem(evidence, i);
      const isSelected = i === this.state.selectedIndex;

      const tokenStr = `${fmt(e.tokens)} tok`;
      const kindLabel = e.kind === 'tool-line' ? 'tool' : 'guide';
      const suffix = `${kindLabel}  ${tokenStr}`;
      const lineText = e.line.startsWith('- ') ? e.line.slice(2) : e.line;
      lines.push(renderSelectableRow(lineText, suffix, isSelected, innerW));
    }

    lines.push(emptyRow());

    this.renderScrollIndicator(lines, row, emptyRow, evidence.length);

    // Show contributors for shared bucket
    if (bucket.id === 'shared') {
      const selectedEvidence = evidence[this.state.selectedIndex];
      if (selectedEvidence && selectedEvidence.contributors.length > 1) {
        lines.push(row(dim('Contributors:')));
        for (const c of selectedEvidence.contributors) {
          lines.push(row(dim(`  • ${c}`)));
        }
        lines.push(emptyRow());
      }
    }
  }

  private renderSkillToggle({ lines, innerW, row, emptyRow, centerRow }: Frame): void {
    lines.push(emptyRow());

    const { pendingCount } = this.skillSession;
    if (pendingCount > 0) {
      lines.push(
        row(
          sgr(
            '33',
            `⚠ ${pendingCount} pending change${pendingCount === 1 ? '' : 's'} (Ctrl+S to save)`,
          ),
        ),
      );
      lines.push(emptyRow());
    }

    const breadcrumb = `${bold('Skills')}  ${dim('← esc to go back')}`;
    lines.push(row(breadcrumb));

    this.renderSearchBar(lines, row, emptyRow);

    lines.push(emptyRow());

    // Skill rows
    const skillRows = this.getFilteredSkillRows();
    if (skillRows.length === 0) {
      lines.push(centerRow(dim(italic('No matching skills'))));
      lines.push(emptyRow());
      return;
    }

    const startIdx = this.state.scrollOffset;
    const endIdx = Math.min(startIdx + this.visibleRows, skillRows.length);

    for (let i = startIdx; i < endIdx; i++) {
      const skillRow = getRequiredItem(skillRows, i);
      const isSelected = i === this.state.selectedIndex;
      const { hasChanged, mode, skill } = skillRow;

      const prefix = selectionMarker(isSelected);

      let statusIcon: string;
      if (mode === DisableMode.ENABLED) {
        statusIcon = sgr('32', '●');
      } else if (mode === DisableMode.MANUAL) {
        statusIcon = sgr('33', '◐');
      } else {
        statusIcon = sgr('31', '○');
      }

      const changedMarker = hasChanged ? sgr('33', '*') : ' ';
      const dupMarker = skillRow.hasDuplicates ? sgr('35', '²') : ' ';
      const reload = skillRow.afterReload
        ? dim(
            mode === DisableMode.DISABLED
              ? ` (${DISABLED_AFTER_RELOAD})`
              : ' (takes effect after /reload)',
          )
        : '';
      const nameStr = `${isSelected ? bold(sgr('36', skill.name)) : skill.name}${reload}`;

      const tokenStr = `${fmt(skillRow.tokens)} tok`;
      const lead = `${prefix} ${statusIcon}${changedMarker}${dupMarker}`;
      lines.push(row(alignRow(lead, 8, nameStr, tokenStr, innerW, 4)));
    }

    lines.push(emptyRow());

    // Legend
    lines.push(
      row(
        dim(
          `${sgr('32', '●')} on  ${sgr('33', '◐')} manual  ${sgr('31', '○')} disabled  ${sgr('35', '²')} duplicates`,
        ),
      ),
    );

    this.renderScrollIndicator(lines, row, emptyRow, skillRows.length);

    // Discard confirmation
    if (this.state.confirmingDiscard) {
      lines.push(emptyRow());
      lines.push(
        row(
          `${sgr('33', `Discard ${pendingCount} change${pendingCount === 1 ? '' : 's'}? `)}${dim('(y/n)')}`,
        ),
      );
    }
  }

  private renderToolsView({ lines, innerW, row, emptyRow, centerRow }: Frame): void {
    lines.push(emptyRow());

    const breadcrumb = `${bold('Tools')}  ${dim('← esc to go back')}`;
    lines.push(row(breadcrumb));
    lines.push(emptyRow());
    const note = this.state.toolsSection?.note;
    if (note) {
      for (const line of wrapTextWithAnsi(note, innerW - 1)) {
        lines.push(row(dim(line)));
      }
      lines.push(emptyRow());
    }

    const activeTools = this.getVisibleTools();
    const rows = this.getToolsRows();

    lines.push(row(bold(`Active (${String(activeTools.length)})`)));
    if (rows.some((row) => row.reasserted)) {
      lines.push(row(`${sgr('33', '↻')} ${dim('re-enabled by another extension')}`));
    }
    lines.push(emptyRow());

    if (rows.length === 0) {
      lines.push(centerRow(dim(italic('No active tools'))));
      lines.push(emptyRow());
      return;
    }

    const startIdx = this.state.scrollOffset;
    const endIdx = Math.min(startIdx + this.visibleRows, rows.length);

    for (let i = startIdx; i < endIdx; i++) {
      const tool = getRequiredItem(rows, i);
      const isSelected = i === this.state.selectedIndex;
      const prefix = selectionMarker(isSelected);
      if (tool.kind === 'group' && tool.group === 'inactive') {
        const label = isSelected ? bold(sgr('36', tool.label)) : dim(tool.label);
        lines.push(row(`${prefix} ${label}`));
        continue;
      }

      const indent = '  '.repeat(tool.depth);
      const reasserted = tool.reasserted ? ` ${sgr('33', '↻')}` : '';
      let pending = '';
      let shortPending = '';
      if (tool.kind === 'tool' && tool.pending) {
        pending = ` ${dim(`(${tool.pending} from next message)`)}`;
        shortPending = ` ${dim(`(${tool.pending} next msg)`)}`;
      } else if (tool.kind === 'group' && tool.pendingCount > 0) {
        pending = ` ${dim(`(${String(tool.pendingCount)} pending)`)}`;
        shortPending = ` ${dim(`(${String(tool.pendingCount)} pend.)`)}`;
      }
      const nameStr = isSelected ? bold(sgr('36', tool.label)) : tool.label;
      const { tokens } = tool;
      const lead = `${indent}${prefix} `;
      const leadWidth = indent.length + 2;
      // On a narrow overlay, shorten the token suffix and then the status before the name.
      const layouts: [string, string][] = [
        [toolTokenSuffix(tokens, tool.inactive), reasserted + pending],
        [shortToolTokenSuffix(tokens, tool.inactive), reasserted + pending],
        [shortToolTokenSuffix(tokens, tool.inactive), reasserted + shortPending],
      ];
      const [suffix, tail] =
        layouts.find(([s, t]) => rowFits(leadWidth, tool.label, s, innerW, 4, t)) ??
        getRequiredItem(layouts, layouts.length - 1);
      lines.push(row(alignRow(lead, leadWidth, nameStr, suffix, innerW, 4, tail)));
    }

    lines.push(emptyRow());

    this.renderScrollIndicator(lines, row, emptyRow, rows.length);
  }

  // -----------------------------------------------------------------------
  // Rendering
  // -----------------------------------------------------------------------

  render(width: number): string[] {
    const terminalRows = this.tui.terminal.rows;
    if (this.cachedLines && this.cachedWidth === width && this.cachedRows === terminalRows) {
      return this.cachedLines;
    }

    // Pi cuts an overlay taller than the terminal at the bottom, footer included: show fewer
    // list rows until the overlay fits, down to MIN_VISIBLE_ROWS.
    this.visibleRows = MAX_VISIBLE_ROWS;
    let lines = this.renderFrame(width);
    while (lines.length > terminalRows && this.visibleRows > MIN_VISIBLE_ROWS) {
      this.visibleRows = Math.max(
        MIN_VISIBLE_ROWS,
        this.visibleRows - (lines.length - terminalRows),
      );
      this.selectIndex(this.state.selectedIndex);
      lines = this.renderFrame(width);
    }
    this.cachedLines = lines;
    this.cachedWidth = width;
    this.cachedRows = terminalRows;
    return lines;
  }

  private renderFrame(width: number): string[] {
    const w = Math.min(width, OVERLAY_WIDTH);
    const innerW = w - 2;
    const row = makeRow(innerW);
    const emptyRow = makeEmptyRow(innerW);
    const divider = makeDivider(innerW);
    const centerRow = makeCenterRow(innerW);

    const lines: string[] = [renderTitleBorder(innerW), emptyRow()];
    const frame: Frame = { lines, innerW, row, emptyRow, centerRow };

    // Zone 0: what the report measured, and the next request's estimate after changes
    const estimate = this.nextRequestEstimate();
    for (const note of this.notes) {
      for (const line of wrapTextWithAnsi(note, innerW - 1)) {
        lines.push(row(dim(line)));
      }
    }
    if (estimate) {
      const sign = estimate.delta >= 0 ? '+' : '−';
      const unknown =
        estimate.notPredicted.length > 0
          ? ` Not predicted: ${estimate.notPredicted.join('; ')}.`
          : '';
      const reload = estimate.afterReload ? ` ${DISABLED_AFTER_RELOAD}.` : '';
      const text = `Next request (estimate): ${fmt(estimate.total)} tokens (${sign}${fmt(Math.abs(estimate.delta))}) after your tool and skill changes. The rows below stay as the last request was measured.${unknown}${reload}`;
      for (const line of wrapTextWithAnsi(text, innerW - 1)) {
        lines.push(row(sgr('33', line)));
      }
    }
    if (this.notes.length > 0 || estimate) {
      lines.push(emptyRow());
    }

    // Zone 1: Context window usage bar
    if (this.contextWindow) {
      renderContextWindowBar(
        lines,
        this.parsed,
        this.contextWindow,
        innerW,
        row,
        emptyRow,
        divider,
      );
    }

    // Zone 2: Stacked section bar
    renderStackedBar(lines, this.parsed, innerW, row);
    lines.push(emptyRow());
    lines.push(divider());

    // Zone 3: Interactive table, skill toggle, or trace
    if (this.state.mode === 'skill-toggle') {
      this.renderSkillToggle(frame);
    } else if (this.state.mode === 'tools') {
      this.renderToolsView(frame);
    } else if (this.state.mode === 'trace' || this.state.mode === 'trace-drilldown') {
      this.renderTrace(frame);
    } else {
      this.renderInteractiveTable(frame);
    }

    // Footer
    lines.push(divider());
    lines.push(emptyRow());

    let hints: string;
    if (this.state.mode === 'skill-toggle') {
      hints = `${italic('↑↓')} navigate  ${italic('enter')} cycle state  ${italic('e')} edit  ${italic('/')} search  ${italic('ctrl+s')} save  ${italic('esc')} back`;
    } else if (this.state.mode === 'tools') {
      const selectedTool = this.getToolsRows()[this.state.selectedIndex];
      const viewHint =
        selectedTool?.kind === 'tool' && selectedTool.content ? `  ${italic('e')} view` : '';
      let enterHint =
        selectedTool?.kind === 'group' || !this.onToolToggle
          ? `  ${italic('enter')} expand/collapse`
          : `  ${italic('enter')} enable/disable`;
      if (selectedTool?.kind === 'group' && selectedTool.serverTools && this.onToolToggle) {
        // The server action first: a narrow footer is cut from the end.
        const enables = this.serverEnables(selectedTool, selectedTool.serverTools);
        enterHint = `  ${italic('space')} ${enables ? 'enable' : 'disable'} all${enterHint}`;
      }
      hints = `${italic('↑↓')} navigate${enterHint}${viewHint}  ${italic('esc')} back`;
    } else if (this.state.mode === 'trace') {
      hints = `${italic('↑↓')} navigate  ${italic('enter')} details  ${italic('e')} open  ${italic('r')} refresh  ${italic('esc')} back`;
    } else if (this.state.mode === 'trace-drilldown') {
      hints = `${italic('↑↓')} navigate  ${italic('esc')} back`;
    } else if (this.state.mode === 'drilldown') {
      const hasEditableItems = this.state.drilldownSection?.children?.some(
        (c) => c.label.startsWith('/') || c.content,
      );
      hints = hasEditableItems
        ? `${italic('↑↓')} navigate  ${italic('e')} edit  ${italic('/')} search  ${italic('esc')} back`
        : `${italic('↑↓')} navigate  ${italic('/')} search  ${italic('esc')} back`;
    } else {
      // sections mode
      const items = this.getVisibleItems();
      const selected = items[this.state.selectedIndex];
      const isBase = selected?.label.startsWith('System prompt');
      const traceHint = isBase && this.onRunTrace ? `  ${italic('t')} trace` : '';
      hints = `${italic('↑↓')} navigate  ${italic('enter')} drill-in  ${italic('e')} view${traceHint}  ${italic('/')} search  ${italic('esc')} close`;
    }
    lines.push(centerRow(dim(hints)));

    // Bottom border
    lines.push(dim(`╰${'─'.repeat(innerW)}╯`));
    return lines;
  }

  private renderInteractiveTable({ lines, innerW, row, emptyRow, centerRow }: Frame): void {
    if (this.state.mode === 'drilldown' && this.state.drilldownSection) {
      lines.push(emptyRow());
      const breadcrumb = `${bold(this.state.drilldownSection.label)}  ${dim('←  esc to go back')}`;
      lines.push(row(breadcrumb));
      const { note } = this.state.drilldownSection;
      if (note) {
        for (const line of wrapTextWithAnsi(note, innerW - 1)) {
          lines.push(row(dim(italic(line))));
        }
      }
    }

    this.renderSearchBar(lines, row, emptyRow);

    lines.push(emptyRow());

    // Table rows
    const items = this.getVisibleItems();
    if (items.length === 0) {
      lines.push(centerRow(dim(italic('No matching items'))));
      lines.push(emptyRow());
    } else {
      const startIdx = this.state.scrollOffset;
      const endIdx = Math.min(startIdx + this.visibleRows, items.length);

      for (let i = startIdx; i < endIdx; i++) {
        const item = getRequiredItem(items, i);
        const isSelected = i === this.state.selectedIndex;
        lines.push(renderTableRow(item, isSelected, innerW));
      }

      lines.push(emptyRow());

      this.renderScrollIndicator(lines, row, emptyRow, items.length);
    }
  }

  private renderSearchBar(
    lines: string[],
    row: (content: string) => string,
    emptyRow: () => string,
  ): void {
    if (!this.state.searchActive) {
      return;
    }
    lines.push(emptyRow());
    const cursor = sgr('36', '│');
    const query = this.state.searchQuery
      ? `${this.state.searchQuery}${cursor}`
      : `${cursor}${dim(italic('type to filter...'))}`;
    lines.push(row(`${dim('◎')}  ${query}`));
  }

  /** Position dots and "n/total" under a list longer than the visible window. */
  private renderScrollIndicator(
    lines: string[],
    row: (content: string) => string,
    emptyRow: () => string,
    total: number,
  ): void {
    if (total <= this.visibleRows) {
      return;
    }
    const position = this.state.selectedIndex + 1;
    const dots = rainbowDots(Math.round((position / total) * 10), 10);
    const countStr = `${position}/${total}`;
    lines.push(row(`${dots}  ${dim(countStr)}`));
    lines.push(emptyRow());
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Mount the interactive token-budget overlay in Pi's command UI. */
export async function showReport(
  parsed: ParsedPrompt,
  ctx: ExtensionCommandContext,
  options: ShowReportOptions = {},
): Promise<void> {
  await ctx.ui.custom<null>(
    (tui, theme, kb, done) => {
      const overlay = new BudgetOverlay(tui, parsed, done, options);
      return {
        render: (width: number) => overlay.render(width),
        invalidate: () => overlay.invalidate(),
        handleInput: (data: string) => {
          overlay.handleInput(data);
          tui.requestRender();
        },
      };
    },
    {
      overlay: true,
      overlayOptions: { anchor: 'center', width: OVERLAY_WIDTH },
    },
  );
}
