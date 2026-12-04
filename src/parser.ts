/**
 * Parse the assembled system prompt into measurable sections.
 *
 * The system prompt built by pi follows a predictable structure. Current pi
 * wraps each part after the preamble in a tag (`<tools>`, `<rules>`,
 * `<docs>`, `<addendum>`, `<project_context>`, `<skills>`, `<cwd>`);
 * older pi rendered the same parts untagged:
 *   1. Base prompt (built-in or SYSTEM.md; tools, guidelines, pi docs reference)
 *   2. Optional APPEND_SYSTEM.md content
 *   3. Project Context (AGENTS.md files, each under `## <path>` or
 *      `<project_instructions path="...">`)
 *   4. Skills preamble + available-skills block
 *   5. Date/time + cwd metadata footer (`<cwd>` in the tagged shape)
 *   6. Tagged sections after `<cwd>` (`systemPromptOptions.sections`, such as
 *      `<mcp_servers>`): one row each
 *   7. Runtime-appended untagged text (injected skill catalogs carved into
 *      the Agent skills section; the rest absorbed into the System prompt row)
 * Text that fits none of these is counted as Unattributed prompt text.
 */

import { encode } from 'gpt-tokenizer/encoding/o200k_base';

import { ToolEnvelope } from './enums.js';
import { renderSkillsCatalog, skillFileReadTool } from './skill-catalog-prompt.js';
import type {
  ParsedPrompt,
  PromptSection,
  SkillEntry,
  SystemPromptOptions,
  SystemPromptSkill,
  ToolEntry,
} from './types.js';
import { getRequiredItem, isRecord } from './utils.js';

/** Public result shape returned by the Token Budget Pipeline parser. */
export type { ParsedPrompt };

/** Token count using BPE tokenization (o200k_base encoding). */
export function estimateTokens(text: string): number {
  return encode(text).length;
}

interface ChildRow {
  label: string;
  chars: number;
  tokens: number;
  content?: string;
  editPath?: string;
}

interface ContextFileSpan {
  path: string;
  start: number;
  end: number;
}

interface ParsedSkillEntry extends SkillEntry {
  start: number;
  end: number;
}

/** One model-visible entry inside an injected skill catalog block. */
interface InjectedSkillEntry {
  skill: SystemPromptSkill;
  /** Span of the whole entry, relative to the rewrite region. */
  start: number;
  end: number;
}

/** One skill catalog block injected into the post-footer rewrite region. */
interface InjectedSkillCatalog {
  /** Span of the whole block, relative to the rewrite region. */
  start: number;
  end: number;
  entries: InjectedSkillEntry[];
}

// ---------------------------------------------------------------------------
// Internal helpers (defined before use to satisfy no-use-before-define)
// ---------------------------------------------------------------------------

function measureSpan(label: string, prompt: string, start: number, end: number): PromptSection {
  const text = prompt.slice(start, end);
  return {
    label,
    chars: text.length,
    tokens: estimateTokens(prompt.slice(0, end)) - estimateTokens(prompt.slice(0, start)),
    content: text,
  };
}

/** Return the smallest positive value, or -1 if none are positive. */
function firstPositive(...values: number[]): number {
  let min = -1;
  for (const v of values) {
    if (v >= 0 && (min < 0 || v < min)) {
      min = v;
    }
  }
  return min;
}

/**
 * Find where the base system prompt ends.
 *
 * The base prompt ends after the pi docs reference block. We look for
 * "- Always read pi .md files" or "- When working on pi" as the terminal
 * marker. Falls back to the first major section boundary.
 */
function findBasePromptEnd(
  prompt: string,
  projectCtxIdx: number,
  skillsPreambleIdx: number,
  dateLineIdx: number,
): number {
  const fallbackBoundary = firstPositive(projectCtxIdx, skillsPreambleIdx, dateLineIdx);
  const searchEnd = fallbackBoundary >= 0 ? fallbackBoundary : prompt.length;
  const baseRegion = prompt.slice(0, searchEnd);
  const piDocsMarker = /^- (?:Always read pi|When working on pi).+$/gm;
  let lastPiDocsEnd = -1;
  for (const match of baseRegion.matchAll(piDocsMarker)) {
    lastPiDocsEnd = match.index + match[0].length;
  }

  if (lastPiDocsEnd !== -1) {
    return lastPiDocsEnd;
  }

  return fallbackBoundary;
}

function findMetadataStart(prompt: string): number {
  const currentDateIdx = prompt.lastIndexOf('\nCurrent date:');
  const legacyDateTimeIdx = prompt.lastIndexOf('\nCurrent date and time:');
  const currentWorkingDirectoryIdx = prompt.lastIndexOf('\nCurrent working directory:');
  return firstPositive(currentDateIdx, legacyDateTimeIdx, currentWorkingDirectoryIdx);
}

const FOOTER_LINE_PATTERN = /^Current (?:date(?: and time)?|working directory): /;
const BLOCK_OPEN_LINE_PATTERN = /^<([A-Za-z][\w-]*)(?:\s[^>]*)?>\s*$/;
const BLOCK_CLOSE_LINE_PATTERN = /^<\/([A-Za-z][\w-]*)\s*>$/;

function lineSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  for (const line of text.split('\n')) {
    spans.push({ start, end: start + line.length });
    start += line.length + 1;
  }
  return spans;
}

/**
 * Find the metadata footer span: the maximal run of consecutive footer lines
 * ending at the last footer line outside any `<...>` block. Footer-format text
 * quoted inside extension-added blocks cannot move the Metadata section.
 * Returns null when no depth-0 footer line exists.
 */
function findMetadataFooter(prompt: string): { start: number; end: number } | null {
  const lines = prompt.split('\n');
  const spans = lineSpans(prompt);
  let depth = 0;
  const footerLines: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (BLOCK_OPEN_LINE_PATTERN.test(line)) {
      depth++;
    }
    if (BLOCK_CLOSE_LINE_PATTERN.test(line) && depth > 0) {
      depth--;
    }
    if (depth === 0 && FOOTER_LINE_PATTERN.test(line)) {
      footerLines.push(i);
    }
  }
  if (footerLines.length === 0) {
    return null;
  }

  let first = getRequiredItem(footerLines, footerLines.length - 1);
  while (footerLines.includes(first - 1)) {
    first--;
  }
  const last = getRequiredItem(footerLines, footerLines.length - 1);
  const firstSpan = getRequiredItem(spans, first);
  const lastSpan = getRequiredItem(spans, last);
  // Keep the historical leading "\n" that `lastIndexOf('\nCurrent ...')` gave.
  const start = first > 0 ? firstSpan.start - 1 : firstSpan.start;
  return { start, end: lastSpan.end };
}

/** Characters that extend a file path when adjacent to it. */
const PATH_BOUNDARY_PATTERN = /[\w./-]/;

/** Lines that open a catalog entry: markdown list items or XML skill tags. */
const ENTRY_MARKER_PATTERN = /^\s*(?:[-*]\s|\d+[.)]\s|<skill[\s>])/;

