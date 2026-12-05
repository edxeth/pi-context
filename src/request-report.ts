/**
 * The Extensions Budget Section of one request: every change to Pi's prompt that the
 * request carries, measured against Pi's own rendering.
 *
 * Pi's own prompt is what Pi renders from its base prompt options, which no
 * `before_agent_start` handler edits, for the request's tool loadout. The request's prompt
 * is the transcript pi-token-burden's `context_with_system` handler saw, replayed by pi-ai,
 * or the forced prompt Pi projects onto the request after that handler. A model that keeps
 * system messages in place gets the transcript's first system message (the head) as it was
 * built and each later change as a patch: there the request's prompt is that head, Pi's own
 * prompt is Pi's for the head (`piHeadSections`), and the patches are the Prompt updates row. Changes are named
 * by what changed (a section's tag, a forced prompt, text added to the conversation): Pi
 * records no owner for them.
 *
 * Each change is one step on a path from Pi's prompt to the request's prompt, and its
 * tokens are what the step changes in the whole prompt's token count, so the children sum
 * exactly to the difference however BPE merges at section boundaries:
 *   1. remove each Pi section the request lacks or replaces (negative);
 *   2. put the remaining sections in the request's order (only when the order differs);
 *   3. add each request section Pi lacks, and each replacement, in request order.
 * A replaced section's removal and addition show as one "Replaced" row. Then the text the
 * provider payload adds: system text that differs from the transcript (positive or
 * negative), and every text the last request's conversation carries beyond Pi's own
 * conversation (inserted blocks and messages, text around Pi's texts, edited texts).
 */

import {
  contentText,
  getCurrentSystemMessage,
  getCurrentTools,
  getSystemMessageText,
  renderSystemMessageUpdate,
} from '@earendil-works/pi-ai';
import type { SystemMessage } from '@earendil-works/pi-ai';

import { estimateTokens, extensionSectionTag } from './parser.js';
import type {
  ParsedPrompt,
  PromptSection,
  PayloadTools,
  PromptSectionChild,
  RequestReport,
  RequestReportInput,
} from './types.js';

/** Key of a system message's untagged `content` among its sections. */
const CONTENT_PART = '';

/** One named, ordered part of a system prompt: its untagged content or one section. */
interface PromptPart {
  readonly name: string;
  readonly text: string;
}

function partsOf(message: SystemMessage | undefined): PromptPart[] {
  if (!message) {
    return [];
  }
  const content = contentText(message.content);
  const parts: PromptPart[] = content ? [{ name: CONTENT_PART, text: content }] : [];
  for (const [name, text] of Object.entries(message.sections ?? {})) {
    if (text !== null && text.length > 0) {
      parts.push({ name, text });
    }
  }
  return parts;
}

/** A system message's sections without removals. */
function sectionsOf(message: SystemMessage | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(message?.sections ?? {}).flatMap(([name, text]): [string, string][] =>
      text ? [[name, text]] : [],
    ),
  );
}

function partsFromSections(sections: Readonly<Record<string, string>>): PromptPart[] {
  return Object.entries(sections).flatMap(([name, text]) => (text ? [{ name, text }] : []));
}

/** The prompt text of `parts`, rendered by pi-ai exactly as the request renders it. */
function render(parts: readonly PromptPart[]): string {
  const sections = parts.filter((part) => part.name !== CONTENT_PART);
  return getSystemMessageText({
    role: 'system',
    content: parts.find((part) => part.name === CONTENT_PART)?.text ?? '',
    sections: Object.fromEntries(sections.map((part) => [part.name, part.text])),
    timestamp: 0,
  });
}

function partName(name: string): string {
  if (name === CONTENT_PART) {
    return 'untagged prompt text';
  }
  return name === 'preamble' ? 'preamble' : `<${name}>`;
}

/** A child whose tokens and characters are what one step changes in the whole text. */
function step(label: string, before: string, after: string, content: string): PromptSectionChild {
  return {
    label,
    chars: after.length - before.length,
    tokens: estimateTokens(after) - estimateTokens(before),
    content,
  };
}

const REMOVED_SUFFIX = ": Pi's text removed";
const ADDED_SUFFIX = ': new text';

