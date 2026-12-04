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
 */

import type { PayloadTexts, PayloadTools } from './types.js';
import { isRecord } from './utils.js';

const SYSTEM_ROLES = new Set(['system', 'developer']);
const CONVERSATION_ROLES = new Set(['user', 'tool']);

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
 * has none of the known message lists (for example the `pi-messages` API, which sends
 * the transcript itself, or a custom provider's own shape).
 */
export function readPayloadTexts(payload: unknown): PayloadTexts | undefined {
  if (!isRecord(payload)) {
    return undefined;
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
      system.push(...textsIn(message));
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
function declaredName(item: unknown): string | undefined {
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
 * `additional_tools` and tool-search items). Undefined for a payload without a known
 * message list, like `readPayloadTexts`.
 */
export function readPayloadTools(payload: unknown): PayloadTools | undefined {
  if (!isRecord(payload)) {
    return undefined;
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
  return { names: new Set(pieces.flatMap((piece) => declaredNames(piece))), pieces };
}
