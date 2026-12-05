/**
 * The next-request estimate after a measured request: what the next request Pi sends adds
 * to or removes from the measured total once the user changes tools or skills.
 *
 * It replays what Pi and pi-ai do on the next run, from the measured request's transcript:
 *   - Pi renders its prompt for the new tool selection and skill modes and diffs it against
 *     the sections the model has (`_preparePromptAndToolLoadout`, `diffSystemPromptSections`);
 *     its agent loop declares the tool changes on the same system message
 *     (`declareToolChanges`, pi-ai's `getToolStateChanges`);
 *   - a model that replays the prompt gets the whole new prompt and the new tools list; a
 *     model that keeps system messages in place gets the patch, and the declarations it sent
 *     stay, with the change added the way pi-ai's serializer adds it (OpenAI Responses: a
 *     removal notice, or an incremental notice and an `additional_tools` item; Anthropic:
 *     `tool_removal` and `tool_addition` blocks; `pi-messages`: the transcript's lists).
 * Text other extensions put in Pi's prompt is assumed to stay as measured. A section such an
 * extension changes whose Pi rendering changes too cannot be predicted, nor can a tool
 * change in a payload shape this module does not know: those parts are left out and named.
 *
 * Tools are declared as Pi declares them (`toToolDeclaration`, with fields such as
 * `constrainedSampling` that `pi.getAllTools()` does not show): from the transcript's
 * declarations, so a tool that stays is not redefined and a tool turned on again gets its
 * earlier declaration. A tool the session never declared, and the declarations a
 * `prepareLoadout` hook recomputes after a toggle, are named instead.
 */

import {
  declarationsEqual,
  getCurrentSystemMessage,
  getCurrentTools,
  getDeclaredTools,
  getSystemMessageText,
  getToolStateChanges,
  renderSystemMessageUpdate,
  toToolDeclaration,
} from '@earendil-works/pi-ai';
import type { SystemMessage, Tool } from '@earendil-works/pi-ai';

import { estimateTokens } from './parser.js';
import { renderPiSections } from './pi-prompt-sections.js';
import { declaredName } from './readPayloadTexts.js';
import type {
  LiveTools,
  MeasuredRequestState,
  NextRequestChange,
  NextRequestPrediction,
  PayloadTools,
  PromptSkill,
  RequestSnapshot,
  SentToolEntry,
  SystemPromptOptions,
} from './types.js';
import { isRecord } from './utils.js';

/** pi-ai 1.8 `renderToolRemovalNotice` (openai-responses-shared.js, not exported). */
function toolRemovalNotice(names: readonly string[]): string {
  return `The following tools are no longer available. Do not call them:\n${names.map((name) => `- ${name}`).join('\n')}`;
}

/** pi-ai 1.8 `renderIncrementalToolsNotice` (openai-responses-shared.js, not exported). */
function incrementalToolsNotice(unavailable: readonly string[]): string {
  const notice =
    'This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.';
  return unavailable.length > 0
    ? `${notice}\nStill unavailable: ${unavailable.join(', ')}.`
    : notice;
}

/** pi-ai 1.8's Anthropic placeholder that anchors native tool changes. */
const DEFERRED_PLACEHOLDER = '__pi_deferred_placeholder__';

