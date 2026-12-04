/**
 * Resolve a Request Snapshot for the report: Pi's own prompt for the request, rendered
 * from Pi's base prompt options with the request's tool loadout; Pi's own conversation
 * from the session, as Pi's converter sends it; and the payload's text and tools. Runs
 * when the report opens, so payload edits later handlers make in place are included.
 */

import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { Message } from '@earendil-works/pi-ai';
import { buildSessionProjection, convertToLlm } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

import { estimateTokens } from './parser.js';
import { renderPiSections } from './pi-prompt-sections.js';
import { readPayloadTexts, readPayloadTools } from './readPayloadTexts.js';
import { buildRequestReport, requestToolState } from './request-report.js';
import type { RequestReport, RequestSnapshot, SystemPromptOptions } from './types.js';

/** A request, measured: its Budget Sections and its conversation estimate. */
interface SnapshotReport {
  readonly report: RequestReport;
  /** Estimated tokens (o200k) of the conversation the request carries, for the usage cross-check. */
  readonly conversationTokens: number;
  /** Pi's prompt options for the request: the base options with the request's loadout. */
  readonly options: SystemPromptOptions | undefined;
}

/** Pi's placeholder for an image when `images.blockImages` is set. */
const BLOCKED_IMAGE = 'Image reading is disabled.';

/**
 * The texts of Pi's own conversation as Pi's converter sends them: `convertToLlm`, and with
 * `blockImages` each image of a user or tool result replaced by Pi's placeholder text,
 * consecutive placeholders once (sdk.js).
 */
function piConversationTexts(
  messages: Parameters<typeof convertToLlm>[0],
  blockImages: boolean,
): string[] {
  return convertToLlm(messages).flatMap((message) => {
    if (message.role === 'assistant') {
      return [];
    }
    if (typeof message.content === 'string') {
      return [message.content];
    }
    const texts: string[] = [];
    for (const block of message.content) {
      const text = block.type === 'text' ? block.text : blockImages ? BLOCKED_IMAGE : undefined;
      if (text !== undefined && !(text === BLOCKED_IMAGE && texts.at(-1) === BLOCKED_IMAGE)) {
        texts.push(text);
      }
    }
    return texts;
  });
}

/** The texts of a user or tool-result message, block by block. */
function messageTexts(message: Message): string[] {
  if (message.role === 'user' || message.role === 'toolResult') {
    const { content } = message;
    if (typeof content === 'string') {
      return [content];
    }
    return content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
  }
  return [];
}

/** Everything a message sends the model that can be estimated as text. */
function estimatedText(message: Message): string {
  if (message.role === 'assistant') {
    return message.content
      .map((block) => {
        if (block.type === 'text') {
          return block.text;
        }
        if (block.type === 'thinking') {
          return block.thinking;
        }
        return `${block.name} ${JSON.stringify(block.arguments)}`;
      })
      .join('\n');
  }
  return messageTexts(message).join('\n');
}

/**
 * Measure a snapshot. `entries` are the session's entries, which hold Pi's own
 * conversation; `base` is Pi's base prompt options (`ctx.getSystemPromptOptions()`), which
 * no `before_agent_start` handler edits, with the report's skill invocation applied.
 */
export function reportSnapshot(
  snapshot: RequestSnapshot,
  entries: SessionEntry[] | undefined,
  base: SystemPromptOptions | undefined,
): SnapshotReport {
  const payload = snapshot.payload === undefined ? undefined : readPayloadTexts(snapshot.payload);
  const payloadTools =
    snapshot.payload === undefined ? undefined : readPayloadTools(snapshot.payload);
  const tools = requestToolState(snapshot.messages, payloadTools, snapshot.hiddenTools);
  const projected = entries
    ? buildSessionProjection(entries, snapshot.leafId).messages
    : snapshot.messages;
  const options = base && { ...base, selectedTools: tools.selected, hiddenTools: tools.hidden };
  // Without Pi's base options, Pi's own prompt is the state Pi persisted for the request.
  const piSections = options
    ? renderPiSections(options)
    : Object.fromEntries(
        Object.entries(getCurrentSystemMessage(projected)?.sections ?? {}).flatMap(
          ([name, text]): [string, string][] => (text ? [[name, text]] : []),
        ),
      );
  const piConversation = piConversationTexts(
    projected.filter((message) => message.role !== 'system'),
    snapshot.blockImages,
  );
  const report = buildRequestReport({
    piSections,
    requestMessages: snapshot.messages,
    forcedPrompt: snapshot.forcedPrompt,
    hiddenTools: tools.hidden,
    inPlaceSystemMessages: snapshot.model.inPlaceSystemMessages,
    payload,
    ...(payloadTools ? { payloadTools } : {}),
    piConversation,
  });
  const conversation = convertToLlm(
    snapshot.messages.filter((message) => message.role !== 'system'),
  );
  return {
    report,
    conversationTokens: conversation.reduce(
      (sum, message) => sum + estimateTokens(estimatedText(message)),
      0,
    ),
    options,
  };
}
