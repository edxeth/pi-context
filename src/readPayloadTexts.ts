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

import type { PayloadTexts } from './types.js';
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
