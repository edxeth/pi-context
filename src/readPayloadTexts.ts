/**
 * Read the text of a provider request payload, as `before_provider_request` hands it
 * over. Pi serializes one transcript into a different shape per API (pi-ai's
 * `api/*.js`); this reads the shapes of the built-in APIs:
 *   - a top-level system field: `system` (Anthropic, Bedrock), `instructions`
 *     (OpenAI Responses), `systemInstruction` or `config.systemInstruction` (Google);
 *   - a message list: `messages` (Anthropic, OpenAI Chat Completions, Mistral,
 *     Bedrock), `input` (OpenAI Responses), `contents` (Google). Entries whose role is
 *     `system` or `developer` hold system text, as do Anthropic's mid-conversation
 *     system entries; `user` and `tool` entries, and role-less items such as
 *     `function_call_output`, hold conversation text.
 * Text is read from `text` fields and from string `content`, `parts` and `output`
 * values, never from tool arguments or schemas. Assistant entries are skipped: providers
 * re-encode them (thinking, signatures), so their text is no evidence of an edit.
 *
 * The `pi-messages` API sends Pi's transcript itself, `{ model, context: { messages } }`:
 * its system text is the transcript's current prompt, its conversation the text of user
 * and tool-result messages, and its tools the system messages' tool changes.
 *
 * OpenAI Responses sends Pi's tool-history notices as developer messages (pi-ai's
 * `renderIncrementalToolsNotice` and `renderToolRemovalNotice`, not exported); they are
 * read as tool declarations, not as system text.
 */

import { getCurrentSystemMessage, getSystemMessageText } from '@earendil-works/pi-ai';

import type { PayloadTexts, PayloadTools } from './types.js';
import { isRecord } from './utils.js';

const SYSTEM_ROLES = new Set(['system', 'developer']);
const CONVERSATION_ROLES = new Set(['user', 'tool', 'toolResult']);

/** pi-ai 1.8 `renderIncrementalToolsNotice`: always a message of its own. */
const INCREMENTAL_TOOLS_NOTICE = 'This is an incremental tools update.';
/** pi-ai 1.8 `renderToolRemovalNotice`: alone, or after a system update and a blank line. */
const TOOL_REMOVAL_NOTICE = 'The following tools are no longer available. Do not call them:\n';

/** A system or developer text split into its system part and Pi's tool notices. */
function splitToolNotices(text: string): { system: string; notices: string[] } {
  if (text.startsWith(INCREMENTAL_TOOLS_NOTICE)) {
    return { system: '', notices: [text] };
  }
  const at = text.indexOf(TOOL_REMOVAL_NOTICE);
  if (at === 0) {
    return { system: '', notices: [text] };
  }
  if (at > 0 && text.slice(at - 2, at) === '\n\n') {
    return { system: text.slice(0, at - 2), notices: [text.slice(at)] };
  }
  return { system: text, notices: [] };
}

/** Text leaves of a payload value: `text` fields and string `content`, `parts`, `output`. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (isList(value)) {
    return value.flatMap((item) => textsIn(item));
  }
  if (!isRecord(value)) {
    return [];
  }
  if (typeof value.text === 'string') {
    return [value.text];
  }
  return [value.content, value.parts, value.output].flatMap((item) =>
    item === undefined ? [] : textsIn(item),
  );
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** One message of a transcript payload. */
type TranscriptEntry = Readonly<Record<string, unknown>> & { readonly role: string };

function hasRole(value: unknown): value is TranscriptEntry {
  return isRecord(value) && typeof value.role === 'string';
}

/** The transcript of a `pi-messages` payload: `context.messages`. */
function transcriptOf(payload: Record<string, unknown>): TranscriptEntry[] | undefined {
  const { context } = payload;
  if (!isRecord(context) || !isList(context.messages)) {
    return undefined;
  }
  return context.messages.filter((message) => hasRole(message));
}

function transcriptTexts(
  context: Record<string, unknown>,
  messages: readonly TranscriptEntry[],
): PayloadTexts {
  const current = getCurrentSystemMessage(messages);
  const system = [
    ...(typeof context.systemPrompt === 'string' ? [context.systemPrompt] : []),
    ...(current ? [getSystemMessageText(current)] : []),
  ];
  const conversation = messages.flatMap((message) =>
    CONVERSATION_ROLES.has(message.role) ? textsIn(message.content) : [],
  );
  return {
    system: system.filter((text) => text.length > 0),
    conversation: conversation.filter((text) => text.trim().length > 0),
    transcript: true,
  };
}

function transcriptTools(messages: readonly TranscriptEntry[]): PayloadTools {
  const pieces: unknown[] = [];
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'system') {
      continue;
    }
    for (const key of ['toolsAdded', 'toolsRemoved']) {
      const value = message[key];
      if (isList(value) && value.length > 0) {
        pieces.push(value);
        if (key === 'toolsAdded') {
          for (const name of declaredNames(value)) {
            names.add(name);
          }
        }
      }
    }
  }
  return { names, pieces };
}