/** Steps that turn Pi's prompt parts into the request's, one step each. */
function sectionSteps(
  pi: readonly PromptPart[],
  request: readonly PromptPart[],
): PromptSectionChild[] {
  const requestText = new Map(request.map((part) => [part.name, part.text]));
  const piText = new Map(pi.map((part) => [part.name, part.text]));
  const children: PromptSectionChild[] = [];

  let kept = [...pi];
  for (const part of pi) {
    const replacement = requestText.get(part.name);
    if (replacement === part.text) {
      continue;
    }
    const next = kept.filter((candidate) => candidate.name !== part.name);
    const label =
      replacement === undefined
        ? `Removed ${partName(part.name)}`
        : `Replaced ${partName(part.name)}${REMOVED_SUFFIX}`;
    children.push(step(label, render(kept), render(next), part.text));
    kept = next;
  }

  const included = new Set(kept.map((part) => part.name));
  const inRequestOrder = (): PromptPart[] => request.filter((part) => included.has(part.name));
  let current = render(kept);
  const reordered = render(inRequestOrder());
  if (reordered !== current) {
    children.push(step('Reordered sections', current, reordered, reordered));
    current = reordered;
  }

  for (const part of request) {
    if (included.has(part.name)) {
      continue;
    }
    included.add(part.name);
    const next = render(inRequestOrder());
    const label = piText.has(part.name)
      ? `Replaced ${partName(part.name)}${ADDED_SUFFIX}`
      : `Added ${partName(part.name)}`;
    children.push(step(label, current, next, part.text));
    current = next;
  }
  return children;
}

/** A replaced section's two steps as one row: Pi's text out, the new text in. */
function mergeReplacements(steps: readonly PromptSectionChild[]): PromptSectionChild[] {
  const added = new Map(
    steps
      .filter((entry) => entry.label.endsWith(ADDED_SUFFIX))
      .map((entry) => [entry.label.slice(0, -ADDED_SUFFIX.length), entry]),
  );
  return steps.flatMap((entry): PromptSectionChild[] => {
    if (entry.label.endsWith(ADDED_SUFFIX)) {
      return [];
    }
    if (!entry.label.endsWith(REMOVED_SUFFIX)) {
      return [entry];
    }
    const label = entry.label.slice(0, -REMOVED_SUFFIX.length);
    const addition = added.get(label);
    if (!addition) {
      return [entry];
    }
    return [
      {
        label: `${label} (−${String(-entry.tokens)} +${String(addition.tokens)})`,
        chars: entry.chars + addition.chars,
        tokens: entry.tokens + addition.tokens,
        content: `Pi's text:\n\n${entry.content ?? ''}\n\nNew text:\n\n${addition.content ?? ''}`,
      },
    ];
  });
}

/** Children for a forced prompt: Pi's prompt is not sent, the forced text is. */
function forcedChanges(piPrompt: string, forced: string): PromptSectionChild[] {
  return [
    step("Pi's prompt not sent (forced prompt)", piPrompt, '', piPrompt),
    step('Forced system prompt', '', forced, forced),
  ];
}

/** Whether the request keeps its system messages in place: a head and later patches. */
function keepsHead(input: RequestReportInput): boolean {
  return input.forcedPrompt === undefined && input.inPlaceSystemMessages;
}

/**
 * Index of a transcript's first system message: the head an in-place request keeps, -1
 * when there is none. Pi appends its first prompt to the messages of the first run, so
 * messages saved before that run (a `/skill:` message, an extension's message) come before
 * it; the head is then not the leading message.
 */
export function headIndex(messages: readonly { readonly role: string }[]): number {
  return messages.findIndex((message) => message.role === 'system');
}

/** The first system message of a transcript: the head an in-place request keeps. */
function headOf(messages: RequestReportInput['requestMessages']): SystemMessage | undefined {
  const head = messages[headIndex(messages)];
  return head && isSystemMessage(head) ? head : undefined;
}

/** The system messages after the head, with their indices: the patches an in-place request sends. */
function patchesOf(
  messages: RequestReportInput['requestMessages'],
): { readonly patch: SystemMessage; readonly index: number }[] {
  const head = headIndex(messages);
  return messages.flatMap((message, index) =>
    index > head && isSystemMessage(message) ? [{ patch: message, index }] : [],
  );
}

/** The names of the sections a patch replaces, adds or removes. */
function patchedNames(patches: readonly SystemMessage[]): Set<string> {
  return new Set(patches.flatMap((patch) => Object.keys(patch.sections ?? {})));
}

/** Names Pi 1.8.0 renders sections for (`buildSystemPromptSections`), besides option sections. */
const PI_SECTION_NAMES = new Set([
  'preamble',
  'tools',
  'rules',
  'docs',
  'addendum',
  'project_context',
  'skills',
  'cwd',
]);

/**
 * Pi's own sections for the head an in-place request keeps. Pi patches only the sections
 * its rendering changed, so a section no patch names is still Pi's current rendering
 * (`piSections`); a section of Pi's that a patch names was rendered when the head was
 * built, and the head Pi saved holds that rendering (`savedHead`, the session's first
 * system message). Without patches the head is Pi's current prompt.
 */