/** Structural lines that end an entry or a region: headings, closing tags. */
const STRUCTURAL_BOUNDARY_PATTERN = /^\s*(?:#|<\/)/;

/** True when a line can continue a catalog entry started on an earlier line. */
function isEntryContinuationLine(line: string): boolean {
  return (
    line.trim().length > 0 &&
    !ENTRY_MARKER_PATTERN.test(line) &&
    !STRUCTURAL_BOUNDARY_PATTERN.test(line)
  );
}

/**
 * Find the skill whose file path occurs in a line as a bounded path segment,
 * preferring the longest match so a path containing another path cannot win
 * by first-match order.
 */
function findBoundedPathSkill(
  line: string,
  knownSkills: readonly SystemPromptSkill[],
): SystemPromptSkill | undefined {
  let match: SystemPromptSkill | undefined;
  for (const skill of knownSkills) {
    const filePath = skill.filePath;
    const idx = filePath.length > 0 ? line.indexOf(filePath) : -1;
    if (idx === -1) {
      continue;
    }
    const beforeBoundary = idx === 0 || !PATH_BOUNDARY_PATTERN.test(line.charAt(idx - 1));
    const afterIdx = idx + filePath.length;
    const afterBoundary =
      afterIdx >= line.length || !PATH_BOUNDARY_PATTERN.test(line.charAt(afterIdx));
    if (beforeBoundary && afterBoundary && filePath.length > (match?.filePath.length ?? 0)) {
      match = skill;
    }
  }
  return match;
}

/**
 * Parse catalog entries from one injected catalog block.
 *
 * An entry is a rendered catalog item that maps to one known skill: a
 * markdown list item (`- name: ... (file: <path>)`) or an XML skill element
 * (`<skill>...<location><path></location>...</skill>`). The anchor line cites
 * the file path as a bounded segment; when that line does not open the entry
 * itself, the entry span expands over its continuation lines (a markdown
 * description wrapped across lines, or the XML element's surrounding lines)
 * so the whole entry is attributed to its skill. Lines that merely quote a
 * skill path inside prose never resolve to an entry marker and are skipped.
 */
function parseInjectedSkillEntries(
  lines: readonly string[],
  spans: readonly { start: number; end: number }[],
  openLine: number,
  closeLine: number,
  knownSkills: readonly SystemPromptSkill[],
): InjectedSkillEntry[] {
  const entries: InjectedSkillEntry[] = [];
  const claimed = new Set<number>();

  for (let anchor = openLine; anchor <= closeLine; anchor++) {
    if (claimed.has(anchor)) {
      continue;
    }
    const line = getRequiredItem(lines, anchor);
    const skill = findBoundedPathSkill(line, knownSkills);
    if (!skill || entries.some((entry) => entry.skill.name === skill.name)) {
      continue;
    }

    let startLine = anchor;
    if (!ENTRY_MARKER_PATTERN.test(line)) {
      let j = anchor - 1;
      while (
        j > openLine &&
        !claimed.has(j) &&
        isEntryContinuationLine(getRequiredItem(lines, j))
      ) {
        startLine = j;
        j--;
      }
      if (
        j >= openLine &&
        !claimed.has(j) &&
        ENTRY_MARKER_PATTERN.test(getRequiredItem(lines, j))
      ) {
        startLine = j;
      }
    }

    let endLine = anchor;
    let k = anchor + 1;
    while (k < closeLine && !claimed.has(k) && isEntryContinuationLine(getRequiredItem(lines, k))) {
      endLine = k;
      k++;
    }
    if (k <= closeLine && !claimed.has(k) && /^\s*<\/skill>/.test(getRequiredItem(lines, k))) {
      endLine = k;
    }

    if (!ENTRY_MARKER_PATTERN.test(getRequiredItem(lines, startLine))) {
      continue;
    }

    for (let claimedLine = startLine; claimedLine <= endLine; claimedLine++) {
      claimed.add(claimedLine);
    }
    entries.push({
      skill,
      start: getRequiredItem(spans, startLine).start,
      end: getRequiredItem(spans, endLine).end,
    });
  }

  return entries;
}

/**
 * Find skill catalogs injected into the post-footer rewrite region.
 *
 * Extensions that rewrite the system prompt per turn may deliver their own
 * skill catalog after Pi's footer. Detection is content-driven and
 * extension-agnostic: a balanced top-level tag block containing rendered
 * catalog entries that cite known skill file paths (from structured
 * system-prompt options) is a skill catalog, whatever tag wraps it or which
 * extension wrote it. Tagged prose about skills (path policies, usage
 * guidance) resolves to no entry and stays part of the System prompt row.
 */
function findInjectedSkillCatalogs(
  region: string,
  knownSkills: readonly SystemPromptSkill[],
): InjectedSkillCatalog[] {
  if (knownSkills.length === 0) {
    return [];
  }

  const lines = region.split('\n');
  const spans = lineSpans(region);
  const catalogs: InjectedSkillCatalog[] = [];

  let i = 0;
  while (i < lines.length) {
    const openTag = BLOCK_OPEN_LINE_PATTERN.exec(getRequiredItem(lines, i))?.[1];
    if (!openTag) {
      i++;
      continue;
    }

    let depth = 1;
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const line = getRequiredItem(lines, j);
      if (BLOCK_OPEN_LINE_PATTERN.exec(line)?.[1] === openTag) {
        depth++;
      }
      if (BLOCK_CLOSE_LINE_PATTERN.exec(line)?.[1] === openTag) {
        depth--;
        if (depth === 0) {
          closeIdx = j;
          break;
        }
      }
    }
    if (closeIdx === -1) {
      i++;
      continue;
    }

    const entries = parseInjectedSkillEntries(lines, spans, i, closeIdx, knownSkills);
    if (entries.length > 0) {
      const openSpan = getRequiredItem(spans, i);
      const closeSpan = getRequiredItem(spans, closeIdx);
      catalogs.push({ start: openSpan.start, end: closeSpan.end, entries });
    }

    i = closeIdx + 1;
  }

  return catalogs;
}

/** Fold a span outside the base prompt span into the System prompt section. */
function absorbSpan(target: PromptSection, prompt: string, start: number, end: number): void {
  const span = measureSpan(target.label, prompt, start, end);
  target.tokens += span.tokens;
  target.chars += span.chars;
  target.content = (target.content ?? '') + (span.content ?? '');
}

function findProjectContextStart(prompt: string): number {
  return firstPositive(
    prompt.indexOf('\n\n# Project Context\n'),
    prompt.indexOf('\n\n<project_context>'),
  );
}

function isPiContextFilePath(filePath: string): boolean {
  return /(?:^|\/)(?:AGENTS(?:\.override)?|CLAUDE)\.md$/i.test(filePath);
}

