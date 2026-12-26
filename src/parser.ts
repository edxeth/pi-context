/**
 * Parse the assembled system prompt into measurable sections.
 *
 * Pi renders the system prompt as a preamble followed by tagged sections
 * (`<${name}>\n…\n</${name}>`):
 *   1. Base prompt: the preamble (built-in or SYSTEM.md) and, for the
 *      built-in prompt, `<tools>`, `<rules>` and `<docs>`
 *   2. Optional `<addendum>` (APPEND_SYSTEM.md)
 *   3. `<project_context>` (AGENTS.md files, each in
 *      `<project_instructions path="...">`)
 *   4. `<skills>` (the available-skills catalog)
 *   5. `<cwd>`, the metadata section
 *   6. Tagged sections from `<cwd>` on (`systemPromptOptions.sections` that
 *      Pi appends, such as `<mcp_servers>`, and sections a rewrite inserts):
 *      one Extension section row each, named by the tag, also when the tag is
 *      one of Pi's own names
 *   7. Runtime-appended untagged text (injected skill catalogs carved into
 *      the Agent skills section; the rest absorbed into the System prompt row)
 * A prompt that is not this shape, such as one an extension forced, is the
 * System prompt row (see `opaqueLayout`). Text that fits none of these, or
 * whose place the text cannot decide, is counted as Unattributed prompt text.
 */

import { createRequire } from 'node:module';
import * as path from 'node:path';

import type * as O200kBase from 'gpt-tokenizer/encoding/o200k_base';

import { ToolEnvelope } from './enums.js';
import {
  PROJECT_CONTEXT_INTRO,
  renderPiSections,
  renderProjectContext,
  renderProjectInstructions,
} from './pi-prompt-sections.js';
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

type O200kTokenizer = Pick<typeof O200kBase, 'encode'>;

const TOKENIZER_MODULE = 'gpt-tokenizer/encoding/o200k_base';
const requireFromHere = createRequire(import.meta.url);
let tokenizer: O200kTokenizer | undefined;

function isO200kTokenizer(value: unknown): value is O200kTokenizer {
  return isRecord(value) && typeof value.encode === 'function';
}

function loadTokenizer(): O200kTokenizer {
  const loaded: unknown = requireFromHere(TOKENIZER_MODULE);
  if (!isO200kTokenizer(loaded)) {
    throw new TypeError(`Cannot count tokens: ${TOKENIZER_MODULE} has no encode function`);
  }
  return loaded;
}

/**
 * Token count using BPE tokenization (o200k_base encoding).
 *
 * The first count loads the tokenizer: its vocabulary takes about 50 MB in every Pi process,
 * and a session that never opens `/context` counts nothing.
 */
export function estimateTokens(text: string): number {
  tokenizer ??= loadTokenizer();
  return tokenizer.encode(text).length;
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
  /** Whether the entry renders the skill's name, so its file may be offered for editing. */
  named: boolean;
}

/** One skill catalog block injected into the rewrite region after `<cwd>`. */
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
  if (start < 0 || end < start || end > prompt.length) {
    throw new RangeError(
      `Cannot measure prompt span [${String(start)}, ${String(end)}) of "${label}" in a prompt of ${String(prompt.length)} characters`,
    );
  }
  const text = prompt.slice(start, end);
  return {
    label,
    chars: text.length,
    tokens: estimateTokens(prompt.slice(0, end)) - estimateTokens(prompt.slice(0, start)),
    content: text,
  };
}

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

/** Characters that extend a skill name when adjacent to it. */
const NAME_BOUNDARY_PATTERN = /[\w-]/;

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

/** Escape text as Pi's skill catalog renderer does (`escapeXml` in Pi's skills.ts). */
function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Undo `escapeXml`. */
function unescapeXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/** The forms a skill's name takes in a rendered catalog: raw and XML-escaped. */
function renderedNames(skill: SystemPromptSkill): string[] {
  return [...new Set([skill.name, escapeXml(skill.name)])].filter((name) => name.length > 0);
}

/**
 * Whether `text`, without the skill's file path, holds the skill's name (raw
 * or XML-escaped) as a bounded word.
 */
function namesSkill(text: string, skill: SystemPromptSkill): boolean {
  const rest = skill.filePath.length > 0 ? text.replaceAll(skill.filePath, ' ') : text;
  return renderedNames(skill).some((name) => {
    for (let idx = rest.indexOf(name); idx !== -1; idx = rest.indexOf(name, idx + 1)) {
      const end = idx + name.length;
      if (
        (idx === 0 || !NAME_BOUNDARY_PATTERN.test(rest.charAt(idx - 1))) &&
        (end >= rest.length || !NAME_BOUNDARY_PATTERN.test(rest.charAt(end)))
      ) {
        return true;
      }
    }
    return false;
  });
}

/**
 * The edit path of a rendered `<skill>` entry: the structured skill's file
 * when one skill has the rendered name and location (XML-escaped as Pi renders
 * them; paths compared normalized). Nothing otherwise, so a rewritten entry
 * that points at another file stays read-only.
 */
function verifiedSkillFile(
  renderedName: string,
  renderedLocation: string,
  skills: readonly SystemPromptSkill[] | undefined,
): { editPath?: string } {
  if (renderedLocation.length === 0) {
    return {};
  }
  const name = unescapeXml(renderedName);
  const location = path.normalize(unescapeXml(renderedLocation));
  const skill = skills?.find(
    (entry) =>
      entry.name === name &&
      entry.filePath.length > 0 &&
      path.normalize(entry.filePath) === location,
  );
  return skill ? { editPath: skill.filePath } : {};
}