export function piHeadSections(
  piSections: Readonly<Record<string, string>>,
  savedHead: SystemMessage | undefined,
  patches: readonly SystemMessage[],
): Record<string, string> {
  const patched = patchedNames(patches);
  const isPis = (name: string): boolean => name in piSections || PI_SECTION_NAMES.has(name);
  const reverted = [...patched].filter((name) => isPis(name));
  // Without the saved head there is no older rendering to revert to: Pi's current one is
  // closer to the head than none.
  if (reverted.length === 0 || !savedHead) {
    return { ...piSections };
  }
  const head = savedHead.sections ?? {};
  const sections = new Map<string, string>();
  // The head's order, then Pi's sections the head lacks, in Pi's order.
  for (const name of [...Object.keys(head), ...Object.keys(piSections)]) {
    if (sections.has(name)) {
      continue;
    }
    const text = patched.has(name) && isPis(name) ? head[name] : piSections[name];
    if (text) {
      sections.set(name, text);
    }
  }
  return Object.fromEntries(sections);
}

/**
 * Pi's sections whose first-prompt text cannot be told apart from what other extensions
 * changed in it: sections a patch names whose latest text, as patched, is not Pi's own
 * rendering (`piSections`, which holds pi-token-burden's own Manual/Enabled map). An
 * extension that edits such a section on every run edited it in the first prompt too, and
 * Pi's rendering for that prompt is not recorded.
 */
export function unseparableSections(
  piSections: Readonly<Record<string, string>>,
  patches: readonly SystemMessage[],
): string[] {
  const latest = new Map<string, string | null>();
  for (const patch of patches) {
    for (const [name, text] of Object.entries(patch.sections ?? {})) {
      latest.set(name, text);
    }
  }
  return [...latest].flatMap(([name, text]) =>
    (name in piSections || PI_SECTION_NAMES.has(name)) && (text ?? undefined) !== piSections[name]
      ? [name]
      : [],
  );
}

/** The Extensions note's line for sections whose extension changes cannot be separated. */
function unseparableNote(names: readonly string[]): string {
  const tags = names.map((name) => partName(name)).join(', ');
  return `Other extensions change ${tags} on every run, and Pi re-sent it: their changes to it in the first prompt cannot be separated from Pi's text, so Pi's rows show it as sent.`;
}

/** The system texts the request sends: one replayed prompt, or the head plus each update. */
function systemPieces(
  input: RequestReportInput,
  requestPrompt: string,
  headAsUpdate: boolean,
): string[] {
  if (!keepsHead(input)) {
    return requestPrompt ? [requestPrompt] : [];
  }
  const head = headIndex(input.requestMessages);
  return input.requestMessages.flatMap((message, index): string[] => {
    if (!isSystemMessage(message)) {
      return [];
    }
    const text =
      index === head && !headAsUpdate
        ? getSystemMessageText(message)
        : renderSystemMessageUpdate(message);
    return text ? [text] : [];
  });
}

/**
 * Whether an in-place request sends its head as an update, with a header per section:
 * pi-ai does so for a head that is not the transcript's leading message. A handler after
 * pi-token-burden's can still move the head first (pi-better-skills does, after its skill
 * messages), and edit its sections; a payload shows which: an update starts with the
 * header of the head's first section.
 */
function sendsHeadAsUpdate(input: RequestReportInput): boolean {
  const head = headOf(input.requestMessages);
  if (!keepsHead(input) || !head || headIndex(input.requestMessages) === 0) {
    return false;
  }
  if (!input.payload) {
    return true;
  }
  const opening = renderSystemMessageUpdate({
    ...head,
    sections: Object.fromEntries(Object.entries(head.sections ?? {}).slice(0, 1)),
  });
  return input.payload.system.some((text) => text.startsWith(opening));
}

/** `count` and the singular or plural noun. */
function counted(count: number, singular: string, plural: string): string {
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

/** Up to three names, then how many more. */
function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(', ');
  return names.length > 3 ? `${shown} +${String(names.length - 3)} more` : shown;
}

/** Lines of `after` not in `before` and lines of `before` not in `after`, by count. */
function lineChange(before: string, after: string): string {
  const remaining = new Map<string, number>();
  for (const line of before.split('\n')) {
    remaining.set(line, (remaining.get(line) ?? 0) + 1);
  }
  let added = 0;
  for (const line of after.split('\n')) {
    const left = remaining.get(line) ?? 0;
    if (left > 0) {
      remaining.set(line, left - 1);
    } else {
      added += 1;
    }
  }
  const removed = [...remaining.values()].reduce((sum, left) => sum + left, 0);
  if (added === 0 && removed === 0) {
    return before === after ? 'same text' : 'lines reordered';
  }
  return `${counted(added, 'line', 'lines')} added, ${String(removed)} removed`;
}

/** One `<skill>` entry of Pi's catalog, as raw text. */
interface CatalogEntry {
  readonly text: string;
  readonly description: string;
  readonly location: string;
}

/** The catalog's entries by skill name, and its text outside them. */
function catalogEntries(section: string): { entries: Map<string, CatalogEntry>; rest: string } {
  const entries = new Map<string, CatalogEntry>();
  // An entry owns its indent and line break, so adding or removing one leaves the rest equal.
  const rest = section.replaceAll(/[ \t]*<skill>([\s\S]*?)<\/skill>\n?/g, (text, inner: string) => {
    const field = (tag: string): string =>
      new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(inner)?.[1] ?? '';
    entries.set(field('name').trim(), {
      text,
      description: field('description'),
      location: field('location'),
    });
    return '';
  });
  return { entries, rest };
}