/** Pi 1.8 `diffSystemPromptSections` (core/system-prompt.js, not exported). */
function diffSections(
  previous: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): Record<string, string | null> | undefined {
  const patch: Record<string, string | null> = {};
  for (const [name, text] of Object.entries(current)) {
    if (previous[name] !== text) {
      patch[name] = text;
    }
  }
  for (const name of Object.keys(previous)) {
    if (current[name] === undefined) {
      patch[name] = null;
    }
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

function sectionsOf(message: SystemMessage | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(message?.sections ?? {}).flatMap(([name, text]): [string, string][] =>
      text ? [[name, text]] : [],
    ),
  );
}

/**
 * The sections the next run renders, in Pi's order: Pi's next rendering where the model has
 * Pi's own text, the model's text where another extension changed it and Pi's rendering
 * stays; a section another extension changes whose Pi rendering changes is not predicted
 * and kept as it is.
 */
function nextSections(
  current: Readonly<Record<string, string>>,
  piNow: Readonly<Record<string, string>>,
  piNext: Readonly<Record<string, string>>,
): { sections: Record<string, string>; notPredicted: string[] } {
  const sections: Record<string, string> = {};
  const notPredicted: string[] = [];
  for (const name of new Set([
    ...Object.keys(piNext),
    ...Object.keys(current),
    ...Object.keys(piNow),
  ])) {
    let text: string | undefined;
    if (current[name] === piNow[name]) {
      text = piNext[name];
    } else {
      if (piNext[name] !== piNow[name]) {
        notPredicted.push(name);
      }
      text = current[name];
    }
    if (text !== undefined) {
      sections[name] = text;
    }
  }
  return { sections, notPredicted };
}

/** Estimated tokens of one value a payload sends to declare tools, as the Tools row counts it. */
function pieceTokens(piece: unknown): number {
  return estimateTokens(JSON.stringify(piece));
}

const sameName = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase();

/** A declaration as one of the payload's tool entries, made from an entry it already sends. */
type ToolConverter = (tool: Tool) => unknown;

/** Anthropic's cache marker: on the last top-level tool and the conversation's last block. */
const CACHE_CONTROL = 'cache_control';

/** `value` without its cache marker. */
function unmarked(value: unknown): unknown {
  return isRecord(value)
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== CACHE_CONTROL))
    : value;
}

/** `entry` with `from`'s name, description and parameters replaced by `to`'s; null when one is missing. */
function substitute(entry: unknown, from: Tool, to: Tool): unknown {
  const parameters = JSON.stringify(toToolDeclaration(from).parameters);
  const found = { name: false, description: false, parameters: false };
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (value === from.name) {
        found.name = true;
        return to.name;
      }
      if (value === from.description) {
        found.description = true;
        return to.description;
      }
      return value;
    }
    if (typeof value !== 'object' || value === null) {
      return value;
    }
    if (JSON.stringify(value) === parameters) {
      found.parameters = true;
      return toToolDeclaration(to).parameters;
    }
    if (Array.isArray(value)) {
      return value.map((item: unknown) => walk(item));
    }
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]): [string, unknown][] =>
        key === CACHE_CONTROL ? [] : [[key, walk(item)]],
      ),
    );
  };
  const result = walk(entry);
  return found.name && found.description && found.parameters ? result : null;
}

/**
 * A template for how the payload writes a declaration, read from the entries it sends: an
 * entry whose name, description and parameters appear verbatim, which rebuilds every other
 * entry from its declaration. Undefined when no entry does (a converter that changes the
 * schema or the name, such as Anthropic's input schema, strict mode or Claude Code's names).
 */
function templateFrom(
  samples: readonly { readonly entry: unknown; readonly tool: Tool }[],
): ToolConverter | undefined {
  const template = samples.find(
    (sample) => substitute(sample.entry, sample.tool, sample.tool) !== null,
  );
  if (!template) {
    return undefined;
  }
  const rebuildsAll = samples.every(
    (sample) =>
      JSON.stringify(unmarked(substitute(template.entry, template.tool, sample.tool))) ===
      JSON.stringify(unmarked(sample.entry)),
  );
  return rebuildsAll ? (tool) => substitute(template.entry, template.tool, tool) : undefined;
}

/** Pairs of a payload entry and the transcript declaration of the same name. */
function samplesOf(
  entries: readonly unknown[],
  declared: readonly Tool[],
): { entry: unknown; tool: Tool }[] {
  return entries.flatMap((entry) => {
    const name = declaredName(entry);
    const tool = declared.find((candidate) => candidate.name === name);
    return tool ? [{ entry, tool }] : [];
  });
}

