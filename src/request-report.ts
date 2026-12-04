/**
 * The Extensions Budget Section of one request: every change to Pi's prompt that the
 * request carries, measured against Pi's own rendering.
 *
 * Pi's own prompt is the session's system state (Pi persists each section it renders)
 * without the sections `before_agent_start` handlers added. The request's prompt is the
 * transcript pi-token-burden's `context_with_system` handler saw, replayed by pi-ai, or
 * the forced prompt Pi projects onto the request after that handler. Changes are named by
 * what changed (a section's tag, a forced prompt, text added to the conversation): Pi
 * records no owner for them.
 *
 * Each change is one step on a path from Pi's prompt to the request's prompt, and its
 * tokens are what the step changes in the whole prompt's token count, so the children sum
 * exactly to the difference however BPE merges at section boundaries:
 *   1. remove each Pi section the request lacks or replaces (negative);
 *   2. put the remaining sections in the request's order (only when the order differs);
 *   3. add each request section Pi lacks, and each replacement, in request order.
 * Then the text the provider payload adds: system text that differs from the transcript
 * (positive or negative), and conversation text no Pi message holds (the request-only
 * injections, such as a date note in the first user message).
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

/** Children that turn Pi's prompt parts into the request's, one step each. */
function sectionChanges(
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
        : `Replaced ${partName(part.name)}: Pi's text removed`;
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
      ? `Replaced ${partName(part.name)}: new text`
      : `Added ${partName(part.name)}`;
    children.push(step(label, current, next, part.text));
    current = next;
  }
  return children;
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

/** Strip known texts from the start and end of `text`; what is left came from the request. */
function requestOnlyText(text: string, known: ReadonlySet<string>): string {
  let rest = text;
  let progressed = true;
  while (progressed && rest.trim().length > 0) {
    progressed = false;
    for (const candidate of known) {
      if (candidate.length === 0) {
        continue;
      }
      if (rest.startsWith(candidate)) {
        rest = rest.slice(candidate.length);
        progressed = true;
      } else if (rest.endsWith(candidate)) {
        rest = rest.slice(0, rest.length - candidate.length);
        progressed = true;
      }
    }
  }
  return rest.trim().length > 0 ? rest : '';
}

function preview(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  return flat.length > 40 ? `${flat.slice(0, 39)}…` : flat;
}

/** Conversation text the payload holds that none of Pi's messages hold. */
function injectedChanges(
  payloadConversation: readonly string[],
  conversationTexts: readonly string[],
): PromptSectionChild[] {
  const known = new Set(conversationTexts);
  return payloadConversation.flatMap((text): PromptSectionChild[] => {
    if (known.has(text)) {
      return [];
    }
    const added = requestOnlyText(text, known);
    if (!added) {
      return [];
    }
    return [
      {
        label: `Added to the conversation: "${preview(added)}"`,
        chars: added.length,
        tokens: estimateTokens(added),
        content: added,
      },
    ];
  });
}

function signedTotal(children: readonly PromptSectionChild[], sign: 1 | -1): number {
  return children.reduce(
    (sum, child) => sum + (Math.sign(child.tokens) === sign ? child.tokens : 0),
    0,
  );
}

/** One Extensions Budget Section from its change rows. */
function extensionsSection(children: PromptSectionChild[], note: string): PromptSection {
  const added = signedTotal(children, 1);
  const removed = signedTotal(children, -1);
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

/** Measure one captured request against Pi's own prompt for it. */
export function buildRequestReport(input: RequestReportInput): RequestReport {
  const requestState = getCurrentSystemMessage(input.requestMessages);
  const extensionSections = new Set(input.extensionSectionNames);
  const piParts = partsOf(input.piState ?? requestState).filter(
    (part) => !extensionSections.has(part.name),
  );
  const piPrompt = render(piParts);
  const requestPrompt =
    input.forcedPrompt ?? (requestState ? getSystemMessageText(requestState) : '');

  const children =
    input.forcedPrompt === undefined
      ? sectionChanges(piParts, partsOf(requestState))
      : forcedChanges(piPrompt, input.forcedPrompt);

  const pieces = systemPieces(input, requestPrompt);
  if (input.payload) {
    const systemChange = payloadSystemChange(pieces, input.payload.system);
    if (systemChange) {
      children.push(systemChange);
    }
    children.push(...injectedChanges(input.payload.conversation, input.conversationTexts));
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
    extensions: extensionsSection(children, ATTRIBUTION_NOTE),
    ...(promptUpdates ? { promptUpdates } : {}),
    declaredTools,
  };
}