/** Whether two texts differ only in whitespace. */
const sameBesidesWhitespace = (left: string, right: string): boolean =>
  left.replaceAll(/\s+/g, '') === right.replaceAll(/\s+/g, '');

/** A change as a short row label and the sentence the drill-in note gives for it. */
interface Change {
  readonly label: string;
  /** The change with the names it concerns; only when the label leaves them out. */
  readonly detail?: string;
}

/** Skills that changed one way: their names, the nouns for a count and the verb. */
interface SkillGroup {
  readonly names: readonly string[];
  /** Nouns for the row label and for the note. */
  readonly short: readonly [string, string];
  readonly long: readonly [string, string];
  readonly verb: string;
}

/**
 * What a `<skills>` patch changed, by skill: added, removed, descriptions, locations and
 * the catalog's own text, in counts (`short`) and with names (`long`); undefined when the
 * sections are not two catalogs.
 */
function skillsChange(before: string, after: string): { short: string; long: string } | undefined {
  const old = catalogEntries(before);
  const now = catalogEntries(after);
  if (old.entries.size === 0 && now.entries.size === 0) {
    return undefined;
  }
  const pairs = [...now.entries].flatMap(([name, entry]) => {
    const previous = old.entries.get(name);
    return previous && previous.text !== entry.text
      ? [{ name, before: previous, after: entry }]
      : [];
  });
  const added = [...now.entries.keys()].filter((name) => !old.entries.has(name));
  const removed = [...old.entries.keys()].filter((name) => !now.entries.has(name));
  const descriptions = pairs.filter((pair) => pair.before.description !== pair.after.description);
  const locations = pairs.filter((pair) => pair.before.location !== pair.after.location);
  const others = pairs.filter((pair) => !descriptions.includes(pair) && !locations.includes(pair));
  const skill: [string, string] = ['skill', 'skills'];
  const all: SkillGroup[] = [
    { names: added, short: skill, long: skill, verb: 'added' },
    { names: removed, short: skill, long: skill, verb: 'removed' },
    {
      names: descriptions.map((pair) => pair.name),
      short: ['description', 'descriptions'],
      long: ['skill description', 'skill descriptions'],
      verb: 'changed',
    },
    {
      names: locations.map((pair) => pair.name),
      short: ['location', 'locations'],
      long: ['skill location', 'skill locations'],
      verb: 'changed',
    },
    {
      names: others.map((pair) => pair.name),
      short: ['entry', 'entries'],
      long: ['skill entry', 'skill entries'],
      verb: 'changed',
    },
  ];
  const groups = all.filter((group) => group.names.length > 0);
  const introChanged = old.rest !== now.rest;
  if (groups.length === 0 && !introChanged) {
    return { short: 'skills reordered', long: 'skills reordered' };
  }
  const short = groups.map(
    ({ names, short: noun, verb }) => `${counted(names.length, ...noun)} ${verb}`,
  );
  const long = groups.map(
    ({ names, long: noun, verb }) =>
      `${counted(names.length, ...noun)} ${verb} (${nameList(names)})`,
  );
  const onlyWhitespace =
    added.length === 0 &&
    removed.length === 0 &&
    pairs.every((pair) => sameBesidesWhitespace(pair.before.text, pair.after.text)) &&
    sameBesidesWhitespace(old.rest, now.rest);
  return {
    short: [...short, ...(introChanged ? ['intro changed'] : [])].join(', '),
    long: [
      ...long,
      ...(introChanged ? ['catalog intro changed'] : []),
      ...(onlyWhitespace ? ['whitespace only'] : []),
    ].join(', '),
  };
}

/** What a patch did to one section, against the section the model had before it. */
function sectionChange(name: string, before: string | undefined, after: string | null): Change {
  if (after === null) {
    return { label: `Removed ${partName(name)}` };
  }
  if (before === undefined) {
    return { label: `Added ${partName(name)}` };
  }
  const prefix = `Updated ${partName(name)}`;
  const skills = name === 'skills' ? skillsChange(before, after) : undefined;
  if (skills) {
    return {
      label: `${prefix}: ${skills.short}`,
      detail: `${prefix}: ${skills.long}; Pi re-sends the whole section.`,
    };
  }
  return { label: `${prefix}: ${lineChange(before, after)}` };
}

/**
 * What a patch changes, by section, against the sections the model had before it:
 * `Updated <skills>: 2 descriptions changed`, `Removed <docs>`, `Added text`.
 */