/** Every tool entry a payload's pieces send: lists, `additional_tools` items and `tool_addition` blocks. */
function payloadToolEntries(pieces: readonly unknown[]): unknown[] {
  return pieces.flatMap((piece): unknown[] => {
    if (isList(piece)) {
      return piece.filter((entry) => declaredName(entry) !== DEFERRED_PLACEHOLDER);
    }
    if (isRecord(piece) && piece.type === 'additional_tools' && isList(piece.tools)) {
      return [...piece.tools];
    }
    return isRecord(piece) && piece.type === 'tool_addition' && isRecord(piece.tool)
      ? [piece.tool.definition]
      : [];
  });
}

/**
 * The tool entries a payload sent, each with the transcript declaration of its name; a later
 * entry of a name (a redefinition) comes after an earlier one.
 */
export function sentToolEntries(
  tools: PayloadTools | undefined,
  messages: MeasuredRequestState['messages'],
): SentToolEntry[] {
  const current = new Map(getCurrentTools(messages).map((tool) => [tool.name, tool]));
  return payloadToolEntries(tools?.pieces ?? []).flatMap((entry): SentToolEntry[] => {
    const name = declaredName(entry);
    const tool = name === undefined ? undefined : current.get(name);
    return tool
      ? [
          {
            name: tool.name,
            declaration: JSON.stringify(toToolDeclaration(tool)),
            entry: unmarked(entry),
          },
        ]
      : [];
  });
}

/**
 * How the payload writes a declaration to add: the entry it sent for the same declaration
 * before (APIs that keep declarations in place keep it in the payload, and earlier payloads
 * of the session recorded it), else an entry built from a template; null when none exists.
 */
function converterFor(
  entries: readonly unknown[],
  state: MeasuredRequestState,
  declared: readonly Tool[],
): ToolConverter {
  const history = new Map(getDeclaredTools(state.messages).map((tool) => [tool.name, tool]));
  let template: ToolConverter | undefined;
  let templateRead = false;
  return (tool) => {
    const previous = history.get(tool.name);
    const sent = entries.findLast((entry) => declaredName(entry) === tool.name);
    if (previous && sent !== undefined && declarationsEqual(previous, tool)) {
      return unmarked(sent);
    }
    const declaration = JSON.stringify(toToolDeclaration(tool));
    const recorded = state.sentToolEntries?.find(
      (entry) => entry.name === tool.name && entry.declaration === declaration,
    );
    if (recorded) {
      return recorded.entry;
    }
    if (!templateRead) {
      template = templateFrom(samplesOf(entries, declared));
      templateRead = true;
    }
    return template ? template(tool) : null;
  };
}

/** The tool changes of the next request, as the payload counts them. */
interface ToolChanges {
  readonly added: readonly Tool[];
  /** Names removed, redefinitions included (pi-ai's `toolsRemoved`). */
  readonly removed: readonly string[];
}

type ToolDelta = { readonly tokens: number } | { readonly notPredicted: string };

const UNKNOWN_TOOL_FORMAT: ToolDelta = { notPredicted: 'tool declarations (format not known)' };

/** Additions converted, or undefined when one of them cannot be. */
function convertAll(added: readonly Tool[], convert: ToolConverter): unknown[] | undefined {
  const converted = added.map((tool) => convert(tool));
  return converted.every((entry) => entry !== null) ? converted : undefined;
}

/** A replayed tools list (`tools` at the top level): kept entries, then additions, in Pi's order. */
function topLevelDelta(
  state: MeasuredRequestState,
  list: readonly unknown[],
  declared: readonly Tool[],
  changes: ToolChanges,
): ToolDelta {
  const gone = (entry: unknown): boolean => {
    const name = declaredName(entry);
    return name !== undefined && changes.removed.some((removed) => sameName(removed, name));
  };
  const added = convertAll(changes.added, converterFor(list, state, declared));
  if (!added) {
    return UNKNOWN_TOOL_FORMAT;
  }
  const next = [...list.filter((entry) => !gone(entry)), ...added];
  if (next.length === 0) {
    return { notPredicted: 'tool declarations (no tool left)' };
  }
  return { tokens: pieceTokens(next) - pieceTokens(list) };
}