function contextFileSummary(paths: string[]): string {
  const names = paths
    .map((filePath) => filePath.split('/').at(-1))
    .filter((name): name is string => Boolean(name));
  const uniqueNames = [...new Set(names)];
  return uniqueNames.length > 0 ? uniqueNames.join(', ') : 'AGENTS.md, CLAUDE.md';
}

/** Parse pi context-file entries inside the Project Context section. */
function parseContextFileSpans(
  contextBlock: string,
  structuredContextPaths: ReadonlySet<string> | undefined,
  tagged: boolean,
): ContextFileSpan[] {
  const isContextPath = (filePath: string): boolean =>
    structuredContextPaths?.has(filePath) ?? isPiContextFilePath(filePath);
  // Tagged Project Context wraps every file in <project_instructions>; a
  // "## <path>" line there is file content, not a file boundary.
  const headingPattern = /^## (\/[^\r\n]+)$/gm;
  const headingMatches = tagged
    ? []
    : [...contextBlock.matchAll(headingPattern)].filter((match) =>
        isContextPath(getRequiredItem(match, 1)),
      );
  const headingSpans = headingMatches.map((match, index) => ({
    path: getRequiredItem(match, 1),
    start: match.index,
    end:
      index + 1 < headingMatches.length
        ? getRequiredItem(headingMatches, index + 1).index
        : contextBlock.length,
  }));

  const projectInstructionsPattern =
    /<project_instructions\s+path=(["'])([^"']+)\1>[\s\S]*?<\/project_instructions>/g;
  const projectInstructionSpans = [...contextBlock.matchAll(projectInstructionsPattern)]
    .filter((match) => isContextPath(getRequiredItem(match, 2)))
    .map((match) => ({
      path: getRequiredItem(match, 2),
      start: match.index,
      end: match.index + getRequiredItem(match, 0).length,
    }));

  return [...headingSpans, ...projectInstructionSpans].toSorted((a, b) => a.start - b.start);
}

/** Parse `<skill>` entries from the `<available_skills>` XML block. */
function parseSkillEntries(xmlBlock: string): ParsedSkillEntry[] {
  const entries: ParsedSkillEntry[] = [];
  const skillPattern = /<skill>([\s\S]*?)<\/skill>/g;
  const namePattern = /<name>([\s\S]*?)<\/name>/;
  const descPattern = /<description>([\s\S]*?)<\/description>/;
  const locPattern = /<location>([\s\S]*?)<\/location>/;

  for (const match of xmlBlock.matchAll(skillPattern)) {
    const fullEntry = getRequiredItem(match, 0);
    const inner = getRequiredItem(match, 1);
    const name = inner.match(namePattern)?.[1]?.trim() ?? 'unknown';
    const description = inner.match(descPattern)?.[1]?.trim() ?? '';
    const location = inner.match(locPattern)?.[1]?.trim() ?? '';

    entries.push({
      name,
      description,
      location,
      chars: fullEntry.length,
      tokens: estimateTokens(fullEntry),
      start: match.index,
      end: match.index + fullEntry.length,
    });
  }

  return entries;
}

function appendReconciliationChild(
  children: ChildRow[],
  parent: PromptSection,
  label: string,
): ChildRow[] {
  const childTokens = children.reduce((sum, child) => sum + child.tokens, 0);
  const childChars = children.reduce((sum, child) => sum + child.chars, 0);
  const overheadTokens = parent.tokens - childTokens;
  const overheadChars = Math.max(0, parent.chars - childChars);

  if (overheadTokens === 0 && overheadChars === 0) {
    return children;
  }

  return [
    ...children,
    {
      label,
      chars: overheadChars,
      tokens: overheadTokens,
    },
  ];
}

/** Compute the skills section end index, avoiding nested ternaries. */
function findSkillsSectionEnd(
  availableSkillsEnd: number,
  dateLineIdx: number,
  promptLength: number,
): number {
  if (availableSkillsEnd !== -1) {
    return availableSkillsEnd + '</available_skills>'.length;
  }
  if (dateLineIdx !== -1) {
    return dateLineIdx;
  }
  return promptLength;
}

interface Span {
  start: number;
  end: number;
}

/** One tagged section, `\n\n<name>\n…\n</name>`; the span includes the "\n\n" before it. */
interface TaggedBlock extends Span {
  name: string;
}

/** The Project Context span and how to find its files. */
interface ContextLayout extends Span {
  /** Pi's tagged `<project_context>`: files use only the `<project_instructions>` grammar. */
  tagged: boolean;
  /** Exact file spans in the prompt, when the structured options located them. */
  files?: ContextFileSpan[];
}

/**
 * Where each row's text sits in the prompt. Spans do not overlap; text that no
 * span covers becomes the Unattributed prompt text row.
 */
interface PromptLayout {
  baseLabel: string;
  /** Pi's base prompt, from the start of the prompt. */
  base: Span;
  extraSystem?: Span & { label: string };
  context?: ContextLayout;
  skills?: Span;
  metadata?: Span & { label: string };
  /** Tagged sections no Pi row owns, such as `<mcp_servers>` after `<cwd>`: one row each. */
  extensionSections: TaggedBlock[];
  /**
   * Untagged text after the metadata section. Injected skill catalogs in it
   * are carved into the Agent skills row; the rest joins the System prompt row.
   */
  rewrites: Span[];
}

const BUILT_IN_LABEL = 'System prompt [built-in]';
const CUSTOM_PROMPT_LABEL = 'System prompt [SYSTEM.md]';
const REPLACED_PROMPT_LABEL = 'System prompt [replaced by extension]';
const APPEND_LABEL = 'Extra system prompt [APPEND_SYSTEM.md]';
const TAGGED_METADATA_LABEL = 'Metadata [cwd]';
const LEGACY_METADATA_LABEL = 'Metadata [date/time, cwd]';
const UNATTRIBUTED_LABEL = 'Unattributed prompt text';

/**
 * Label of the System prompt row. With structured options the row names its
 * source only when the text shows it: the custom prompt (SYSTEM.md) as the
 * prefix, or Pi's built-in `<tools>`, `<rules>`, `<docs>` sections. Any other
 * text was put there by an extension that replaced the prompt.
 */
function systemPromptLabel(
  prompt: string,
  options: SystemPromptOptions | undefined,
  base: Span,
): string {
  if (!options) {
    return BUILT_IN_LABEL;
  }
  if (options.customPrompt) {
    return prompt.startsWith(options.customPrompt) ? CUSTOM_PROMPT_LABEL : REPLACED_PROMPT_LABEL;
  }
  return endsWithBuiltInSections(prompt.slice(base.start, base.end))
    ? BUILT_IN_LABEL
    : REPLACED_PROMPT_LABEL;
}

/** Whether the text ends with Pi's built-in `<tools>`, `<rules>` and `<docs>` sections. */
function endsWithBuiltInSections(text: string): boolean {
  const tools = text.indexOf('\n\n<tools>\n');
  const rules = tools === -1 ? -1 : text.indexOf('\n\n<rules>\n', tools);
  const docs = rules === -1 ? -1 : text.indexOf('\n\n<docs>\n', rules);
  return docs !== -1 && text.endsWith('\n</docs>');
}

/**
 * Layout of the untagged prompt shape Pi rendered before tagged sections:
 * `# Project Context`, a skills preamble, and a `Current ...:` footer.
 */
function findLegacyLayout(prompt: string, options?: SystemPromptOptions): PromptLayout {
  const metadataFooter = findMetadataFooter(prompt);
  // Depth-aware footer start keeps extension blocks from shifting boundaries;
  // the marker fallback preserves legacy behavior when no footer line exists.
  const dateLineIdx = metadataFooter ? metadataFooter.start : findMetadataStart(prompt);

  // Native catalog parsing is fenced to the pre-footer region: a catalog
  // that appears after the footer belongs to the rewrite region and is
  // measured there, never in both places.
  const nativeCatalogSearch = dateLineIdx !== -1 ? prompt.slice(0, dateLineIdx) : prompt;
  const projectCtxIdx = findProjectContextStart(prompt);
  const skillsPreambleIdx = nativeCatalogSearch.indexOf(
    '\n\nThe following skills provide specialized instructions',
  );
  const availableSkillsEnd = nativeCatalogSearch.indexOf('</available_skills>');

  // `customPrompt` positions the span only when the prompt still starts with
  // it; a `before_agent_start` rewrite can replace the whole string while the
  // structured options still report the base inputs.
  const customPrompt = options?.customPrompt;
  const baseEnd =
    customPrompt && prompt.startsWith(customPrompt)
      ? customPrompt.length
      : findBasePromptEnd(prompt, projectCtxIdx, skillsPreambleIdx, dateLineIdx);
  const nextSectionStart =
    projectCtxIdx === -1 ? firstPositive(skillsPreambleIdx, dateLineIdx) : projectCtxIdx;

  const layout: PromptLayout = {
    baseLabel: '',
    base: { start: 0, end: baseEnd >= 0 ? baseEnd : prompt.length },
    extensionSections: [],
    rewrites: [],
  };

  if (baseEnd >= 0 && nextSectionStart >= 0 && nextSectionStart > baseEnd) {
    const gap = prompt.slice(baseEnd, nextSectionStart);
    if (gap.trim().length > 0) {
      layout.extraSystem = {
        start: baseEnd,
        end: nextSectionStart,
        label: options?.appendSystemPrompt
          ? APPEND_LABEL
          : 'Extra system prompt [SYSTEM.md / APPEND_SYSTEM.md]',
      };
    } else {
      layout.base.end = nextSectionStart;
    }
  }

  if (projectCtxIdx !== -1) {
    const contextEndBoundary = firstPositive(skillsPreambleIdx, dateLineIdx);
    layout.context = {
      start: projectCtxIdx,
      end: contextEndBoundary >= 0 ? contextEndBoundary : prompt.length,
      tagged: false,
    };
  }

  if (skillsPreambleIdx !== -1) {
    layout.skills = {
      start: skillsPreambleIdx,
      end: findSkillsSectionEnd(availableSkillsEnd, dateLineIdx, prompt.length),
    };
  }

  if (dateLineIdx !== -1) {
    const metadataEnd = metadataFooter ? metadataFooter.end : prompt.length;
    layout.metadata = { start: dateLineIdx, end: metadataEnd, label: LEGACY_METADATA_LABEL };
    if (metadataEnd < prompt.length) {
      layout.rewrites.push({ start: metadataEnd, end: prompt.length });
    }
  }

  // Pi >= 0.86 renders only the tagged shape: with structured options, an
  // untagged prompt that does not start with the custom prompt is another
  // extension's text.
  layout.baseLabel = systemPromptLabel(prompt, options, layout.base);
  return layout;
}

/** Opening line of a tagged section, with the "\n\n" separator before it. */
const TAGGED_SECTION_START_PATTERN = /\n\n<([a-z][a-z0-9_-]*)>\n/y;

/** First tagged section Pi renders after the preamble. */
const FIRST_PI_SECTION_PATTERN = /\n\n<(?:tools|rules|docs|addendum|project_context|skills|cwd)>\n/;

/** Sections of Pi's built-in base prompt, in the order Pi renders them. */
const BUILT_IN_SECTIONS = ['tools', 'rules', 'docs'];

/**
 * The tagged section that opens at `start` and closes before `end`. Its close
 * tag must end a line. Undefined when no section opens there or it never
 * closes; "ambiguous" when the close tag also occurs inside the section, so
 * the text alone cannot tell where it ends.
 */
function taggedBlockAt(
  prompt: string,
  start: number,
  end: number,
): TaggedBlock | 'ambiguous' | undefined {
  TAGGED_SECTION_START_PATTERN.lastIndex = start;
  const open = TAGGED_SECTION_START_PATTERN.exec(prompt);
  if (!open) {
    return undefined;
  }
  const name = getRequiredItem(open, 1);
  const close = `\n</${name}>`;
  const closeEnds: number[] = [];
  for (
    let idx = prompt.indexOf(close, start + open[0].length);
    idx !== -1 && idx + close.length <= end;
    idx = prompt.indexOf(close, idx + 1)
  ) {
    const closeEnd = idx + close.length;
    if (closeEnd === end || prompt.charAt(closeEnd) === '\n') {
      closeEnds.push(closeEnd);
    }
  }
  if (closeEnds.length > 1) {
    return 'ambiguous';
  }
  const closeEnd = closeEnds[0];
  return closeEnd === undefined ? undefined : { name, start, end: closeEnd };
}

/** Split `[start, end)` into consecutive tagged sections; undefined unless they cover it exactly. */
function parseTaggedBlocks(prompt: string, start: number, end: number): TaggedBlock[] | undefined {
  const blocks: TaggedBlock[] = [];
  let cursor = start;
  while (cursor < end) {
    const block = taggedBlockAt(prompt, cursor, end);
    if (!block || block === 'ambiguous') {
      return undefined;
    }
    blocks.push(block);
    cursor = block.end;
  }
  return blocks;
}

/**
 * Split the text after the metadata section into tagged sections and untagged
 * text. After an ambiguous section the rest counts as untagged text.
 */
function scanSuffix(
  prompt: string,
  start: number,
  end: number,
): { blocks: TaggedBlock[]; untagged: Span[] } {
  const blocks: TaggedBlock[] = [];
  const untagged: Span[] = [];
  let textStart = start;
  let cursor = start;
  while (cursor < end) {
    const block = taggedBlockAt(prompt, cursor, end);
    if (block === 'ambiguous') {
      break;
    }
    if (block) {
      if (textStart < cursor) {
        untagged.push({ start: textStart, end: cursor });
      }
      blocks.push(block);
      cursor = block.end;
      textStart = block.end;
      continue;
    }
    const next = prompt.indexOf('\n\n<', cursor + 1);
    if (next === -1 || next >= end) {
      break;
    }
    cursor = next;
  }
  if (textStart < end) {
    untagged.push({ start: textStart, end });
  }
  return { blocks, untagged };
}

/** Give a tagged section its Pi row when that row is still free, else its own extension row. */
function assignTaggedBlock(layout: PromptLayout, block: TaggedBlock): void {
  const span = { start: block.start, end: block.end };
  if (block.name === 'addendum' && !layout.extraSystem) {
    layout.extraSystem = { ...span, label: APPEND_LABEL };
  } else if (block.name === 'project_context' && !layout.context) {
    layout.context = { ...span, tagged: true };
  } else if (block.name === 'skills' && !layout.skills) {
    layout.skills = span;
  } else if (block.name === 'cwd' && !layout.metadata) {
    layout.metadata = { ...span, label: TAGGED_METADATA_LABEL };
  } else {
    layout.extensionSections.push(block);
  }
}

/**
 * Lay out the text after the metadata section: tagged sections get rows,
 * except blocks holding an injected skill catalog, which join the untagged
 * text so the catalog is carved into the Agent skills row.
 */
function assignSuffix(
  layout: PromptLayout,
  prompt: string,
  start: number,
  knownSkills: readonly SystemPromptSkill[],
): void {
  const { blocks, untagged } = scanSuffix(prompt, start, prompt.length);
  layout.rewrites.push(...untagged);
  for (const block of blocks) {
    const text = prompt.slice(block.start, block.end);
    if (findInjectedSkillCatalogs(text, knownSkills).length > 0) {
      layout.rewrites.push({ start: block.start, end: block.end });
    } else {
      assignTaggedBlock(layout, block);
    }
  }
}

/**
 * Split the leading tagged sections that belong to Pi's built-in base prompt
 * (`<tools>`, `<rules>`, `<docs>`) from the sections after them.
 */
function splitBuiltInBase(
  blocks: TaggedBlock[],
  firstSectionStart: number,
): { base: Span; blocks: TaggedBlock[] } {
  const firstOther = blocks.findIndex((block) => !BUILT_IN_SECTIONS.includes(block.name));
  const baseCount = firstOther === -1 ? blocks.length : firstOther;
  return {
    base: { start: 0, end: blocks[baseCount - 1]?.end ?? firstSectionStart },
    blocks: blocks.slice(baseCount),
  };
}

/**
 * Lay out the text before the first located section. A known custom prompt
 * is the base; otherwise the base runs to the end of Pi's built-in sections.
 * Text after the base that is not a sequence of tagged sections stays
 * unclaimed.
 */
function layoutHead(
  prompt: string,
  end: number,
  preambleEnd: number | undefined,
): { base: Span; blocks: TaggedBlock[] } {
  if (preambleEnd !== undefined) {
    return {
      base: { start: 0, end: preambleEnd },
      blocks: parseTaggedBlocks(prompt, preambleEnd, end) ?? [],
    };
  }
  const firstSection = FIRST_PI_SECTION_PATTERN.exec(prompt.slice(0, end))?.index;
  const blocks =
    firstSection === undefined ? undefined : parseTaggedBlocks(prompt, firstSection, end);
  if (firstSection === undefined || !blocks) {
    return { base: { start: 0, end }, blocks: [] };
  }
  return splitBuiltInBase(blocks, firstSection);
}

const PROJECT_CONTEXT_INTRO = 'Project-specific instructions and guidelines:';

/** One context file as Pi's `renderProjectContext` wraps it. */
function renderProjectInstructions(file: { path: string; content: string }): string {
  return `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`;
}

/** The text of Pi's `<project_context>` section for these files. */
function renderProjectContext(files: readonly { path: string; content: string }[]): string {
  return [PROJECT_CONTEXT_INTRO, ...files.map(renderProjectInstructions)].join('\n\n');
}

/** Exact file spans inside a located `<project_context>` section that starts at `blockStart`. */
function renderedContextFileSpans(
  blockStart: number,
  files: readonly { path: string; content: string }[],
): ContextFileSpan[] {
  let cursor = blockStart + '\n\n<project_context>\n'.length + PROJECT_CONTEXT_INTRO.length;
  return files.map((file) => {
    const start = cursor + 2;
    cursor = start + renderProjectInstructions(file).length;
    return { path: file.path, start, end: cursor };
  });
}

/**
 * The sections Pi renders from these options after the base prompt, each
 * with the "\n\n" before it, in Pi's order. Mirrors `buildSystemPromptSections`.
 */
function expectedPiSections(options: SystemPromptOptions): { name: string; text: string }[] {
  const sections: [string, string][] = [];
  if (options.appendSystemPrompt) {
    sections.push(['addendum', options.appendSystemPrompt]);
  }
  const files = options.contextFiles ?? [];
  if (files.length > 0) {
    sections.push(['project_context', renderProjectContext(files)]);
  }
  const tool = skillFileReadTool(options);
  const catalog = tool ? renderSkillsCatalog(options.skills ?? [], tool) : '';
  if (catalog) {
    sections.push(['skills', catalog]);
  }
  sections.push(['cwd', options.cwd.replaceAll('\\', '/')]);
  return sections.map(([name, content]) => ({
    name,
    text: `\n\n<${name}>\n${content}\n</${name}>`,
  }));
}

/**
 * Layout anchored on the exact sections Pi renders from the structured
 * options: each expected section is located by its whole text, in Pi's
 * order, so delimiters quoted inside a file or the addendum cannot move a
 * boundary. A section whose text occurs twice is not used as an anchor.
 * Text between anchors must split into tagged sections; text after the last
 * anchor is the suffix (extension sections and runtime rewrites).
 * Undefined when no expected section is in the prompt.
 */
function findAnchoredLayout(
  prompt: string,
  options: SystemPromptOptions,
): PromptLayout | undefined {
  const customPrompt = options.customPrompt;
  const preambleEnd =
    customPrompt && prompt.startsWith(customPrompt) ? customPrompt.length : undefined;
  const anchors: TaggedBlock[] = [];
  let cursor = preambleEnd ?? 0;
  for (const expected of expectedPiSections(options)) {
    const start = prompt.indexOf(expected.text, cursor);
    if (start === -1 || prompt.includes(expected.text, start + 1)) {
      continue;
    }
    anchors.push({ name: expected.name, start, end: start + expected.text.length });
    cursor = start + expected.text.length;
  }
  const firstAnchor = anchors[0];
  if (!firstAnchor) {
    return undefined;
  }

  const head = layoutHead(prompt, firstAnchor.start, preambleEnd);
  const layout: PromptLayout = {
    baseLabel: systemPromptLabel(prompt, options, head.base),
    base: head.base,
    extensionSections: [],
    rewrites: [],
  };
  // Anchors claim their rows first; other copies of a Pi section get their own row.
  for (const anchor of anchors) {
    assignTaggedBlock(layout, anchor);
    if (anchor.name === 'project_context' && layout.context) {
      layout.context.files = renderedContextFileSpans(anchor.start, options.contextFiles ?? []);
    }
  }
  const gapBlocks = [...head.blocks];
  for (const [index, anchor] of anchors.slice(1).entries()) {
    const previous = getRequiredItem(anchors, index);
    gapBlocks.push(...(parseTaggedBlocks(prompt, previous.end, anchor.start) ?? []));
  }
  for (const block of gapBlocks) {
    assignTaggedBlock(layout, block);
  }
  const lastAnchor = getRequiredItem(anchors, anchors.length - 1);
  assignSuffix(layout, prompt, lastAnchor.end, options.skills ?? []);
  return layout;
}

/**
 * Layout of the tagged shape read from the text alone (no structured
 * options, or none of their sections is in the prompt): Pi's sections in a
 * row from the preamble to `<cwd>`, then the suffix. Undefined when the
 * sections do not reach a `<cwd>` section, when that section disagrees with
 * the options' cwd, or when an untagged legacy footer follows it. When a
 * section's end is ambiguous, the sections before it keep their rows and the
 * rest stays unclaimed.
 */
function findTextualTaggedLayout(
  prompt: string,
  options?: SystemPromptOptions,
): PromptLayout | undefined {
  const customPrompt = options?.customPrompt;
  const preambleEnd =
    customPrompt && prompt.startsWith(customPrompt) ? customPrompt.length : undefined;
  const firstSection = preambleEnd ?? FIRST_PI_SECTION_PATTERN.exec(prompt)?.index;
  if (firstSection === undefined) {
    return undefined;
  }

  const blocks: TaggedBlock[] = [];
  let declined = false;
  let cursor = firstSection;
  while (cursor < prompt.length) {
    const block = taggedBlockAt(prompt, cursor, prompt.length);
    if (block === 'ambiguous') {
      declined = true;
      break;
    }
    if (!block) {
      break;
    }
    blocks.push(block);
    cursor = block.end;
    if (block.name === 'cwd') {
      break;
    }
  }

  const cwd = blocks.find((block) => block.name === 'cwd');
  if (cwd) {
    const cwdText = prompt.slice(cwd.start, cwd.end);
    const footer = findMetadataFooter(prompt);
    if (
      (options && cwdText !== `\n\n<cwd>\n${options.cwd.replaceAll('\\', '/')}\n</cwd>`) ||
      (footer && footer.start >= cwd.end)
    ) {
      return undefined;
    }
  } else if (!declined || blocks.length === 0) {
    return undefined;
  }

  const head =
    preambleEnd === undefined
      ? splitBuiltInBase(blocks, firstSection)
      : { base: { start: 0, end: preambleEnd }, blocks };
  const layout: PromptLayout = {
    baseLabel: systemPromptLabel(prompt, options, head.base),
    base: head.base,
    extensionSections: [],
    rewrites: [],
  };
  for (const block of head.blocks) {
    assignTaggedBlock(layout, block);
  }
  if (cwd) {
    assignSuffix(layout, prompt, cwd.end, options?.skills ?? []);
  }
  return layout;
}

/** Every span the layout assigns to a row, in prompt order. */
function layoutSpans(layout: PromptLayout): Span[] {
  return [
    layout.base,
    layout.extraSystem,
    layout.context,
    layout.skills,
    layout.metadata,
    ...layout.extensionSections,
    ...layout.rewrites,
  ]
    .filter((span): span is Span => span !== undefined)
    .toSorted((a, b) => a.start - b.start);
}

/**
 * Make the layout's spans disjoint (a span that starts inside an earlier one
 * is cut to start where that one ends) and return the text no span covers.
 * The untagged layout infers boundaries from markers that can disagree; rows
 * must still partition the prompt so they sum to its total.
 */
function partitionLayout(layout: PromptLayout, promptLength: number): Span[] {
  const uncovered: Span[] = [];
  let covered = 0;
  for (const span of layoutSpans(layout)) {
    if (span.start < covered) {
      span.start = Math.min(covered, span.end);
      if (layout.context === span) {
        layout.context.files = undefined;
      }
    }
    if (span.start > covered) {
      uncovered.push({ start: covered, end: span.start });
    }
    covered = Math.max(covered, span.end);
  }
  if (covered < promptLength) {
    uncovered.push({ start: covered, end: promptLength });
  }
  return uncovered;
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

/**
 * Parse a system prompt string into sections with token estimates.
 *
 * With Pi's structured options, rows are anchored on the exact sections Pi
 * renders from them (`<addendum>`, `<project_context>`, `<skills>`,
 * `<cwd>`). Without them, or when none is in the prompt, the tagged shape is
 * read from the text; failing that, the untagged shape's markers:
 *   - `# Project Context` heading or `<project_context>` wrapper
 *   - `The following skills provide specialized instructions` preamble
 *   - `<available_skills>` / `</available_skills>` XML block
 *   - `Current date:` / `Current date and time:` footer
 * Rows partition the prompt: text no row claims is Unattributed prompt text.
 */
export function parseSystemPrompt(prompt: string, options?: SystemPromptOptions): ParsedPrompt {
  const sections: PromptSection[] = [];
  const skills: SkillEntry[] = [];

  const layout =
    (options && findAnchoredLayout(prompt, options)) ??
    findTextualTaggedLayout(prompt, options) ??
    findLegacyLayout(prompt, options);
  const unattributed = partitionLayout(layout, prompt.length);

  // 1. Base system prompt
  const systemSection = measureSpan(layout.baseLabel, prompt, layout.base.start, layout.base.end);
  sections.push(systemSection);

  if (layout.extraSystem) {
    sections.push(
      measureSpan(
        layout.extraSystem.label,
        prompt,
        layout.extraSystem.start,
        layout.extraSystem.end,
      ),
    );
  }

  // 2. Project Context / AGENTS.md and CLAUDE.md files
  if (layout.context) {
    const { start: contextStart, end: contextEnd } = layout.context;
    const contextBlock = prompt.slice(contextStart, contextEnd);
    const structuredContextPaths = options?.contextFiles
      ? new Set(options.contextFiles.map((file) => file.path))
      : undefined;
    const contextFiles =
      layout.context.files ??
      parseContextFileSpans(contextBlock, structuredContextPaths, layout.context.tagged).map(
        (file) => ({ ...file, start: contextStart + file.start, end: contextStart + file.end }),
      );
    const contextSection = measureSpan(
      `Context files [${contextFileSummary(contextFiles.map((file) => file.path))}]`,
      prompt,
      contextStart,
      contextEnd,
    );
    const children = contextFiles.map((file): ChildRow => {
      const child = measureSpan(file.path, prompt, file.start, file.end);
      return {
        label: child.label,
        chars: child.chars,
        tokens: child.tokens,
        content: child.content,
        editPath: file.path,
      };
    });

    sections.push({
      ...contextSection,
      children: appendReconciliationChild(children, contextSection, 'Context wrapper / overhead'),
    });
  }

  // 3. Skills section (native catalog). Children attach after step 5:
  // catalogs injected into the rewrite region may consolidate into this
  // same section so the report owns exactly one Agent skills row.
  let skillsSection: PromptSection | null = null;
  let skillsChildren: ChildRow[] = [];
  if (layout.skills) {
    const { start: skillsSectionStart, end: skillsSectionEnd } = layout.skills;
    const skillsBlock = prompt.slice(skillsSectionStart, skillsSectionEnd);
    const availableSkillsOffset = skillsBlock.indexOf('<available_skills>');
    const availableSkillsStart =
      availableSkillsOffset === -1 ? -1 : skillsSectionStart + availableSkillsOffset;
    const availableSkillsEndOffset = skillsBlock.indexOf('</available_skills>');
    const availableSkillsEnd =
      availableSkillsEndOffset === -1 ? -1 : skillsSectionStart + availableSkillsEndOffset;
    const parsedSkillEntries: ParsedSkillEntry[] = [];
    if (availableSkillsStart !== -1 && availableSkillsEnd !== -1) {
      const xmlBlock = prompt.slice(
        availableSkillsStart,
        availableSkillsEnd + '</available_skills>'.length,
      );
      parsedSkillEntries.push(...parseSkillEntries(xmlBlock));
      skills.push(
        ...parsedSkillEntries.map((entry) => ({
          name: entry.name,
          description: entry.description,
          location: entry.location,
          chars: entry.chars,
          tokens: entry.tokens,
        })),
      );
    }

    skillsSection = measureSpan(
      `Agent skills [${String(options?.skills?.length ?? skills.length)} total, ${String(skills.length)} model-visible]`,
      prompt,
      skillsSectionStart,
      skillsSectionEnd,
    );
    skillsChildren = parsedSkillEntries.map((entry): ChildRow => {
      const child = measureSpan(
        entry.name,
        prompt,
        availableSkillsStart + entry.start,
        availableSkillsStart + entry.end,
      );
      const promptSkill = skills.find((skill) => skill.name === entry.name);
      if (promptSkill) {
        promptSkill.tokens = child.tokens;
      }
      return {
        label: child.label,
        chars: child.chars,
        tokens: child.tokens,
        content: child.content,
        editPath: entry.location,
      };
    });

    sections.push(skillsSection);
  }

  // 4. Metadata footer
  if (layout.metadata) {
    sections.push(
      measureSpan(layout.metadata.label, prompt, layout.metadata.start, layout.metadata.end),
    );
  }

  // 5. Untagged text after the metadata section. Skill catalogs injected
  // here are carved out into a measured Agent skills section; everything
  // else is absorbed into the System prompt row: it is part of the effective
  // system-prompt text the model sees, and totals keep reconciling.
  let runtimePromptRewrites = false;
  let injectedSkillCatalogsFound = false;
  for (const rewrite of layout.rewrites) {
    const region = prompt.slice(rewrite.start, rewrite.end);
    runtimePromptRewrites ||= region.trim().length > 0;
    const injectedCatalogs = findInjectedSkillCatalogs(region, options?.skills ?? []);

    // Carved and absorbed spans partition the region, so rows reconcile to
    // the prompt total; BPE boundary effects land in the reconciliation child.
    let cursor = rewrite.start;
    for (const catalog of injectedCatalogs) {
      if (rewrite.start + catalog.start > cursor) {
        absorbSpan(systemSection, prompt, cursor, rewrite.start + catalog.start);
      }
      cursor = rewrite.start + catalog.end;
    }
    if (cursor < rewrite.end) {
      absorbSpan(systemSection, prompt, cursor, rewrite.end);
    }

    if (injectedCatalogs.length > 0) {
      injectedSkillCatalogsFound = true;
      if (!skillsSection) {
        skillsSection = {
          label: 'Agent skills [0 total, 0 model-visible]',
          chars: 0,
          tokens: 0,
          content: '',
        };
        sections.push(skillsSection);
      }
      for (const catalog of injectedCatalogs) {
        const span = measureSpan(
          'injected skill catalog',
          prompt,
          rewrite.start + catalog.start,
          rewrite.start + catalog.end,
        );
        skillsSection.tokens += span.tokens;
        skillsSection.chars += span.chars;
        skillsSection.content = (skillsSection.content ?? '') + (span.content ?? '');
        for (const entry of catalog.entries) {
          const alreadyVisible = skills.some((skill) => skill.name === entry.skill.name);
          const child = measureSpan(
            entry.skill.name,
            prompt,
            rewrite.start + entry.start,
            rewrite.start + entry.end,
          );
          if (!alreadyVisible) {
            skillsChildren.push({
              label: child.label,
              chars: child.chars,
              tokens: child.tokens,
              content: child.content,
              editPath: entry.skill.filePath,
            });
            skills.push({
              name: entry.skill.name,
              description: entry.skill.description,
              location: entry.skill.filePath,
              chars: child.chars,
              tokens: child.tokens,
            });
          }
        }
      }
    }
  }

  if (skillsSection) {
    skillsSection.label = `Agent skills [${String(options?.skills?.length ?? skills.length)} total, ${String(skills.length)} model-visible]`;
    skillsSection.children = appendReconciliationChild(
      skillsChildren,
      skillsSection,
      'Skills preamble / catalog wrapper overhead',
    );
  }

  // 6. Tagged sections no Pi row owns, one row each, then the text no row claims.
  for (const block of layout.extensionSections) {
    sections.push(measureSpan(`Extension section [${block.name}]`, prompt, block.start, block.end));
  }
  const [firstUnattributed, ...moreUnattributed] = unattributed;
  if (firstUnattributed) {
    const unattributedSection = measureSpan(
      UNATTRIBUTED_LABEL,
      prompt,
      firstUnattributed.start,
      firstUnattributed.end,
    );
    for (const span of moreUnattributed) {
      absorbSpan(unattributedSection, prompt, span.start, span.end);
    }
    sections.push(unattributedSection);
  }

  const totalChars = prompt.length;
  const totalTokens = estimateTokens(prompt);

  return {
    sections,
    totalChars,
    totalTokens,
    skills,
    skillsCatalogPresent: layout.skills !== undefined || injectedSkillCatalogsFound,
    runtimePromptRewrites,
  };
}

// ---------------------------------------------------------------------------
// Tool definitions section
// ---------------------------------------------------------------------------

interface ToolDefinitionInput {
  name: string;
  description: string;
  parameters: unknown;
}

interface ToolSchemaPayload {
  name: string;
  description: string;
  parameters: unknown;
}

interface ToolEnvelopeVariantPayload {
  name: ToolEnvelope;
  payload: unknown;
}

function createToolSchemaPayload(tool: ToolDefinitionInput): ToolSchemaPayload {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

function toolParametersObject(parameters: unknown): Record<string, unknown> {
  return isRecord(parameters) ? parameters : {};
}

function buildToolEnvelopeChildPayload(tool: ToolDefinitionInput, envelope: ToolEnvelope): unknown {
  if (envelope === ToolEnvelope.COMPACT) {
    return createToolSchemaPayload(tool);
  }

  if (envelope === ToolEnvelope.OPEN_AI_RESPONSES) {
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    };
  }

  if (envelope === ToolEnvelope.OPEN_AI_CHAT || envelope === ToolEnvelope.MISTRAL) {
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: false,
      },
    };
  }

  if (envelope === ToolEnvelope.ANTHROPIC) {
    const parameters = toolParametersObject(tool.parameters);
    return {
      name: tool.name,
      description: tool.description,
      input_schema: {
        type: 'object',
        properties: parameters.properties ?? {},
        required: parameters.required ?? [],
        // Mirror pi-ai's Anthropic input_schema (additionalProperties since pi 1.6.0).
        ...(parameters.additionalProperties === undefined
          ? {}
          : { additionalProperties: parameters.additionalProperties }),
        ...(parameters.$defs === undefined ? {} : { $defs: parameters.$defs }),
        ...(parameters.definitions === undefined ? {} : { definitions: parameters.definitions }),
      },
    };
  }

  if (envelope === ToolEnvelope.BEDROCK) {
    return {
      toolSpec: {
        name: tool.name,
        description: tool.description,
        inputSchema: { json: tool.parameters },
      },
    };
  }

  return {
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parameters,
  };
}

function buildToolEnvelopePayload(tools: ToolDefinitionInput[], envelope: ToolEnvelope): unknown {
  const childPayloads = tools.map((tool) => buildToolEnvelopeChildPayload(tool, envelope));

  if (envelope === ToolEnvelope.BEDROCK) {
    return {
      tools: childPayloads,
    };
  }

  if (envelope === ToolEnvelope.GOOGLE) {
    return [
      {
        functionDeclarations: childPayloads,
      },
    ];
  }

  return childPayloads;
}

/** Select the default tool envelope for a provider identifier. */
export function toolEnvelopeForProvider(provider?: string): ToolEnvelope {
  const normalizedProvider = provider?.toLowerCase() ?? '';
  if (normalizedProvider.includes('anthropic')) {
    return ToolEnvelope.ANTHROPIC;
  }
  if (normalizedProvider.includes('bedrock') || normalizedProvider.includes('amazon')) {
    return ToolEnvelope.BEDROCK;
  }
  if (
    normalizedProvider.includes('google') ||
    normalizedProvider.includes('gemini') ||
    normalizedProvider.includes('vertex')
  ) {
    return ToolEnvelope.GOOGLE;
  }
  if (normalizedProvider.includes('mistral')) {
    return ToolEnvelope.MISTRAL;
  }
  return ToolEnvelope.OPEN_AI_RESPONSES;
}

/** Select the tool envelope from Pi's API identifier with provider fallback. */
export function toolEnvelopeForModel(api?: string, provider?: string): ToolEnvelope {
  switch (api) {
    case 'anthropic-messages': {
      return ToolEnvelope.ANTHROPIC;
    }
    case 'bedrock-converse-stream': {
      return ToolEnvelope.BEDROCK;
    }
    case 'google-generative-ai':
    case 'google-vertex': {
      return ToolEnvelope.GOOGLE;
    }
    case 'mistral-conversations': {
      return ToolEnvelope.MISTRAL;
    }
    case 'openai-completions': {
      return ToolEnvelope.OPEN_AI_CHAT;
    }
    case 'azure-openai-responses':
    case 'openai-codex-responses':
    case 'openai-responses': {
      return ToolEnvelope.OPEN_AI_RESPONSES;
    }
    default: {
      return toolEnvelopeForProvider(provider);
    }
  }
}

function buildToolEnvelopeVariants(tools: ToolDefinitionInput[]): ToolEnvelopeVariantPayload[] {
  return [
    ToolEnvelope.COMPACT,
    ToolEnvelope.OPEN_AI_RESPONSES,
    ToolEnvelope.OPEN_AI_CHAT,
    ToolEnvelope.ANTHROPIC,
    ToolEnvelope.BEDROCK,
    ToolEnvelope.GOOGLE,
    ToolEnvelope.MISTRAL,
  ].map((name) => ({
    name,
    payload: buildToolEnvelopePayload(tools, name),
  }));
}

/**
 * Build a PromptSection for tool definitions (function schemas sent to the LLM).
 *
 * Tool definitions are not part of the system prompt text — they're sent via
 * the function-calling API — but they consume context window tokens. This
 * builds a section to make that cost visible.
 *
 * Returns null if there are no tools.
 */
export function buildToolDefinitionsSection(
  tools: ToolDefinitionInput[],
  activeToolNames?: string[],
  countedEnvelope: ToolEnvelope = ToolEnvelope.COMPACT,
): PromptSection | null {
  if (tools.length === 0) {
    return null;
  }

  const activeSet = activeToolNames ? new Set(activeToolNames) : null;
  const countedTools = activeSet ? tools.filter((tool) => activeSet.has(tool.name)) : tools;
  const inactiveTools = activeSet ? tools.filter((tool) => !activeSet.has(tool.name)) : [];

  function serializeTools(input: ToolDefinitionInput[]): ToolEntry[] {
    return input.map((tool) => {
      const payload = buildToolEnvelopeChildPayload(tool, countedEnvelope);
      const content = JSON.stringify(payload, null, 2);
      const countedPayload = JSON.stringify(payload);
      return {
        name: tool.name,
        chars: content.length,
        tokens: estimateTokens(countedPayload),
        content,
      };
    });
  }

  const activeEnvelopePayload = buildToolEnvelopePayload(countedTools, countedEnvelope);
  const activeEntries = serializeTools(countedTools);
  const inactiveEntries = serializeTools(inactiveTools);
  const variants = buildToolEnvelopeVariants(countedTools).map((variant) => {
    const content = JSON.stringify(variant.payload, null, 2);
    return {
      name: variant.name,
      chars: content.length,
      tokens: estimateTokens(JSON.stringify(variant.payload)),
      content,
    };
  });

  const children: {
    label: string;
    chars: number;
    tokens: number;
    content?: string;
  }[] = [];
  const totalContent = JSON.stringify(activeEnvelopePayload, null, 2);
  const totalTokens = estimateTokens(JSON.stringify(activeEnvelopePayload));
  const totalChars = totalContent.length;

  for (const tool of activeEntries) {
    children.push({
      label: tool.name,
      chars: tool.chars,
      tokens: tool.tokens,
      content: tool.content,
    });
  }

  const reconciledChildren = appendReconciliationChild(
    children,
    {
      label: 'Tool definitions',
      chars: totalChars,
      tokens: totalTokens,
    },
    'Tool envelope overhead',
  );

  const label = activeSet
    ? `Tools [${String(tools.length)} total, ${String(countedTools.length)} active]`
    : `Tools [${String(tools.length)} total]`;

  return {
    label,
    chars: totalChars,
    tokens: totalTokens,
    tools: {
      active: activeEntries,
      inactive: inactiveEntries,
      variants,
      countedEnvelope,
    },
    children: reconciledChildren,
  };
}