function patchChange(patch: SystemMessage, before: Readonly<Record<string, string>>): Change {
  const changes = Object.entries(patch.sections ?? {}).map(([name, text]) =>
    sectionChange(name, before[name], text),
  );
  const labels = changes.map((change) => change.label);
  const details = changes.flatMap((change) => (change.detail ? [change.detail] : []));
  return {
    label: [...(contentText(patch.content) ? ['Added text'] : []), ...labels].join('; '),
    ...(details.length > 0 ? { detail: details.join(' ') } : {}),
  };
}

/** The Prompt updates row's child for the section headers of a head sent as an update. */
const HEAD_HEADERS_LABEL = 'First prompt sent as an update: section headers';

const PROMPT_UPDATES_NOTE =
  "Pi keeps the session's first system prompt unchanged and sends each later change as a system message; the rows above are that first prompt, as sent. A change re-sends the whole section, so every skill in an updated <skills> is sent again; each row says what changed, and e shows the text sent.";

const HEAD_HEADERS_NOTE =
  'Messages came before Pi\'s first system prompt, so Pi sends it as an update: each section gets an "Updated system prompt section" header, counted in the first row.';

/**
 * The Prompt updates row: each patch an in-place request sends, as sent, and the section
 * headers of a head sent as an update (`headAsUpdate`).
 */
function promptUpdatesSection(
  messages: RequestReportInput['requestMessages'],
  headAsUpdate: boolean,
): PromptSection | undefined {
  const head = headOf(messages);
  const headers: PromptSectionChild[] = [];
  if (head && headAsUpdate) {
    const asUpdate = renderSystemMessageUpdate(head);
    const asPrompt = getSystemMessageText(head);
    if (asUpdate !== asPrompt) {
      headers.push(step(HEAD_HEADERS_LABEL, asPrompt, asUpdate, asUpdate));
    }
  }
  const details: string[] = [];
  const updates = patchesOf(messages).flatMap(({ patch, index }): PromptSectionChild[] => {
    const text = renderSystemMessageUpdate(patch);
    if (!text) {
      return [];
    }
    const change = patchChange(
      patch,
      sectionsOf(getCurrentSystemMessage(messages.slice(0, index))),
    );
    if (change.detail) {
      details.push(change.detail);
    }
    return [
      { label: change.label, chars: text.length, tokens: estimateTokens(text), content: text },
    ];
  });
  const children = [...headers, ...updates];
  if (children.length === 0) {
    return undefined;
  }
  return {
    label: 'Prompt updates [kept in the conversation]',
    chars: children.reduce((sum, child) => sum + child.chars, 0),
    tokens: children.reduce((sum, child) => sum + child.tokens, 0),
    content: children.map((child) => child.content).join('\n\n---\n\n'),
    note: [
      PROMPT_UPDATES_NOTE,
      ...details,
      ...(headers.length > 0 ? [HEAD_HEADERS_NOTE] : []),
    ].join(' '),
    children,
  };
}

function isSystemMessage(message: { readonly role: string }): message is SystemMessage {
  return message.role === 'system';
}

function sortedEqual(left: readonly string[], right: readonly string[]): boolean {
  const sortedRight = right.toSorted();
  return (
    left.length === right.length &&
    left.toSorted().every((text, index) => text === sortedRight[index])
  );
}

function tokensOf(texts: readonly string[]): number {
  return texts.reduce((sum, text) => sum + estimateTokens(text), 0);
}

function charsOf(texts: readonly string[]): number {
  return texts.reduce((sum, text) => sum + text.length, 0);
}

/** A system-text difference between the payload and the transcript, as one signed child. */
function payloadSystemChange(
  expected: readonly string[],
  sent: readonly string[],
): PromptSectionChild | undefined {
  if (sortedEqual(expected, sent)) {
    return undefined;
  }
  const tokens = tokensOf(sent) - tokensOf(expected);
  const unexpected = sent.filter((text) => !expected.includes(text));
  return {
    label:
      tokens < 0
        ? 'Removed in the provider request (system text)'
        : 'Added in the provider request (system text)',
    chars: charsOf(sent) - charsOf(expected),
    tokens,
    content: unexpected.join('\n\n---\n\n'),
  };
}

function preview(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  return flat.length > 40 ? `${flat.slice(0, 39)}…` : flat;
}

/** True when `text` is only whole `known` texts and whitespace: Pi's own text repeated or joined. */
function onlyKnown(text: string, known: readonly string[]): boolean {
  const longestFirst = known.toSorted((left, right) => right.length - left.length);
  return (
    longestFirst.reduce((rest, candidate) => rest.split(candidate).join(''), text).trim() === ''
  );
}

/** How the request's conversation texts divide into Pi's own texts and added text. */
interface ConversationAlignment {
  /** Text the request carries beyond Pi's conversation, one entry per contiguous piece. */
  readonly inserted: readonly string[];
  /** Pi's own conversation texts the request carries. */
  readonly matched: readonly string[];
}

/** Where a Pi text is sent: in which sent text, from which character. */
interface Placement {
  readonly sent: number;
  readonly start: number;
}