/** Names announced as removed: removals without a redefinition. */
function trueRemovals(changes: ToolChanges): string[] {
  return changes.removed.filter((name) => !changes.added.some((tool) => tool.name === name));
}

/**
 * OpenAI Responses with `additional_tools`: earlier items stay; a removal adds a notice, an
 * addition an incremental notice listing the tools still unavailable and an item.
 */
function responsesDelta(
  state: MeasuredRequestState,
  pieces: readonly unknown[],
  declared: readonly Tool[],
  changes: ToolChanges,
): ToolDelta {
  const role = state.payloadTools?.systemRole;
  if (role === undefined) {
    return UNKNOWN_TOOL_FORMAT;
  }
  const entries = pieces.flatMap((piece) =>
    isRecord(piece) && piece.type === 'additional_tools' && isList(piece.tools) ? piece.tools : [],
  );
  const added = convertAll(changes.added, converterFor(entries, state, declared));
  if (!added) {
    return UNKNOWN_TOOL_FORMAT;
  }
  const notices: unknown[] = [];
  if (added.length > 0) {
    const unavailable = unavailableTools(state);
    for (const tool of changes.added) {
      unavailable.delete(tool.name);
    }
    notices.push({ role, content: incrementalToolsNotice([...unavailable]) });
    notices.push({ type: 'additional_tools', role: 'developer', tools: added });
  }
  const removed = trueRemovals(changes);
  if (removed.length > 0) {
    notices.push({ role, content: toolRemovalNotice(removed) });
  }
  return { tokens: notices.reduce((sum: number, piece) => sum + pieceTokens(piece), 0) };
}

/** Tools announced unavailable and not declared again, after the measured transcript. */
function unavailableTools(state: MeasuredRequestState): Set<string> {
  const hidden = new Set(state.hiddenTools);
  const unavailable = new Set<string>();
  for (const message of state.messages) {
    if (!isSystem(message)) {
      continue;
    }
    const added = (message.toolsAdded ?? [])
      .map((tool) => tool.name)
      .filter((name) => !hidden.has(name));
    for (const name of added) {
      unavailable.delete(name);
    }
    for (const { name } of message.toolsRemoved ?? []) {
      if (!hidden.has(name) && !added.includes(name)) {
        unavailable.add(name);
      }
    }
  }
  return unavailable;
}

/**
 * Anthropic with native tool changes: the top-level list stays; blocks remove and add. pi-ai
 * sends the new system message last and marks its last block as the cache breakpoint, so a
 * tool block the measured request marked loses the marker, and the last new one gets it.
 */
