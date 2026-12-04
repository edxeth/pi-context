/**
 * Resolve a Request Snapshot for the report: Pi's own prompt state from the session,
 * the conversation text Pi sends, and the payload's text. Runs when the report opens.
 */

import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { Message } from '@earendil-works/pi-ai';
import { buildSessionProjection, convertToLlm } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

import { estimateTokens } from './parser.js';
import { readPayloadTexts } from './readPayloadTexts.js';
import { buildRequestReport } from './request-report.js';
import type { RequestReport, RequestSnapshot } from './types.js';

/** A request, measured: its Budget Sections and its conversation estimate. */
interface SnapshotReport {
  readonly report: RequestReport;
  /** Estimated tokens (o200k) of the conversation the request carries, for the usage cross-check. */
  readonly conversationTokens: number;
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

/** Measure a snapshot. `entries` are the session's entries, which hold Pi's own prompt state. */
export function reportSnapshot(
  snapshot: RequestSnapshot,
  entries: SessionEntry[] | undefined,
): SnapshotReport {
  const piState = entries
    ? getCurrentSystemMessage(buildSessionProjection(entries, snapshot.leafId).messages)
    : undefined;
  const conversation = convertToLlm(
    snapshot.messages.filter((message) => message.role !== 'system'),
  );
  const report = buildRequestReport({
    piState,
    requestMessages: snapshot.messages,
    forcedPrompt: snapshot.forcedPrompt,
    extensionSectionNames: snapshot.extensionSectionNames,
    hiddenTools: snapshot.hiddenTools,
    inPlaceSystemMessages: snapshot.model.inPlaceSystemMessages,
    payload: snapshot.payload === undefined ? undefined : readPayloadTexts(snapshot.payload),
    conversationTexts: conversation.flatMap((message) => messageTexts(message)),
  });
  return {
    report,
    conversationTokens: conversation.reduce(
      (sum, message) => sum + estimateTokens(estimatedText(message)),
      0,
    ),
  };
}