/**
 * Pairs of a Pi text and a sent text that are equal and each unique on its side, as the
 * longest chain in order (patience diff): anchors no duplicate can make ambiguous.
 */
function uniqueAnchors(pi: readonly string[], sent: readonly string[]): [number, number][] {
  const count = (texts: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const text of texts) {
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    return counts;
  };
  const piCounts = count(pi);
  const sentCounts = count(sent);
  const pairs = pi.flatMap((text, index): [number, number][] =>
    piCounts.get(text) === 1 && sentCounts.get(text) === 1 ? [[index, sent.indexOf(text)]] : [],
  );
  // Longest chain whose sent indices increase, with links to rebuild it.
  interface Link {
    readonly pair: [number, number];
    readonly previous: Link | undefined;
  }
  const tails: Link[] = [];
  for (const pair of pairs) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((tails[middle]?.pair[1] ?? 0) < pair[1]) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    tails[low] = { pair, previous: low > 0 ? tails[low - 1] : undefined };
  }
  const chain: [number, number][] = [];
  for (let link = tails.at(-1); link; link = link.previous) {
    chain.unshift(link.pair);
  }
  return chain;
}

/** Above this many Pi-by-sent cells, a window is aligned greedily, in order. */
const ALIGNMENT_CELLS = 250_000;

/** Pi's texts of one window, and the sent texts they are placed in. */
interface AlignmentWindow {
  readonly pi: readonly string[];
  readonly sent: readonly string[];
  readonly piStart: number;
  readonly sentStart: number;
}

/** Place a window's Pi texts in order, each in the first sent text that holds it. */
function placeGreedily(window: AlignmentWindow, placements: (Placement | undefined)[]): void {
  let column = 0;
  let offset = 0;
  window.pi.forEach((text, row) => {
    for (let candidate = column; candidate < window.sent.length; candidate += 1) {
      const start = (window.sent[candidate] ?? '').indexOf(text, candidate === column ? offset : 0);
      if (start !== -1) {
        placements[window.piStart + row] = { sent: window.sentStart + candidate, start };
        column = candidate;
        offset = start + text.length;
        return;
      }
    }
  });
}

/**
 * Place a window's Pi texts in its sent texts, in order and one per sent text, keeping the
 * placement with the best score: 2 for a Pi text that is a whole sent text, 1 for one
 * inside a sent text (a wrapper around it).
 */
function placeWindow(window: AlignmentWindow, placements: (Placement | undefined)[]): void {
  const rows = window.pi.length;
  const columns = window.sent.length;
  if (rows === 0 || columns === 0) {
    return;
  }
  if (rows * columns > ALIGNMENT_CELLS) {
    placeGreedily(window, placements);
    return;
  }
  const gain = (row: number, column: number): number => {
    const text = window.pi[row] ?? '';
    const candidate = window.sent[column] ?? '';
    if (candidate === text) {
      return 2;
    }
    return candidate.includes(text) ? 1 : 0;
  };
  // The best score for pi[row..] in sent[column..], flattened.
  const width = columns + 1;
  const score = new Uint32Array((rows + 1) * width);
  const at = (row: number, column: number): number => score[row * width + column] ?? 0;
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      const placed = gain(row, column);
      score[row * width + column] = Math.max(
        at(row + 1, column),
        at(row, column + 1),
        placed > 0 ? placed + at(row + 1, column + 1) : 0,
      );
    }
  }
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    const placed = gain(row, column);
    const best = at(row, column);
    if (placed > 0 && best === placed + at(row + 1, column + 1)) {
      const start = (window.sent[column] ?? '').indexOf(window.pi[row] ?? '');
      placements[window.piStart + row] = { sent: window.sentStart + column, start };
      row += 1;
      column += 1;
    } else if (best === at(row + 1, column)) {
      row += 1;
    } else {
      column += 1;
    }
  }
}

/**
 * Place each Pi text still unplaced between its placed neighbours, after the text before
 * it: a provider that joins Pi's texts sends several in one sent text.
 */
function placeJoined(
  pi: readonly string[],
  sent: readonly string[],
  placements: (Placement | undefined)[],
): void {
  pi.forEach((text, index) => {
    if (placements[index]) {
      return;
    }
    const beforeIndex = placements.slice(0, index).findLastIndex((placement) => placement);
    const before = placements[beforeIndex];
    const after = placements.slice(index + 1).find((placement) => placement !== undefined);
    const first = before?.sent ?? 0;
    const last = after?.sent ?? sent.length - 1;
    for (let candidate = first; candidate <= last; candidate += 1) {
      const from =
        before && candidate === before.sent ? before.start + (pi[beforeIndex]?.length ?? 0) : 0;
      const start = (sent[candidate] ?? '').indexOf(text, from);
      const end = after && candidate === after.sent ? after.start : Infinity;
      if (start !== -1 && start + text.length <= end) {
        placements[index] = { sent: candidate, start };
        return;
      }
    }
  });
}

