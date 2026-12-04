/**
 * The Extensions Budget Section of one request: every change to Pi's prompt that the
 * request carries, measured against Pi's own rendering.
 *
 * Pi's own prompt is what Pi renders from its base prompt options, which no
 * `before_agent_start` handler edits, for the request's tool loadout. The request's prompt
 * is the transcript pi-token-burden's `context_with_system` handler saw, replayed by pi-ai,
 * or the forced prompt Pi projects onto the request after that handler. Changes are named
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
 * negative), and conversation text inserted into the request beyond Pi's own conversation
 * (the per-request injections, such as a date note in the first user message).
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

/** The system texts the request sends: one replayed prompt, or the head plus each update. */
function systemPieces(input: RequestReportInput, requestPrompt: string): string[] {
  if (input.forcedPrompt !== undefined || !input.inPlaceSystemMessages) {
    return requestPrompt ? [requestPrompt] : [];
  }
  return input.requestMessages.flatMap((message, index): string[] => {
    if (!isSystemMessage(message)) {
      return [];
    }
    const text = index === 0 ? getSystemMessageText(message) : renderSystemMessageUpdate(message);
    return text ? [text] : [];
  });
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

/** `text` without any of the `known` texts in it. */
function withoutKnown(text: string, known: readonly string[]): string {
  return known.reduce((rest, candidate) => rest.split(candidate).join(''), text);
}

/**
 * The text the request inserts into the conversation, measured against Pi's own
 * conversation `pi` (what Pi's converter makes of Pi's messages, before any handler).
 * Payload texts are matched to Pi's texts in order:
 *   - a payload text holding Pi texts: the text around them is inserted (a wrapper, such
 *     as a note before the user's message); the user's text itself is not counted;
 *   - a payload text holding no Pi text, while Pi's next text is sent later: an inserted
 *     block or message, counted;
 *   - a payload text holding no Pi text in place of Pi's next text: an edit of the
 *     conversation (it depends on what was said), not counted.
 * Pi texts the payload lacks are conversation edits too and are not counted.
 */
function conversationChanges(pi: readonly string[], sent: readonly string[]): PromptSectionChild[] {
  const piTexts = pi.filter((text) => text.trim().length > 0);
  const known = piTexts.toSorted((left, right) => right.length - left.length);
  const inserted: string[] = [];
  let next = 0;
  sent.forEach((text, index) => {
    let first = next;
    while (first < piTexts.length && !text.includes(piTexts[first] ?? '')) {
      first += 1;
    }
    if (first === piTexts.length) {
      const expected = piTexts[next];
      const sentLater =
        expected !== undefined && sent.slice(index + 1).some((later) => later.includes(expected));
      if (expected === undefined || sentLater) {
        inserted.push(withoutKnown(text, known));
      } else {
        next += 1;
      }
      return;
    }
    let cursor = 0;
    let matched = first;
    for (; matched < piTexts.length; matched += 1) {
      const at = text.indexOf(piTexts[matched] ?? '', cursor);
      if (at === -1) {
        break;
      }
      inserted.push(withoutKnown(text.slice(cursor, at), known));
      cursor = at + (piTexts[matched] ?? '').length;
    }
    inserted.push(withoutKnown(text.slice(cursor), known));
    next = matched;
  });
  return inserted
    .filter((text) => text.trim().length > 0)
    .map((text) => ({
      label: `Added to the conversation: "${preview(text)}"`,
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

/**
 * One Extensions Budget Section from its change rows. `steps` are the rows before
 * replacements were merged, so the header's added and removed tokens count both halves.
 */
function extensionsSection(
  children: PromptSectionChild[],
  note: string,
  steps: readonly PromptSectionChild[] = children,
): PromptSection {
  const added = signedTotal(steps, 1);
  const removed = signedTotal(steps, -1);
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
 * text, join them and count toward the total. No Extensions row when there is nothing
 * to show and no request was measured.
 */
export function addExtensionsRow(parsed: ParsedPrompt, changes: PromptSection | undefined): void {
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
  parsed.sections = [
    ...kept,
    extensionsSection([...moved, ...(changes?.children ?? [])], ATTRIBUTION_NOTE),
  ];
  parsed.totalTokens += changes?.tokens ?? 0;
  parsed.totalChars += changes?.chars ?? 0;
}

/** The tools a request's loadout selected, and those whose declarations it left out. */
export function requestToolState(
  messages: RequestReportInput['requestMessages'],
  payloadTools: PayloadTools | undefined,
  fallbackHidden: readonly string[],
): { selected: string[]; hidden: string[] } {
  const selected = getCurrentTools(messages).map((tool) => tool.name);
  if (!payloadTools) {
    return { selected, hidden: selected.filter((name) => fallbackHidden.includes(name)) };
  }
  // Claude Code OAuth requests rename tools by case (read -> Read).
  const sent = new Set([...payloadTools.names].map((name) => name.toLowerCase()));
  return { selected, hidden: selected.filter((name) => !sent.has(name.toLowerCase())) };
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
  const requestState = getCurrentSystemMessage(input.requestMessages);
  const piParts = partsFromSections(input.piSections);
  const piPrompt = render(piParts);
  const requestPrompt =
    input.forcedPrompt ?? (requestState ? getSystemMessageText(requestState) : '');

  const steps =
    input.forcedPrompt === undefined
      ? sectionSteps(piParts, partsOf(requestState))
      : forcedChanges(piPrompt, input.forcedPrompt);

  const pieces = systemPieces(input, requestPrompt);
  if (input.payload) {
    const systemChange = payloadSystemChange(pieces, input.payload.system);
    if (systemChange) {
      steps.push(systemChange);
    }
    steps.push(...conversationChanges(input.piConversation, input.payload.conversation));
  }

  const updatesTokens = tokensOf(pieces) - estimateTokens(requestPrompt);
  const promptUpdates: PromptSection | undefined =
    pieces.length > 1
      ? {
          label: 'Prompt updates [kept in the conversation]',
          chars: charsOf(pieces) - requestPrompt.length,
          tokens: updatesTokens,
          content: pieces.slice(1).join('\n\n---\n\n'),
        }
      : undefined;

  const hidden = new Set(input.hiddenTools);
  const declaredTools = getCurrentTools(input.requestMessages)
    .filter((tool) => !hidden.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));

  return {
    piPrompt,
    extensions: extensionsSection(mergeReplacements(steps), ATTRIBUTION_NOTE, steps),
    ...(promptUpdates ? { promptUpdates } : {}),
    declaredTools,
    ...(input.payloadTools ? { toolWire: toolWire(input.payloadTools) } : {}),
  };
}