function anthropicDelta(
  state: MeasuredRequestState,
  pieces: readonly unknown[],
  declared: readonly Tool[],
  changes: ToolChanges,
): ToolDelta {
  const unmarking = pieces.reduce(
    (sum: number, piece) =>
      isRecord(piece) && piece[CACHE_CONTROL] !== undefined
        ? sum + pieceTokens(unmarked(piece)) - pieceTokens(piece)
        : sum,
    0,
  );
  const entries = payloadToolEntries(pieces);
  const added = convertAll(changes.added, converterFor(entries, state, declared));
  if (!added) {
    return UNKNOWN_TOOL_FORMAT;
  }
  const names = [...(state.payloadTools?.names ?? [])];
  const blocks = [
    ...trueRemovals(changes).map((name) => ({
      type: 'tool_removal',
      tool: {
        type: 'tool_reference',
        name: names.find((candidate) => sameName(candidate, name)) ?? name,
      },
    })),
    ...added.map((definition) => ({
      type: 'tool_addition',
      tool: { type: 'tool_definition', definition },
    })),
  ];
  const marker = state.payloadTools?.cacheControl;
  const sent =
    marker === undefined
      ? blocks
      : blocks.map((block, index) =>
          index === blocks.length - 1 ? { ...block, [CACHE_CONTROL]: marker } : block,
        );
  return { tokens: unmarking + sent.reduce((sum: number, block) => sum + pieceTokens(block), 0) };
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isSystem(message: { readonly role: string }): message is SystemMessage {
  return message.role === 'system';
}

/** What the next request's tool changes add to the Tools row. */
function toolDelta(
  state: MeasuredRequestState,
  declared: readonly Tool[],
  changes: ToolChanges,
): ToolDelta {
  const pieces = state.payloadTools?.pieces;
  const unchanged = changes.added.length === 0 && changes.removed.length === 0;
  if (!pieces) {
    return unchanged ? { tokens: 0 } : UNKNOWN_TOOL_FORMAT;
  }
  const lists = pieces.filter((piece) => isList(piece));
  if (lists.some((list) => list.some((entry) => declaredName(entry) === DEFERRED_PLACEHOLDER))) {
    return anthropicDelta(state, pieces, declared, changes);
  }
  if (unchanged) {
    return { tokens: 0 };
  }
  if (state.transcriptPayload) {
    // pi-messages sends the transcript: the new system message's two lists.
    const lists = [
      changes.added.map((tool) => toToolDeclaration(tool)),
      changes.removed.map((name) => ({ name })),
    ];
    return {
      tokens: lists.reduce((sum, list) => sum + (list.length > 0 ? pieceTokens(list) : 0), 0),
    };
  }
  if (pieces.some((piece) => isRecord(piece) && piece.type === 'additional_tools')) {
    return responsesDelta(state, pieces, declared, changes);
  }
  const [list] = lists;
  if (pieces.length === 1 && list && list.every((entry) => declaredName(entry) !== undefined)) {
    return topLevelDelta(state, list, declared, changes);
  }
  return UNKNOWN_TOOL_FORMAT;
}

/** The next request's token change against the measured request. */
export function predictNextRequest(
  state: MeasuredRequestState,
  change: NextRequestChange,
): NextRequestPrediction {
  const notPredicted: string[] = [];
  const currentState = getCurrentSystemMessage(state.messages);
  const current = sectionsOf(currentState);
  let patch: Record<string, string | null> | undefined;
  if (change.piSections) {
    const next = nextSections(current, state.piSections, change.piSections);
    notPredicted.push(
      ...next.notPredicted.map((name) => `<${name}> (another extension changes it)`),
    );
    patch = diffSections(current, next.sections);
  } else {
    notPredicted.push("prompt changes (Pi's prompt options were not available)");
  }

  const hidden = new Set(state.hiddenTools);
  const declared = getCurrentTools(state.messages).filter((tool) => !hidden.has(tool.name));
  let tools: ToolDelta;
  if (change.toolsNotPredicted === undefined) {
    const changes = getToolStateChanges(declared, change.declaredTools);
    tools = toolDelta(state, declared, {
      added: changes.toolsAdded,
      removed: changes.toolsRemoved.map((tool) => tool.name),
    });
  } else {
    tools = { notPredicted: change.toolsNotPredicted };
  }
  if ('notPredicted' in tools) {
    notPredicted.push(tools.notPredicted);
  }

  let system = 0;
  if (patch && state.forcedPrompt !== undefined) {
    notPredicted.push('the system prompt (an extension forces it)');
  } else if (patch && state.inPlace) {
    system = estimateTokens(
      renderSystemMessageUpdate({ role: 'system', content: '', sections: patch, timestamp: 0 }),
    );
  } else if (patch) {
    const update: SystemMessage = { role: 'system', content: '', sections: patch, timestamp: 0 };
    const replayed = getCurrentSystemMessage([...state.messages, update]);
    system =
      estimateTokens(replayed ? getSystemMessageText(replayed) : '') -
      estimateTokens(currentState ? getSystemMessageText(currentState) : '');
  }
  return { delta: system + ('tokens' in tools ? tools.tokens : 0), notPredicted };
}

const sameSet = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === new Set(right).size &&
  new Set(left).size === left.length &&
  left.every((name) => right.includes(name));

/**
 * Why the next request's declarations cannot be predicted when a `prepareLoadout` hook is
 * active, or undefined when its result stays. Pi runs the hooks again on every toggle; their
 * hidden set can be read back, their descriptions cannot. Codemode, the hook Pi ships, lists
 * the tools scripts can call, which are the active `direct` tools and every `codemode` or
 * `deferred` tool, so toggling a tool of another exposure keeps its result. The hook is seen
 * by a declaration whose description differs from the registered one, or a hidden set.
 */
function loadoutRecomputed(
  current: ReadonlyMap<string, Tool>,
  measuredHidden: readonly string[],
  next: LiveTools,
  nextHidden: readonly string[],
): string | undefined {
  const registered = new Map(next.registered.map((tool) => [tool.name, tool]));
  const owners = [...current.values()]
    .filter((tool) => {
      const own = registered.get(tool.name);
      return own !== undefined && own.description !== tool.description;
    })
    .map((tool) => tool.name);
  if (owners.length === 0 && measuredHidden.length === 0 && nextHidden.length === 0) {
    return undefined;
  }
  const before = new Set([...current.keys(), ...measuredHidden]);
  const after = new Set(next.live);
  const toggled = [
    ...[...before].filter((name) => !after.has(name)),
    ...[...after].filter((name) => !before.has(name)),
  ];
  const direct = toggled.some((name) => (registered.get(name)?.exposure ?? 'direct') === 'direct');
  if (!direct && sameSet(measuredHidden, nextHidden)) {
    return undefined;
  }
  const by = owners.length > 0 ? owners.join(', ') : 'a prepareLoadout hook';
  return `tool declarations (tool loadout is recomputed by ${by})`;
}

/**
 * The overlay's next-request estimate for a measured request: Pi's prompt rendered from the
 * request's options with Pi's live tools, hidden set and the given skill list, and the live
 * tools declared as the session last declared them.
 */
export function nextRequestPredictor(
  snapshot: RequestSnapshot,
  measured: {
    readonly options: SystemPromptOptions | undefined;
    readonly piSections: Readonly<Record<string, string>>;
    readonly hiddenTools: readonly string[];
  },
  readTools: () => LiveTools,
): (skills: readonly PromptSkill[]) => NextRequestPrediction {
  const state: MeasuredRequestState = {
    messages: snapshot.messages,
    forcedPrompt: snapshot.forcedPrompt,
    inPlace: snapshot.model.inPlaceSystemMessages,
    piSections: measured.piSections,
    payloadTools: snapshot.payload?.tools,
    transcriptPayload: snapshot.payload?.texts?.transcript === true,
    hiddenTools: measured.hiddenTools,
    sentToolEntries: snapshot.sentToolEntries ?? [],
  };
  const measuredHidden = new Set(measured.hiddenTools);
  const current = new Map(
    getCurrentTools(snapshot.messages)
      .filter((tool) => !measuredHidden.has(tool.name))
      .map((tool) => [tool.name, tool]),
  );
  // The latest declaration of each tool the session declared: Pi declares a tool turned on
  // again as `toToolDeclaration` of the same definition.
  const history = new Map(getDeclaredTools(snapshot.messages).map((tool) => [tool.name, tool]));
  return (skills) => {
    const next = readTools();
    const nextHidden = next.hidden ?? measured.hiddenTools;
    const declaredTools: Tool[] = [];
    const neverDeclared: string[] = [];
    for (const name of next.live.filter((entry) => !nextHidden.includes(entry))) {
      const tool = current.get(name) ?? history.get(name);
      if (tool) {
        declaredTools.push(tool);
      } else {
        neverDeclared.push(name);
      }
    }
    const toolsNotPredicted =
      loadoutRecomputed(current, measured.hiddenTools, next, nextHidden) ??
      (neverDeclared.length > 0
        ? `tool declarations (${neverDeclared.join(', ')} ${neverDeclared.length === 1 ? 'was' : 'were'} not declared before in this session)`
        : undefined);
    const { options } = measured;
    return predictNextRequest(state, {
      piSections:
        options &&
        renderPiSections({
          ...options,
          skills: [...skills],
          selectedTools: [...next.live],
          hiddenTools: [...nextHidden],
        }),
      declaredTools,
      ...(toolsNotPredicted === undefined ? {} : { toolsNotPredicted }),
    });
  };
}