/**
 * Align the request's conversation texts `sent` with Pi's own conversation `pi` (what
 * Pi's converter makes of Pi's messages, before any handler), as spans:
 *   1. Pi texts equal to a sent text, each unique on both sides, anchor the alignment;
 *   2. between anchors, each Pi text is placed in order, as a whole sent text or inside
 *      one (the text around it there is a wrapper), with the placement that keeps most
 *      of Pi's texts whole: a duplicate of Pi's text never takes another's place;
 *   3. every sent text outside those spans is added text, kept whole: an inserted block
 *      or message, or an edited text. A piece that holds only Pi's texts and whitespace
 *      (Pi's text repeated or joined by the provider) is Pi's.
 * Pi texts placed nowhere are not sent (an extension removed or edited them).
 */
export function alignConversation(
  pi: readonly string[],
  sent: readonly string[],
): ConversationAlignment {
  const piTexts = pi.filter((text) => text.trim().length > 0);
  const placements: (Placement | undefined)[] = piTexts.map(() => undefined);
  const anchors: [number, number][] = [
    ...uniqueAnchors(piTexts, sent),
    [piTexts.length, sent.length],
  ];
  let piStart = 0;
  let sentStart = 0;
  for (const [piIndex, sentIndex] of anchors) {
    placeWindow(
      {
        pi: piTexts.slice(piStart, piIndex),
        sent: sent.slice(sentStart, sentIndex),
        piStart,
        sentStart,
      },
      placements,
    );
    if (piIndex < piTexts.length) {
      placements[piIndex] = { sent: sentIndex, start: 0 };
    }
    piStart = piIndex + 1;
    sentStart = sentIndex + 1;
  }
  placeJoined(piTexts, sent, placements);

  const spans: [number, number][][] = sent.map(() => []);
  const matched: string[] = [];
  piTexts.forEach((text, index) => {
    const placement = placements[index];
    if (placement) {
      spans[placement.sent]?.push([placement.start, placement.start + text.length]);
      matched.push(text);
    }
  });

  const inserted = sent.flatMap((text, index) => {
    const pieces: string[] = [];
    let start = 0;
    for (const [spanStart, spanEnd] of spans[index] ?? []) {
      pieces.push(text.slice(start, spanStart));
      start = spanEnd;
    }
    pieces.push(text.slice(start));
    return pieces.filter((piece) => piece.trim().length > 0 && !onlyKnown(piece, piTexts));
  });
  return { inserted, matched };
}

/** One row per text the request adds to Pi's conversation. */
function conversationChanges(inserted: readonly string[]): PromptSectionChild[] {
  return inserted.map((text) => ({
    label: `Added to the conversation (last request): "${preview(text)}"`,
    chars: text.length,
    tokens: estimateTokens(text),
    content: text,
  }));
}

function signedTotal(children: readonly PromptSectionChild[], sign: 1 | -1): number {
  return children.reduce(
    (sum, child) => sum + (Math.sign(child.tokens) === sign ? child.tokens : 0),
    0,
  );
}

/** Tokens the changes add and remove; a replacement counts in both. */
interface ChangeTotals {
  readonly added: number;
  readonly removed: number;
}

function totalsOf(steps: readonly PromptSectionChild[]): ChangeTotals {
  return { added: signedTotal(steps, 1), removed: signedTotal(steps, -1) };
}

/**
 * One Extensions Budget Section from its change rows. `totals` come from the rows before
 * replacements were merged, so the header's added and removed tokens count both halves.
 */
function extensionsSection(
  children: PromptSectionChild[],
  note: string,
  { added, removed }: ChangeTotals = totalsOf(children),
): PromptSection {
  return {
    label: `Extensions [+${String(added)} −${String(-removed)}]`,
    chars: children.reduce((sum, child) => sum + child.chars, 0),
    tokens: added + removed,
    note,
    children,
  };
}

const ATTRIBUTION_NOTE =
  'Pi does not record which extension made these changes; each row names what changed.';

/**
 * Give the parsed prompt its Extensions row: the parser's extension-section rows move
 * into it as additions, and `changes`, the request's changes measured outside the parsed
 * text, join them and count toward the total; `totals` are their added and removed
 * tokens, both halves of each replacement. No Extensions row when there is nothing to
 * show and no request was measured.
 */
export function addExtensionsRow(
  parsed: ParsedPrompt,
  changes: PromptSection | undefined,
  totals?: ChangeTotals,
): void {
  const moved: PromptSectionChild[] = [];
  const kept: PromptSection[] = [];
  for (const section of parsed.sections) {
    const tag = extensionSectionTag(section.label);
    if (tag === undefined) {
      kept.push(section);
    } else {
      moved.push({
        label: `Added <${tag}>`,
        chars: section.chars,
        tokens: section.tokens,
        content: section.content,
      });
    }
  }
  if (!changes && moved.length === 0) {
    return;
  }
  const changeTotals = totals ?? totalsOf(changes?.children ?? []);
  const movedTotals = totalsOf(moved);
  parsed.sections = [
    ...kept,
    extensionsSection([...moved, ...(changes?.children ?? [])], changes?.note ?? ATTRIBUTION_NOTE, {
      added: movedTotals.added + changeTotals.added,
      removed: movedTotals.removed + changeTotals.removed,
    }),
  ];
  parsed.totalTokens += changes?.tokens ?? 0;
  parsed.totalChars += changes?.chars ?? 0;
}