/** A markdown list item line; group 1 is its indentation. */
const LIST_ITEM_PATTERN = /^(\s*)(?:[-*]|\d+[.)])\s/;
const SKILL_OPEN_PATTERN = /^\s*<skill[\s>]/;
const SKILL_CLOSE_PATTERN = /<\/skill>/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The `<skill>` element whose lines hold line `anchor`, as its first and last
 * line, inside the block `(openLine, closeLine)`; undefined when the anchor is
 * not inside one.
 */
function skillElementAround(
  lines: readonly string[],
  anchor: number,
  openLine: number,
  closeLine: number,
): { first: number; last: number } | undefined {
  let first = -1;
  for (let j = anchor; j > openLine; j--) {
    const line = getRequiredItem(lines, j);
    if (SKILL_OPEN_PATTERN.test(line)) {
      first = j;
      break;
    }
    if (j < anchor && SKILL_CLOSE_PATTERN.test(line)) {
      return undefined;
    }
  }
  if (first === -1) {
    return undefined;
  }
  for (let k = anchor; k < closeLine; k++) {
    const line = getRequiredItem(lines, k);
    if (SKILL_CLOSE_PATTERN.test(line)) {
      return { first, last: k };
    }
    if (k > anchor && SKILL_OPEN_PATTERN.test(line)) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The first line of the list item that holds line `anchor`: the anchor itself
 * when it is the item's marker line; the marker above it when the anchor is an
 * indented continuation line of the item, or an unindented line directly under
 * an item that names the skill. Undefined otherwise: a line that quotes a path
 * below an unrelated item is prose.
 */
function listItemAround(
  lines: readonly string[],
  anchor: number,
  openLine: number,
  skill: SystemPromptSkill,
): number | undefined {
  const line = getRequiredItem(lines, anchor);
  if (LIST_ITEM_PATTERN.test(line)) {
    return anchor;
  }
  let j = anchor - 1;
  while (j > openLine && isEntryContinuationLine(getRequiredItem(lines, j))) {
    j--;
  }
  const marker = j > openLine ? LIST_ITEM_PATTERN.exec(getRequiredItem(lines, j)) : null;
  if (!marker) {
    return undefined;
  }
  if (indentOf(line) > (marker[1] ?? '').length) {
    return j;
  }
  return namesSkill(lines.slice(j, anchor + 1).join('\n'), skill) ? j : undefined;
}

/** Whether a list item's text starts with the skill's name, as `- name: …` or `- **name** …`. */
function listItemRendersName(markerLine: string, skill: SystemPromptSkill): boolean {
  const text = markerLine.replace(LIST_ITEM_PATTERN, '').replace(/^[*_`[]+/, '');
  return renderedNames(skill).some(
    (name) => text.startsWith(name) && !NAME_BOUNDARY_PATTERN.test(text.charAt(name.length)),
  );
}

/** Whether a `<skill>` element's `<name>` is the skill's name. */
function elementRendersName(element: string, skill: SystemPromptSkill): boolean {
  const name = /<name>([\s\S]*?)<\/name>/.exec(element)?.[1];
  return name !== undefined && unescapeXml(name.trim()) === skill.name;
}

/**
 * Parse catalog entries from one injected catalog block.
 *
 * An entry is a rendered catalog item that maps to one known skill, found
 * from a line that cites the skill's file path as a bounded segment, when
 * that line is part of a whole entry:
 *   - inside a `<skill>…</skill>` element, in any child order;
 *   - on a markdown list item's marker line;
 *   - on an indented continuation line of a list item;
 *   - on an unindented line directly under a list item that names the skill.
 * A markdown entry spans its marker line and its continuation lines. Lines
 * that merely quote a skill path inside prose are no entry. An entry names
 * its skill when its rendered name (`<name>`, or the start of the list item)
 * is the skill's name, raw or XML-escaped.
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
    const skill = findBoundedPathSkill(getRequiredItem(lines, anchor), knownSkills);
    if (!skill || entries.some((entry) => entry.skill.name === skill.name)) {
      continue;
    }

    let startLine: number;
    let endLine: number;
    let named: boolean;
    const element = skillElementAround(lines, anchor, openLine, closeLine);
    if (element) {
      startLine = element.first;
      endLine = element.last;
      named = elementRendersName(lines.slice(startLine, endLine + 1).join('\n'), skill);
    } else {
      const itemStart = listItemAround(lines, anchor, openLine, skill);
      if (itemStart === undefined) {
        continue;
      }
      startLine = itemStart;
      endLine = anchor;
      while (
        endLine + 1 < closeLine &&
        !claimed.has(endLine + 1) &&
        isEntryContinuationLine(getRequiredItem(lines, endLine + 1))
      ) {
        endLine++;
      }
      named = listItemRendersName(getRequiredItem(lines, startLine), skill);
    }

    let free = true;
    for (let line = startLine; line <= endLine; line++) {
      free &&= !claimed.has(line);
    }
    if (!free) {
      continue;
    }
    for (let claimedLine = startLine; claimedLine <= endLine; claimedLine++) {
      claimed.add(claimedLine);
    }
    entries.push({
      skill,
      start: getRequiredItem(spans, startLine).start,
      end: getRequiredItem(spans, endLine).end,
      named,
    });
  }

  return entries;
}

/**
 * Find skill catalogs injected into the rewrite region after `<cwd>`.
 *
 * Extensions that rewrite the system prompt per turn may deliver their own
 * skill catalog after Pi's `<cwd>` section. Detection is content-driven and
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

/**
 * Parse the `<project_instructions>` file entries inside the Project Context
 * section. A "## <path>" line in a file is file content, not a file boundary.
 */
function parseContextFileSpans(
  contextBlock: string,
  structuredContextPaths: ReadonlySet<string> | undefined,
): ContextFileSpan[] {
  const isContextPath = (filePath: string): boolean =>
    structuredContextPaths?.has(filePath) ?? isPiContextFilePath(filePath);
  const projectInstructionsPattern =
    /<project_instructions\s+path=(["'])([^"']+)\1>[\s\S]*?<\/project_instructions>/g;
  return [...contextBlock.matchAll(projectInstructionsPattern)]
    .filter((match) => isContextPath(getRequiredItem(match, 2)))
    .map((match) => ({
      path: getRequiredItem(match, 2),
      start: match.index,
      end: match.index + getRequiredItem(match, 0).length,
    }));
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
  /** Exact file spans in the prompt, when the section is exactly what Pi renders from the options. */
  files?: ContextFileSpan[];
}

/**
 * Where each row's text sits in the prompt. Spans are validated before rows
 * are measured: a span that is empty, inverted or overlaps an earlier one
 * claims no row, and text that no accepted span covers becomes the
 * Unattributed prompt text row.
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
  /**
   * Where Pi's native `<skills>` section is, or would be rendered: the span
   * right before the `<cwd>` section, empty when the prompt has no catalog
   * there. Set only for a layout with a located `<cwd>` section.
   */
  skillsSlot?: Span;
}

const BUILT_IN_LABEL = 'System prompt [built-in SYSTEM.md]';
const CUSTOM_PROMPT_LABEL = 'System prompt [SYSTEM.md]';
const REPLACED_PROMPT_LABEL = 'System prompt [replaced by extension]';
const APPEND_LABEL = 'Extra system prompt [APPEND_SYSTEM.md]';
const METADATA_LABEL = 'Metadata [cwd]';
const UNATTRIBUTED_LABEL = 'Unattributed prompt text';
const EXTENSION_SECTION_PATTERN = /^Extension section \[(.+)\]$/;

/**
 * The tag of a row the parser gives to a tagged section no Pi row owns (a section after
 * `<cwd>`, or one a rewrite inserted); undefined for every other row. The report moves
 * these rows into the Extensions section.
 */
export function extensionSectionTag(label: string): string | undefined {
  return EXTENSION_SECTION_PATTERN.exec(label)?.[1];
}

/**
 * The prompt file whose exact content a row holds, read from the label the
 * parser gives only with that evidence: `System prompt [SYSTEM.md]` when the
 * base section is exactly the custom prompt and a section boundary follows it,
 * `Extra system prompt [APPEND_SYSTEM.md]` when the section is exactly the
 * appended prompt. Undefined for every other row.
 */
export function promptFileOfSection(label: string): 'SYSTEM.md' | 'APPEND_SYSTEM.md' | undefined {
  if (label === CUSTOM_PROMPT_LABEL) {
    return 'SYSTEM.md';
  }
  return label === APPEND_LABEL ? 'APPEND_SYSTEM.md' : undefined;
}

/** Label start of the row that holds each of Pi's tagged sections. */
const PI_SECTION_ROWS: Readonly<Record<string, string>> = {
  preamble: 'System prompt',
  tools: 'System prompt',
  rules: 'System prompt',
  docs: 'System prompt',
  addendum: 'Extra system prompt',
  project_context: 'Context files',
  skills: 'Agent skills',
  cwd: 'Metadata',
};

/** The row of `parsed` that holds Pi's section `name`; undefined for other names. */
export function rowOfPiSection(parsed: ParsedPrompt, name: string): PromptSection | undefined {
  const start = PI_SECTION_ROWS[name];
  return start === undefined
    ? undefined
    : parsed.sections.find((section) => section.label.startsWith(start));
}

/**
 * Label of the System prompt row. It names SYSTEM.md only when the base
 * section was verified to be exactly the custom prompt, and Pi's built-in
 * prompt only when the text ends with Pi's `<tools>`, `<rules>`, `<docs>`
 * sections. With structured options, any other text was put there by an
 * extension that replaced the prompt.
 */
function basePromptLabel(
  baseText: string,
  options: SystemPromptOptions | undefined,
  customPromptVerified: boolean,
): string {
  if (customPromptVerified) {
    return CUSTOM_PROMPT_LABEL;
  }
  if (!options) {
    return BUILT_IN_LABEL;
  }
  if (options.customPrompt) {
    return REPLACED_PROMPT_LABEL;
  }
  return endsWithBuiltInSections(baseText) ? BUILT_IN_LABEL : REPLACED_PROMPT_LABEL;
}

/** Whether the text ends with Pi's built-in `<tools>`, `<rules>` and `<docs>` sections. */
function endsWithBuiltInSections(text: string): boolean {
  const tools = text.indexOf('\n\n<tools>\n');
  const rules = tools === -1 ? -1 : text.indexOf('\n\n<rules>\n', tools);
  const docs = rules === -1 ? -1 : text.indexOf('\n\n<docs>\n', rules);
  return docs !== -1 && text.endsWith('\n</docs>');
}

const AVAILABLE_SKILLS_CLOSE = '</available_skills>';

/**
 * Layout of a prompt that is not Pi's tagged shape, such as one an extension
 * forced or rewrote: the whole text is the System prompt row. When the prompt
 * starts with the custom prompt and a line break or the end of the prompt
 * follows, that prefix is the SYSTEM.md row and the rest is Unattributed
 * prompt text: a shared prefix of a replacement is no evidence for the end
 * of SYSTEM.md.
 */
function opaqueLayout(prompt: string, options: SystemPromptOptions | undefined): PromptLayout {
  const customPrompt = options?.customPrompt;
  const customEnd =
    customPrompt &&
    prompt.startsWith(customPrompt) &&
    /^(?:\r?\n|$)/.test(prompt.slice(customPrompt.length, customPrompt.length + 2))
      ? customPrompt.length
      : undefined;
  const end = customEnd ?? prompt.length;
  return {
    baseLabel: basePromptLabel(prompt.slice(0, end), options, customEnd !== undefined),
    base: { start: 0, end },
    extensionSections: [],
    rewrites: [],
  };
}

/** Opening line of a tagged section, with the "\n\n" separator before it. */
const TAGGED_SECTION_START_PATTERN = /\n\n<([a-z][a-z0-9_-]*)>\n/y;

/** Sections of Pi's built-in base prompt, in the order Pi renders them. */
const BUILT_IN_SECTIONS = ['tools', 'rules', 'docs'];

/** Pi's names for the sections it renders itself after the base prompt. */
const PI_SECTION_NAMES = new Set(['addendum', 'project_context', 'skills', 'cwd']);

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

/** A section Pi renders from the structured options, with the "\n\n" before it. */
interface ExpectedSection {
  name: string;
  text: string;
}

/**
 * The sections Pi renders from these options after the base prompt, each
 * with the "\n\n" before it, in Pi's order. Mirrors `buildSystemPromptSections`.
 */
function expectedPiSections(options: SystemPromptOptions): ExpectedSection[] {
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

/** A tagged section of a reading, and whether its text is exactly a section Pi renders from the options. */
interface ReadBlock extends TaggedBlock {
  exact: boolean;
}

/**
 * What every best reading of the prompt as Pi's tagged shape agrees on.
 * Text the best readings disagree about is in none of these spans.
 */
interface TaggedReading {
  /** Where the preamble ends, when every best reading agrees. */
  preambleEnd?: number;
  /** The earliest preamble end of any best reading. */
  firstPreambleEnd: number;
  /** Sections every best reading has, in prompt order. */
  blocks: ReadBlock[];
  /** Where untagged text after the last section starts, when every best reading agrees. */
  suffixStart?: number;
  /** Exact Pi sections in a best reading. */
  anchors: number;
  /**
   * The earliest start of a section that is Pi's `<cwd>` in some best reading
   * (with options, an exact one). Sections from there on may be after `<cwd>`.
   */
  firstCwdStart?: number;
}

/** Score of a reading: exact Pi sections, in Pi's order, then characters inside sections. */
type Score = readonly [anchors: number, covered: number];

function addScore(a: Score, b: Score): Score {
  return [a[0] + b[0], a[1] + b[1]];
}

function compareScore(a: Score, b: Score): number {
  return a[0] - b[0] || a[1] - b[1];
}

/** A section that opens at `start` and could close at `end`. */
interface BlockCandidate extends ReadBlock {
  /** Index of the expected section whose exact text this is, or -1. */
  expected: number;
}

function sameScore(a: Score, b: Score): boolean {
  return compareScore(a, b) === 0;
}

function addWays(ways: Map<string, bigint>, key: string, count: bigint): void {
  ways.set(key, (ways.get(key) ?? 0n) + count);
}

/**
 * Read the prompt as Pi's tagged shape: a preamble, then consecutive
 * sections `\n\n<name>\n…\n</name>`, then optional untagged text. A close
 * tag quoted inside a section makes several readings possible; every
 * reading is scored by the exact Pi sections it contains (in Pi's order,
 * each at most once), then by the characters its sections cover, and only
 * what all best readings share is returned. A quote of another section's
 * close tag therefore cannot end that section early, and a genuinely
 * ambiguous span claims no section. Undefined when no reading has a section.
 */
function readTaggedSections(
  prompt: string,
  expected: readonly ExpectedSection[],
  fixedPreambleEnd: number | undefined,
): TaggedReading | undefined {
  const length = prompt.length;
  const starts: { pos: number; name: string; bodyStart: number }[] = [];
  for (let at = prompt.indexOf('\n\n<'); at !== -1; at = prompt.indexOf('\n\n<', at + 1)) {
    TAGGED_SECTION_START_PATTERN.lastIndex = at;
    const open = TAGGED_SECTION_START_PATTERN.exec(prompt);
    if (open) {
      starts.push({
        pos: at,
        name: getRequiredItem(open, 1),
        bodyStart: at + open[0].length,
      });
    }
  }
  const endNode = starts.length;
  const nodeOfPos = new Map(starts.map((start, index) => [start.pos, index]));
  nodeOfPos.set(length, endNode);
  const states = expected.length + 1;

  const candidates = starts.map(({ pos, name, bodyStart }) => {
    const close = `\n</${name}>`;
    const list: BlockCandidate[] = [];
    for (let at = prompt.indexOf(close, bodyStart); at !== -1; at = prompt.indexOf(close, at + 1)) {
      const end = at + close.length;
      if (end !== length && prompt.charAt(end) !== '\n') {
        continue;
      }
      const match = expected.findIndex(
        (section) =>
          section.name === name &&
          section.text.length === end - pos &&
          prompt.startsWith(section.text, pos),
      );
      list.push({
        name,
        start: pos,
        end,
        exact: match !== -1,
        expected: match,
      });
    }
    return list;
  });

  /** The transition a candidate makes from an anchor state: [gain, next state]. */
  const step = (candidate: BlockCandidate, state: number): [number, number] =>
    candidate.expected >= state ? [1, candidate.expected + 1] : [0, state];

  const bestFrom: Score[] = Array.from({ length: (endNode + 1) * states }, () => [0, 0] as const);
  const waysFrom: bigint[] = Array.from({ length: (endNode + 1) * states }, () => 1n);
  const target = (candidate: BlockCandidate, state: number): number | undefined => {
    const node = nodeOfPos.get(candidate.end);
    return node === undefined ? undefined : node * states + step(candidate, state)[1];
  };
  const edgeScore = (candidate: BlockCandidate, state: number): Score => {
    const next = target(candidate, state);
    const own: Score = [step(candidate, state)[0], candidate.end - candidate.start];
    return next === undefined ? own : addScore(own, getRequiredItem(bestFrom, next));
  };

  for (let node = endNode - 1; node >= 0; node--) {
    for (let state = 0; state < states; state++) {
      // Stopping here leaves the rest as untagged text: score 0, one way.
      let best: Score = [0, 0];
      let ways = 1n;
      for (const candidate of getRequiredItem(candidates, node)) {
        const score = edgeScore(candidate, state);
        const next = target(candidate, state);
        const count = next === undefined ? 1n : getRequiredItem(waysFrom, next);
        const order = compareScore(score, best);
        if (order > 0) {
          best = score;
          ways = count;
        } else if (order === 0) {
          ways += count;
        }
      }
      bestFrom[node * states + state] = best;
      waysFrom[node * states + state] = ways;
    }
  }

  const roots =
    fixedPreambleEnd === undefined
      ? starts.map((_, index) => index)
      : [nodeOfPos.get(fixedPreambleEnd)].filter(
          (node): node is number => node !== undefined && node !== endNode,
        );
  let bestScore: Score = [0, 0];
  let totalWays = 0n;
  for (const root of roots) {
    const score = getRequiredItem(bestFrom, root * states);
    const order = compareScore(score, bestScore);
    if (order > 0) {
      bestScore = score;
      totalWays = getRequiredItem(waysFrom, root * states);
    } else if (order === 0) {
      totalWays += getRequiredItem(waysFrom, root * states);
    }
  }
  if (bestScore[1] === 0) {
    return undefined;
  }

  // Forward pass over best readings: how many of them use each preamble end,
  // section and suffix start.
  const waysTo: bigint[] = Array.from({ length: (endNode + 1) * states }, () => 0n);
  const keyWays = new Map<string, bigint>();
  const preambleEnds: number[] = [];
  for (const root of roots) {
    const node = root * states;
    if (sameScore(getRequiredItem(bestFrom, node), bestScore)) {
      waysTo[node] = 1n;
      preambleEnds.push(getRequiredItem(starts, root).pos);
      addWays(
        keyWays,
        `preamble:${String(getRequiredItem(starts, root).pos)}`,
        getRequiredItem(waysFrom, node),
      );
    }
  }
  const blocksByKey = new Map<string, BlockCandidate>();
  let firstCwdStart: number | undefined;
  for (let index = 0; index <= endNode; index++) {
    for (let state = 0; state < states; state++) {
      const node = index * states + state;
      const reach = getRequiredItem(waysTo, node);
      if (reach === 0n) {
        continue;
      }
      const here = getRequiredItem(bestFrom, node);
      const pos = index === endNode ? length : getRequiredItem(starts, index).pos;
      if (here[1] === 0) {
        addWays(keyWays, `suffix:${String(pos)}`, reach);
      }
      if (index === endNode) {
        continue;
      }
      for (const candidate of getRequiredItem(candidates, index)) {
        if (!sameScore(edgeScore(candidate, state), here)) {
          continue;
        }
        const next = target(candidate, state);
        const key = `block:${String(candidate.start)}:${String(candidate.end)}`;
        blocksByKey.set(key, candidate);
        if (
          candidate.name === 'cwd' &&
          (expected.length === 0 || candidate.exact) &&
          (firstCwdStart === undefined || candidate.start < firstCwdStart)
        ) {
          firstCwdStart = candidate.start;
        }
        if (next === undefined) {
          addWays(keyWays, key, reach);
          addWays(keyWays, `suffix:${String(candidate.end)}`, reach);
        } else {
          waysTo[next] = getRequiredItem(waysTo, next) + reach;
          addWays(keyWays, key, reach * getRequiredItem(waysFrom, next));
        }
      }
    }
  }

  const certain = (key: string): boolean => keyWays.get(key) === totalWays;
  const blocks: ReadBlock[] = [...blocksByKey]
    .filter(([key]) => certain(key))
    .map(([, { name, start, end, exact }]) => ({ name, start, end, exact }))
    .toSorted((a, b) => a.start - b.start);
  const preambleEnd = preambleEnds.find((pos) => certain(`preamble:${String(pos)}`));
  const suffixKey = [...keyWays.keys()].find((key) => key.startsWith('suffix:') && certain(key));
  return {
    preambleEnd,
    firstPreambleEnd: Math.min(...preambleEnds),
    blocks,
    suffixStart: suffixKey === undefined ? undefined : Number(suffixKey.slice('suffix:'.length)),
    anchors: bestScore[0],
    firstCwdStart,
  };
}

/**
 * Where Pi's base text for the options ends when the prompt starts with it
 * and a tagged section follows: the custom prompt, or the built-in preamble
 * with `<tools>`, `<rules>` and `<docs>`, exactly as Pi renders them.
 */
function renderedPiBaseEnd(prompt: string, options: SystemPromptOptions): number | undefined {
  const sections = renderPiSections(options);
  const baseText = ['preamble', ...BUILT_IN_SECTIONS]
    .map((name) => sections[name])
    .filter((text): text is string => text !== undefined)
    .join('\n\n');
  return baseText.length > 0 &&
    prompt.startsWith(baseText) &&
    sectionStartsAt(prompt, baseText.length)
    ? baseText.length
    : undefined;
}

/** Whether a tagged section opens at `pos`. */
function sectionStartsAt(prompt: string, pos: number): boolean {
  TAGGED_SECTION_START_PATTERN.lastIndex = pos;
  return TAGGED_SECTION_START_PATTERN.test(prompt);
}

/**
 * Layout of Pi's tagged prompt. The sections are the outer boundaries of the
 * best reading (see `readTaggedSections`); with structured options, the
 * sections Pi renders from them are the evidence that ranks readings, so text
 * that only matches an expected section inside another section is never
 * taken as structure. Rows:
 *   - base: the custom prompt when the prompt starts with it and a section
 *     boundary follows; otherwise the preamble plus Pi's leading built-in
 *     `<tools>`, `<rules>`, `<docs>` sections;
 *   - before `<cwd>`: `<addendum>`, `<project_context>` and `<skills>` get their Pi
 *     rows (with options, the addendum only when it is exactly APPEND_SYSTEM.md);
 *   - from `<cwd>` on: every section is an extension section, named by its
 *     tag, including Pi's own names: an extension wrote it, not a file;
 *   - untagged text after the last section is a runtime rewrite.
 * With options and no exact Pi section in the prompt, the sections are read
 * from the structure alone, and only the files the text verifiably holds get
 * an edit path. Undefined when the prompt is not the tagged shape: no section,
 * or neither an exact Pi section nor a `<cwd>` section.
 */
function findTaggedLayout(
  prompt: string,
  options: SystemPromptOptions | undefined,
): PromptLayout | undefined {
  const expected = options ? expectedPiSections(options) : [];
  const customPrompt = options?.customPrompt;
  const customEnd =
    customPrompt &&
    prompt.startsWith(customPrompt) &&
    customPrompt.length < prompt.length &&
    sectionStartsAt(prompt, customPrompt.length)
      ? customPrompt.length
      : undefined;
  // With options, the exact Pi sections rank the readings. When a run changed
  // every one of them (a rewritten AGENTS.md, a removed or overridden <cwd>),
  // a prompt that starts with Pi's own base text for the options is still Pi's
  // structured prompt: its later sections are read from the structure alone.
  // No section is exact then, so no row claims a file it cannot verify. Any
  // other prompt, such as forced text that quotes tagged blocks, is opaque.
  let reading: TaggedReading | undefined;
  let byAnchors = false;
  let piBaseEnd: number | undefined;
  if (options) {
    const anchored = readTaggedSections(prompt, expected, customEnd);
    if (anchored && anchored.anchors > 0) {
      reading = anchored;
      byAnchors = true;
    } else {
      piBaseEnd = renderedPiBaseEnd(prompt, options);
      if (piBaseEnd === undefined) {
        return undefined;
      }
      reading = readTaggedSections(prompt, [], piBaseEnd);
    }
  } else {
    reading = readTaggedSections(prompt, [], undefined);
  }
  if (!reading) {
    return undefined;
  }
  const metadata = reading.blocks.find(
    (block) => block.name === 'cwd' && (byAnchors ? block.exact : true),
  );
  if (!options && !metadata) {
    return undefined;
  }

  const base: Span = {
    start: 0,
    end: piBaseEnd ?? reading.preambleEnd ?? reading.firstPreambleEnd,
  };
  const blocks = [...reading.blocks];
  if (customEnd === undefined && piBaseEnd === undefined) {
    let builtIn = 0;
    while (blocks[0]?.start === base.end) {
      const next = BUILT_IN_SECTIONS.indexOf(blocks[0].name);
      if (next < builtIn) {
        break;
      }
      builtIn = next + 1;
      base.end = blocks[0].end;
      blocks.shift();
    }
  }
  const layout: PromptLayout = {
    baseLabel: basePromptLabel(prompt.slice(0, base.end), options, customEnd !== undefined),
    base,
    extensionSections: [],
    rewrites: [],
  };

  // A section that may come after Pi's <cwd> in any best reading is an
  // extension section, even when the readings disagree about which <cwd> it is.
  const cwdStart = Math.min(
    metadata?.start ?? Number.POSITIVE_INFINITY,
    reading.firstCwdStart ?? Number.POSITIVE_INFINITY,
  );
  for (const block of blocks) {
    const span = { start: block.start, end: block.end };
    if (block === metadata) {
      layout.metadata = { ...span, label: METADATA_LABEL };
    } else if (block.start >= cwdStart) {
      layout.extensionSections.push(block);
    } else if (block.name === 'addendum' && !layout.extraSystem && (!options || block.exact)) {
      layout.extraSystem = { ...span, label: APPEND_LABEL };
    } else if (block.name === 'project_context' && !layout.context) {
      layout.context = {
        ...span,
        files: block.exact
          ? renderedContextFileSpans(block.start, options?.contextFiles ?? [])
          : undefined,
      };
    } else if (block.name === 'skills' && !layout.skills) {
      layout.skills = span;
    } else {
      layout.extensionSections.push(block);
    }
  }

  if (reading.suffixStart !== undefined && reading.suffixStart < prompt.length) {
    layout.rewrites.push({ start: reading.suffixStart, end: prompt.length });
  }
  if (layout.metadata) {
    const metadataStart = layout.metadata.start;
    if (!layout.skills) {
      layout.skillsSlot = { start: metadataStart, end: metadataStart };
    } else if (layout.skills.end === metadataStart) {
      layout.skillsSlot = { ...layout.skills };
    }
  }
  return layout;
}

/**
 * Untagged text after the metadata section can wrap an injected skill catalog
 * in a tag block. A section after `<cwd>` that is such a block and is not
 * named like one of Pi's sections joins the rewrites, so the catalog is
 * carved into the Agent skills row; every other one keeps its own row.
 */
function carveInjectedCatalogSections(
  layout: PromptLayout,
  prompt: string,
  knownSkills: readonly SystemPromptSkill[],
): void {
  const metadataEnd = layout.metadata?.end;
  layout.extensionSections = layout.extensionSections.filter((block) => {
    const carve =
      metadataEnd !== undefined &&
      block.start >= metadataEnd &&
      !PI_SECTION_NAMES.has(block.name) &&
      findInjectedSkillCatalogs(prompt.slice(block.start, block.end), knownSkills).length > 0;
    if (carve) {
      layout.rewrites.push({ start: block.start, end: block.end });
    }
    return !carve;
  });
  layout.rewrites.sort((a, b) => a.start - b.start);
}

/**
 * Validate the layout's spans and return the text no span covers. A span
 * that is inverted, overlaps an earlier span, or is empty (other than the
 * base) claims no row: its text stays with the span that covers it or
 * becomes Unattributed prompt text, so rows partition the prompt.
 */
function partitionLayout(layout: PromptLayout, promptLength: number): Span[] {
  const rejected = new Set<Span>();
  const spans: Span[] = [
    layout.base,
    layout.extraSystem,
    layout.context,
    layout.skills,
    layout.metadata,
    ...layout.extensionSections,
    ...layout.rewrites,
  ].filter((span): span is Span => span !== undefined);

  const uncovered: Span[] = [];
  let covered = 0;
  for (const span of spans.toSorted((a, b) => a.start - b.start)) {
    if (
      span.start < covered ||
      span.end < span.start ||
      span.end > promptLength ||
      (span !== layout.base && span.end === span.start)
    ) {
      rejected.add(span);
      continue;
    }
    if (span.start > covered) {
      uncovered.push({ start: covered, end: span.start });
    }
    covered = span.end;
  }
  if (covered < promptLength) {
    uncovered.push({ start: covered, end: promptLength });
  }
  const keep = <T extends Span>(span: T | undefined): T | undefined =>
    span && !rejected.has(span) ? span : undefined;
  layout.extraSystem = keep(layout.extraSystem);
  layout.context = keep(layout.context);
  layout.skills = keep(layout.skills);
  layout.metadata = keep(layout.metadata);
  layout.extensionSections = layout.extensionSections.filter((block) => !rejected.has(block));
  layout.rewrites = layout.rewrites.filter((rewrite) => !rejected.has(rewrite));
  // The slot is the native catalog's place right before <cwd>: drop it when either row went.
  const slot = layout.skillsSlot;
  if (
    slot &&
    (!layout.metadata ||
      slot.end !== layout.metadata.start ||
      (layout.skills
        ? layout.skills.start !== slot.start || layout.skills.end !== slot.end
        : slot.start !== slot.end))
  ) {
    layout.skillsSlot = undefined;
  }
  return uncovered;
}

/**
 * Keep every row's token count at zero or above while rows still sum to the
 * prompt's count. A row is the BPE count of the prompt up to its end minus the
 * count up to its start, and a split inside a merge can make that -1; the
 * deficit is taken from the rows before it in `sections` (then after it),
 * which measured the merged token.
 */
function liftNegativeRows(sections: readonly PromptSection[]): void {
  for (const [index, section] of sections.entries()) {
    let deficit = -section.tokens;
    if (deficit <= 0) {
      continue;
    }
    section.tokens = 0;
    const donors = [...sections.slice(0, index).toReversed(), ...sections.slice(index + 1)];
    for (const donor of donors) {
      const taken = Math.min(deficit, Math.max(0, donor.tokens));
      donor.tokens -= taken;
      deficit -= taken;
      if (deficit === 0) {
        break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

/**
 * Parse a system prompt string into sections with token estimates.
 *
 * The prompt is read as Pi's tagged shape (see `findTaggedLayout`): with
 * structured options, the sections Pi renders from them (`<addendum>`,
 * `<project_context>`, `<skills>`, `<cwd>`) rank the possible readings. A
 * prompt that is not that shape, such as one an extension forced, is the
 * System prompt row (see `opaqueLayout`). Rows partition the prompt: text no
 * row claims is Unattributed prompt text.
 * Rows after the System prompt row follow their position in the prompt.
 */
export function parseSystemPrompt(prompt: string, options?: SystemPromptOptions): ParsedPrompt {
  const skills: SkillEntry[] = [];
  /** Rows whose children get a reconciliation child once the row counts are final. */
  const pendingChildren: { section: PromptSection; children: ChildRow[]; label: string }[] = [];
  /** Rows after the System prompt row, with where each starts in the prompt. */
  const rows: { start: number; section: PromptSection }[] = [];

  const taggedLayout = findTaggedLayout(prompt, options);
  const layout = taggedLayout ?? opaqueLayout(prompt, options);
  if (taggedLayout) {
    carveInjectedCatalogSections(taggedLayout, prompt, options?.skills ?? []);
  }
  const unattributed = partitionLayout(layout, prompt.length);

  // 1. Base system prompt
  const systemSection = measureSpan(layout.baseLabel, prompt, layout.base.start, layout.base.end);

  if (layout.extraSystem) {
    rows.push({
      start: layout.extraSystem.start,
      section: measureSpan(
        layout.extraSystem.label,
        prompt,
        layout.extraSystem.start,
        layout.extraSystem.end,
      ),
    });
  }

  // 2. Project Context / AGENTS.md and CLAUDE.md files
  if (layout.context) {
    const { start: contextStart, end: contextEnd } = layout.context;
    const contextBlock = prompt.slice(contextStart, contextEnd);
    const structuredFiles = options?.contextFiles;
    const structuredContextPaths = structuredFiles
      ? new Set(structuredFiles.map((file) => file.path))
      : undefined;
    const contextFiles =
      layout.context.files ??
      parseContextFileSpans(contextBlock, structuredContextPaths).map((file) => ({
        ...file,
        start: contextStart + file.start,
        end: contextStart + file.end,
      }));
    // A file's edit path needs evidence: the exact rendered file, or (without
    // structured options) the path in its `<project_instructions>` tag alone.
    const verified = (file: ContextFileSpan): boolean =>
      layout.context?.files !== undefined ||
      !structuredFiles ||
      structuredFiles.some(
        (structured) =>
          structured.path === file.path &&
          renderProjectInstructions(structured) === prompt.slice(file.start, file.end),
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
        ...(verified(file) ? { editPath: file.path } : {}),
      };
    });

    rows.push({ start: contextStart, section: contextSection });
    pendingChildren.push({
      section: contextSection,
      children,
      label: 'Context wrapper / overhead',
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
    const availableSkillsEndOffset = skillsBlock.indexOf(
      AVAILABLE_SKILLS_CLOSE,
      availableSkillsOffset,
    );
    const availableSkillsEnd =
      availableSkillsOffset === -1 || availableSkillsEndOffset === -1
        ? -1
        : skillsSectionStart + availableSkillsEndOffset;
    const parsedSkillEntries: ParsedSkillEntry[] = [];
    if (availableSkillsStart !== -1 && availableSkillsEnd !== -1) {
      const xmlBlock = prompt.slice(
        availableSkillsStart,
        availableSkillsEnd + AVAILABLE_SKILLS_CLOSE.length,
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

    skillsSection = measureSpan('Agent skills', prompt, skillsSectionStart, skillsSectionEnd);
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
        ...verifiedSkillFile(entry.name, entry.location, options?.skills),
      };
    });

    rows.push({ start: skillsSectionStart, section: skillsSection });
  }

  // 4. Metadata (`<cwd>`)
  if (layout.metadata) {
    rows.push({
      start: layout.metadata.start,
      section: measureSpan(
        layout.metadata.label,
        prompt,
        layout.metadata.start,
        layout.metadata.end,
      ),
    });
  }

  // 5. Untagged text after the metadata section. Skill catalogs injected
  // here are carved out into a measured Agent skills section; everything
  // else is absorbed into the System prompt row: it is part of the effective
  // system-prompt text the model sees, and totals keep reconciling.
  let injectedSkillCatalogsFound = false;
  for (const rewrite of layout.rewrites) {
    const region = prompt.slice(rewrite.start, rewrite.end);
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

    const [firstCatalog] = injectedCatalogs;
    if (firstCatalog) {
      injectedSkillCatalogsFound = true;
      if (!skillsSection) {
        skillsSection = {
          label: 'Agent skills',
          chars: 0,
          tokens: 0,
          content: '',
        };
        rows.push({
          start: rewrite.start + firstCatalog.start,
          section: skillsSection,
        });
      }
      for (const catalog of injectedCatalogs) {
        absorbSpan(
          skillsSection,
          prompt,
          rewrite.start + catalog.start,
          rewrite.start + catalog.end,
        );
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
              ...(entry.named ? { editPath: entry.skill.filePath } : {}),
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
    pendingChildren.push({
      section: skillsSection,
      children: skillsChildren,
      label: 'Skills preamble / catalog wrapper overhead',
    });
  }

  // 6. Tagged sections no Pi row owns, one row each.
  for (const block of layout.extensionSections) {
    rows.push({
      start: block.start,
      section: measureSpan(`Extension section [${block.name}]`, prompt, block.start, block.end),
    });
  }

  const sections = [
    systemSection,
    ...rows.toSorted((a, b) => a.start - b.start).map((row) => row.section),
  ];

  // 7. The text no row claims.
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

  liftNegativeRows(sections);
  // Children reconcile to their row's final count, after negative rows were lifted.
  for (const { section, children, label } of pendingChildren) {
    section.children = appendReconciliationChild(children, section, label);
  }

  const slot = layout.skillsSlot;
  return {
    sections,
    totalChars: prompt.length,
    totalTokens: estimateTokens(prompt),
    skills,
    skillsCatalogPresent: layout.skills !== undefined || injectedSkillCatalogsFound,
    ...(slot
      ? {
          skillsSlot: {
            prompt,
            start: slot.start,
            end: slot.end,
            tokens:
              slot.end > slot.start ? measureSpan('', prompt, slot.start, slot.end).tokens : 0,
          },
        }
      : {}),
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
