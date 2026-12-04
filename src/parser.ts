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
 *   6. Runtime-appended trailing text (injected skill catalogs carved into
 *      the Agent skills section; the rest absorbed into the System prompt row)
 */

import { encode } from 'gpt-tokenizer/encoding/o200k_base';

import { ToolEnvelope } from './enums.js';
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
  structuredContextPaths?: ReadonlySet<string>,
): ContextFileSpan[] {
  const isContextPath = (filePath: string): boolean =>
    structuredContextPaths?.has(filePath) ?? isPiContextFilePath(filePath);
  const headingPattern = /^## (\/[^\r\n]+)$/gm;
  const headingMatches = [...contextBlock.matchAll(headingPattern)].filter((match) =>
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

/** Where each System prompt row sits in the prompt; absent spans have no row. */
interface PromptLayout {
  /** Pi's base prompt, from the start of the prompt. */
  base: Span;
  /** Further spans folded into the System prompt row. */
  baseExtras: Span[];
  extraSystem?: Span & { label: string };
  context?: Span;
  skills?: Span;
  metadata?: Span;
  /** Start of the text that runtime rewrites appended after the metadata footer. */
  rewriteStart?: number;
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
    base: { start: 0, end: baseEnd >= 0 ? baseEnd : prompt.length },
    baseExtras: [],
  };

  if (baseEnd >= 0 && nextSectionStart >= 0 && nextSectionStart > baseEnd) {
    const gap = prompt.slice(baseEnd, nextSectionStart);
    if (gap.trim().length > 0) {
      layout.extraSystem = {
        start: baseEnd,
        end: nextSectionStart,
        label: options?.appendSystemPrompt
          ? 'Extra system prompt [APPEND_SYSTEM.md]'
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
    layout.metadata = { start: dateLineIdx, end: metadataEnd };
    layout.rewriteStart = metadataEnd;
  }

  return layout;
}

/** Opening line of a tagged section, with the "\n\n" separator before it. */
const TAGGED_SECTION_START_PATTERN = /\n\n<([a-z][a-z0-9_-]*)>\n/y;

/** First tagged section Pi renders after the preamble. */
const FIRST_PI_SECTION_PATTERN = /\n\n<(?:tools|rules|docs|addendum|project_context|skills|cwd)>\n/;

/** Pi sections that get their own row; other sections fold into the System prompt row. */
const PI_ROW_SECTIONS = new Set(['addendum', 'project_context', 'skills', 'cwd']);

function startsTaggedSection(prompt: string, index: number): boolean {
  TAGGED_SECTION_START_PATTERN.lastIndex = index;
  return TAGGED_SECTION_START_PATTERN.test(prompt);
}

/**
 * End of the tagged section `name` whose content starts at `contentStart`:
 * the first `\n</name>` that ends the prompt or precedes the next section,
 * else the first `\n</name>` at all (text a rewrite appended may follow it).
 */
function findTaggedSectionEnd(prompt: string, name: string, contentStart: number): number {
  const close = `\n</${name}>`;
  let fallback = -1;
  for (
    let idx = prompt.indexOf(close, contentStart);
    idx !== -1;
    idx = prompt.indexOf(close, idx + 1)
  ) {
    const end = idx + close.length;
    if (end === prompt.length || startsTaggedSection(prompt, end)) {
      return end;
    }
    if (fallback === -1) {
      fallback = end;
    }
  }
  return fallback;
}

/**
 * Layout of the tagged prompt shape: Pi's `buildSystemPrompt` joins its
 * sections with "\n\n" and wraps each section after the preamble in a tag
 * (`<tools>`, `<rules>`, `<docs>`, `<addendum>`, `<project_context>`,
 * `<skills>`, `<cwd>`). Each row owns the separator before its section.
 * Returns null unless the sections run from the preamble to a `<cwd>`
 * section; text after `<cwd>` is the rewrite region.
 */
function findTaggedLayout(prompt: string, options?: SystemPromptOptions): PromptLayout | null {
  const customPrompt = options?.customPrompt;
  const preambleEnd =
    customPrompt && prompt.startsWith(customPrompt)
      ? customPrompt.length
      : (FIRST_PI_SECTION_PATTERN.exec(prompt)?.index ?? -1);
  if (preambleEnd === -1) {
    return null;
  }

  const blocks: (Span & { name: string })[] = [];
  let cursor = preambleEnd;
  while (!blocks.some((block) => block.name === 'cwd')) {
    TAGGED_SECTION_START_PATTERN.lastIndex = cursor;
    const match = TAGGED_SECTION_START_PATTERN.exec(prompt);
    if (!match) {
      break;
    }
    const name = getRequiredItem(match, 1);
    const end = findTaggedSectionEnd(prompt, name, cursor + match[0].length);
    if (end === -1) {
      break;
    }
    blocks.push({ name, start: cursor, end });
    cursor = end;
  }

  const cwd = blocks.find((block) => block.name === 'cwd');
  if (!cwd) {
    return null;
  }

  const rows = new Map<string, Span>();
  const baseExtras: Span[] = [];
  for (const block of blocks) {
    if (PI_ROW_SECTIONS.has(block.name) && !rows.has(block.name)) {
      rows.set(block.name, { start: block.start, end: block.end });
    } else if (rows.size > 0) {
      baseExtras.push({ start: block.start, end: block.end });
    }
  }
  const firstRowStart = getRequiredItem(
    blocks,
    blocks.findIndex((block) => rows.has(block.name)),
  ).start;
  const addendum = rows.get('addendum');

  return {
    base: { start: 0, end: firstRowStart },
    baseExtras,
    extraSystem: addendum && { ...addendum, label: 'Extra system prompt [APPEND_SYSTEM.md]' },
    context: rows.get('project_context'),
    skills: rows.get('skills'),
    metadata: cwd,
    rewriteStart: cwd.end,
  };
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

/**
 * Parse a system prompt string into sections with token estimates.
 *
 * Reads Pi's tagged section shape (`<addendum>`, `<project_context>`,
 * `<skills>`, `<cwd>`, ...) and falls back to the untagged shape's markers:
 *   - `# Project Context` heading or `<project_context>` wrapper
 *   - `The following skills provide specialized instructions` preamble
 *   - `<available_skills>` / `</available_skills>` XML block
 *   - `Current date:` / `Current date and time:` footer
 */
export function parseSystemPrompt(prompt: string, options?: SystemPromptOptions): ParsedPrompt {
  const sections: PromptSection[] = [];
  const skills: SkillEntry[] = [];

  const layout = findTaggedLayout(prompt, options) ?? findLegacyLayout(prompt, options);

  // 1. Base system prompt: SYSTEM.md when a custom prompt replaces Pi's own.
  const systemSection = measureSpan(
    options?.customPrompt ? 'System prompt [SYSTEM.md]' : 'System prompt [built-in]',
    prompt,
    layout.base.start,
    layout.base.end,
  );
  for (const extra of layout.baseExtras) {
    absorbSpan(systemSection, prompt, extra.start, extra.end);
  }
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
    const contextFiles = parseContextFileSpans(contextBlock, structuredContextPaths);
    const contextSection = measureSpan(
      `Context files [${contextFileSummary(contextFiles.map((file) => file.path))}]`,
      prompt,
      contextStart,
      contextEnd,
    );
    const children = contextFiles.map((file): ChildRow => {
      const child = measureSpan(
        file.path,
        prompt,
        contextStart + file.start,
        contextStart + file.end,
      );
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
  let runtimePromptRewrites = false;
  let injectedSkillCatalogsFound = false;
  if (layout.metadata) {
    const metadataEnd = layout.rewriteStart ?? layout.metadata.end;
    sections.push(
      measureSpan('Metadata [date/time, cwd]', prompt, layout.metadata.start, layout.metadata.end),
    );

    // 5. Content appended after the footer by runtime prompt rewrites.
    // Skill catalogs injected here are carved out into a measured Agent
    // skills section; everything else is absorbed into the System prompt
    // row: it is part of the effective system-prompt text the model sees,
    // and totals keep reconciling.
    const remainder = prompt.slice(metadataEnd);
    runtimePromptRewrites = remainder.trim().length > 0;
    if (runtimePromptRewrites) {
      const injectedCatalogs = findInjectedSkillCatalogs(remainder, options?.skills ?? []);

      // Absorb the rewrite region minus carved catalog spans. Carved and
      // absorbed spans partition the region, so rows reconcile to the prompt
      // total; BPE boundary effects land in the reconciliation child.
      let cursor = metadataEnd;
      for (const catalog of injectedCatalogs) {
        if (metadataEnd + catalog.start > cursor) {
          absorbSpan(systemSection, prompt, cursor, metadataEnd + catalog.start);
        }
        cursor = metadataEnd + catalog.end;
      }
      if (cursor < prompt.length) {
        absorbSpan(systemSection, prompt, cursor, prompt.length);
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
            metadataEnd + catalog.start,
            metadataEnd + catalog.end,
          );
          skillsSection.tokens += span.tokens;
          skillsSection.chars += span.chars;
          skillsSection.content = (skillsSection.content ?? '') + (span.content ?? '');
          for (const entry of catalog.entries) {
            const alreadyVisible = skills.some((skill) => skill.name === entry.skill.name);
            const child = measureSpan(
              entry.skill.name,
              prompt,
              metadataEnd + entry.start,
              metadataEnd + entry.end,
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
  }

  if (skillsSection) {
    skillsSection.label = `Agent skills [${String(options?.skills?.length ?? skills.length)} total, ${String(skills.length)} model-visible]`;
    skillsSection.children = appendReconciliationChild(
      skillsChildren,
      skillsSection,
      'Skills preamble / catalog wrapper overhead',
    );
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