/**
 * The tools a request's loadout selected, in Pi's order, and those whose declarations it
 * left out. The transcript's declarations say which tools the request selected; Pi's
 * active tools at the request (`activeTools`) say their order, which Pi's prompt follows.
 * When the payload's tools cannot be read, the hidden ones are the run's first turn's,
 * which a later turn's loadout may have changed: `inferred` is then true.
 */
export function requestToolState(
  messages: RequestReportInput['requestMessages'],
  activeTools: readonly string[],
  payloadTools: PayloadTools | undefined,
  fallbackHidden: readonly string[],
): { selected: string[]; hidden: string[]; inferred: boolean } {
  const declared = getCurrentTools(messages).map((tool) => tool.name);
  const selected = [
    ...activeTools.filter((name) => declared.includes(name)),
    ...declared.filter((name) => !activeTools.includes(name)),
  ];
  if (!payloadTools) {
    return {
      selected,
      hidden: selected.filter((name) => fallbackHidden.includes(name)),
      inferred: true,
    };
  }
  // Claude Code OAuth requests rename tools by case (read -> Read).
  const sent = new Set([...payloadTools.names].map((name) => name.toLowerCase()));
  return {
    selected,
    hidden: selected.filter((name) => !sent.has(name.toLowerCase())),
    inferred: false,
  };
}

/** Estimated tokens, characters and text of everything a payload sends to declare tools. */
function toolWire(payloadTools: PayloadTools): NonNullable<RequestReport['toolWire']> {
  const texts = payloadTools.pieces.map((piece) => JSON.stringify(piece));
  return {
    tokens: tokensOf(texts),
    chars: charsOf(texts),
    content: payloadTools.pieces.map((piece) => JSON.stringify(piece, null, 2)).join('\n\n'),
  };
}

/** Measure one captured request against Pi's own prompt for it. */
export function buildRequestReport(input: RequestReportInput): RequestReport {
  const currentState = getCurrentSystemMessage(input.requestMessages);
  // An in-place request sends its head as it was built: Pi's rows and the Extensions row
  // describe that head (`piSections` is Pi's own for it); its patches are Prompt updates.
  const inPlace = keepsHead(input);
  const requestState = inPlace ? headOf(input.requestMessages) : currentState;
  const piParts = partsFromSections(input.piSections);
  const piPrompt = render(piParts);
  const currentPrompt =
    input.forcedPrompt ?? (currentState ? getSystemMessageText(currentState) : '');

  const steps =
    input.forcedPrompt === undefined
      ? sectionSteps(piParts, partsOf(requestState))
      : forcedChanges(piPrompt, input.forcedPrompt);

  const headAsUpdate = sendsHeadAsUpdate(input);
  const pieces = systemPieces(input, currentPrompt, headAsUpdate);
  let piConversationSent = input.piConversation;
  if (input.payload) {
    // A transcript payload (pi-messages) carries the prompt as Pi's current state.
    const expected = input.payload.transcript === true ? [currentPrompt] : pieces;
    const systemChange = payloadSystemChange(
      expected.filter((text) => text.length > 0),
      input.payload.system,
    );
    if (systemChange) {
      steps.push(systemChange);
    }
    const conversation = alignConversation(input.piConversation, input.payload.conversation);
    steps.push(...conversationChanges(conversation.inserted));
    piConversationSent = conversation.matched;
  }

  const promptUpdates = inPlace
    ? promptUpdatesSection(input.requestMessages, headAsUpdate)
    : undefined;

  const hidden = new Set(input.hiddenTools);
  const declaredTools = getCurrentTools(input.requestMessages)
    .filter((tool) => !hidden.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));

  const unseparable = inPlace ? (input.unseparableSections ?? []) : [];
  const extensionsNote =
    unseparable.length > 0
      ? `${ATTRIBUTION_NOTE} ${unseparableNote(unseparable)}`
      : ATTRIBUTION_NOTE;
  return {
    piPrompt,
    extensions: extensionsSection(mergeReplacements(steps), extensionsNote, totalsOf(steps)),
    ...(unseparable.length > 0 ? { unseparableSections: unseparable } : {}),
    extensionTotals: totalsOf(steps),
    piConversationSent,
    ...(promptUpdates ? { promptUpdates } : {}),
    declaredTools,
    ...(input.payloadTools ? { toolWire: toolWire(input.payloadTools) } : {}),
  };
}