function messageList(payload: Record<string, unknown>): readonly unknown[] | undefined {
  for (const key of ['messages', 'input', 'contents']) {
    const value = payload[key];
    if (isList(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * The system and conversation text of a provider payload. Undefined when the payload
 * has none of the known message lists (for example a custom provider's own shape).
 */
export function readPayloadTexts(payload: unknown): PayloadTexts | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const transcript = transcriptOf(payload);
  if (transcript && isRecord(payload.context)) {
    return transcriptTexts(payload.context, transcript);
  }
  const messages = messageList(payload);
  if (!messages) {
    return undefined;
  }
  const config = isRecord(payload.config) ? payload.config : {};
  const system = [
    payload.system,
    payload.instructions,
    payload.systemInstruction,
    config.systemInstruction,
  ].flatMap((value) => (value === undefined ? [] : textsIn(value)));
  const conversation: string[] = [];
  for (const message of messages) {
    if (!isRecord(message)) {
      continue;
    }
    const role = message.role;
    if (typeof role === 'string' && SYSTEM_ROLES.has(role)) {
      system.push(...textsIn(message).map((text) => splitToolNotices(text).system));
    } else if (role === undefined || (typeof role === 'string' && CONVERSATION_ROLES.has(role))) {
      conversation.push(...textsIn(message));
    }
  }
  return {
    system: system.filter((text) => text.length > 0),
    conversation: conversation.filter((text) => text.trim().length > 0),
  };
}

/** The name of one tool declaration in any built-in API's shape; undefined for framing. */
export function declaredName(item: unknown): string | undefined {
  if (!isRecord(item)) {
    return undefined;
  }
  if (typeof item.name === 'string') {
    return item.name;
  }
  for (const key of ['function', 'toolSpec', 'definition', 'tool']) {
    const name = declaredName(item[key]);
    if (name !== undefined) {
      return name;
    }
  }
  return undefined;
}

/** Names a tool-carrying value declares: list items, Google's functionDeclarations, a block's tool. */
function declaredNames(value: unknown): string[] {
  if (isList(value)) {
    return value.flatMap((item) => declaredNames(item));
  }
  if (!isRecord(value)) {
    return [];
  }
  if (isList(value.functionDeclarations)) {
    return declaredNames(value.functionDeclarations);
  }
  if (isList(value.tools)) {
    return declaredNames(value.tools);
  }
  const name = declaredName(value);
  return name === undefined ? [] : [name];
}

/** Message-list entries and content blocks that carry tool declarations or tool changes. */
function conversationToolPieces(entry: unknown): unknown[] {
  if (!isRecord(entry)) {
    return [];
  }
  if (typeof entry.role === 'string' && SYSTEM_ROLES.has(entry.role)) {
    const notices = textsIn(entry).flatMap((text) => splitToolNotices(text).notices);
    if (notices.length > 0) {
      return notices.map((content) => ({ role: entry.role, content }));
    }
  }
  if (
    isList(entry.tools) ||
    entry.type === 'tool_search_call' ||
    entry.type === 'tool_addition' ||
    entry.type === 'tool_removal'
  ) {
    return [entry];
  }
  return isList(entry.content)
    ? entry.content.flatMap((block) => conversationToolPieces(block))
    : [];
}

/**
 * The tool declarations a provider payload sends: the top-level tool field (`tools`,
 * `config.tools` for Google, `toolConfig` for Bedrock) and, for APIs that change tools
 * mid-conversation, each tool block in the message list (Anthropic `tool_addition` and
 * `tool_removal`, OpenAI Chat Completions system `tools` messages, OpenAI Responses
 * `additional_tools` and tool-search items, and Pi's tool notices). Undefined for a payload
 * without a known message list, like `readPayloadTexts`.
 */
export function readPayloadTools(payload: unknown): PayloadTools | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const transcript = transcriptOf(payload);
  if (transcript) {
    return transcriptTools(transcript);
  }
  const messages = messageList(payload);
  if (!messages) {
    return undefined;
  }
  const config = isRecord(payload.config) ? payload.config : {};
  const pieces: unknown[] = [payload.tools, config.tools, payload.toolConfig].filter(
    (value) => value !== undefined,
  );
  pieces.push(...messages.flatMap((entry) => conversationToolPieces(entry)));
  const systemRole = messages.find(
    (entry): entry is Record<string, unknown> & { role: string } =>
      isRecord(entry) &&
      entry.type === undefined &&
      typeof entry.role === 'string' &&
      SYSTEM_ROLES.has(entry.role),
  )?.role;
  // Anthropic marks the last block of the conversation as a cache breakpoint; a tool block
  // there carries the marker in this request only.
  const cacheControl = messages
    .flatMap((entry) => (isRecord(entry) && isList(entry.content) ? entry.content : []))
    .findLast((block) => isRecord(block) && block.cache_control !== undefined);
  return {
    names: new Set(pieces.flatMap((piece) => declaredNames(piece))),
    pieces,
    ...(systemRole === undefined ? {} : { systemRole }),
    ...(isRecord(cacheControl) ? { cacheControl: cacheControl.cache_control } : {}),
  };
}
