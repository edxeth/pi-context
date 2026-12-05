/**
 * Resolve a Request Snapshot for the report: Pi's own prompt for the request, rendered
 * from the request's copy of Pi's base prompt options with the request's tool loadout and
 * Manual/Enabled map; Pi's own conversation from the session, as Pi's converter sends it;
 * and the payload's measured text and tools. Nothing here reads state that changed after
 * the request, so the report of one request stays the same however often it opens.
 */

import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import type { Message, SystemMessage } from '@earendil-works/pi-ai';
import { buildSessionProjection, convertToLlm } from '@earendil-works/pi-coding-agent';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

import { estimateTokens } from './parser.js';
import { renderPiSections } from './pi-prompt-sections.js';
import {
  buildRequestReport,
  headIndex,
  piHeadSections,
  requestToolState,
  unseparableSections,
} from './request-report.js';
import { withSkillInvocation } from './skill-invocation-override.js';
import type { RequestReport, RequestSnapshot, SystemPromptOptions } from './types.js';

/** A request, measured: its Budget Sections and its conversation estimate. */
interface SnapshotReport {
  readonly report: RequestReport;
  /**
   * Estimated tokens (o200k) of Pi's own conversation the request carries, for the usage
   * cross-check: without the text extensions added, which the Extensions row counts.
   */
  readonly conversationTokens: number;
  /** Pi's prompt options for the request: the base options with the request's loadout. */
  readonly options: SystemPromptOptions | undefined;
  /** Pi's own sections for the request's loadout: the current rendering, not the head's. */
  readonly piSections: Readonly<Record<string, string>>;
  /** Tools whose declarations the request left out. */
  readonly hiddenTools: readonly string[];
  /** True when the request's declared tools are inferred: its payload could not be read. */
  readonly toolsInferred: boolean;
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

/** The text of an assistant message, as an estimate of what it sends. */
function assistantText(message: Message): string {
  if (message.role !== 'assistant') {
    return '';
  }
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

/**
 * Measure a snapshot. `entries` are the session's entries, which hold Pi's own
 * conversation; Pi's base prompt options are the snapshot's copy, with the snapshot's
 * Manual/Enabled map applied.
 */
export function reportSnapshot(snapshot: RequestSnapshot, entries: SessionEntry[]): SnapshotReport {
  const payload = snapshot.payload?.texts;
  const payloadTools = snapshot.payload?.tools;
  const tools = requestToolState(
    snapshot.messages,
    snapshot.activeTools,
    payloadTools,
    snapshot.hiddenTools,
  );
  const projected = buildSessionProjection(entries, snapshot.leafId).messages;
  const base = snapshot.baseOptions;
  const options = base && {
    ...base,
    skills: withSkillInvocation(base.skills ?? [], snapshot.skillInvocation),
    selectedTools: tools.selected,
    hiddenTools: tools.hidden,
  };
  // Without Pi's base options, Pi's own prompt is the state Pi persisted for the request.
  const piSections = options
    ? renderPiSections(options)
    : Object.fromEntries(
        Object.entries(getCurrentSystemMessage(projected)?.sections ?? {}).flatMap(
          ([name, text]): [string, string][] => (text ? [[name, text]] : []),
        ),
      );
  const conversation = projected.filter((message) => message.role !== 'system');
  // An in-place request keeps the head Pi saved first: Pi's own sections for it are the
  // current ones except those a patch, saved or sent, changed since. The head is the first
  // system message, also when messages saved before Pi's first run come before it.
  const keepsHead = snapshot.forcedPrompt === undefined && snapshot.model.inPlaceSystemMessages;
  const saved = projected.filter((message): message is SystemMessage => message.role === 'system');
  const savedHead = saved[0];
  const requestHead = headIndex(snapshot.messages);
  const sent = snapshot.messages.filter(
    (message, index): message is SystemMessage =>
      requestHead !== -1 && index > requestHead && message.role === 'system',
  );
  const patches = [...saved.slice(1), ...sent];
  const report = buildRequestReport({
    piSections: keepsHead ? piHeadSections(piSections, savedHead, patches) : piSections,
    ...(keepsHead && savedHead
      ? { unseparableSections: unseparableSections(piSections, patches) }
      : {}),
    requestMessages: snapshot.messages,
    forcedPrompt: snapshot.forcedPrompt,
    hiddenTools: tools.hidden,
    inPlaceSystemMessages: snapshot.model.inPlaceSystemMessages,
    payload,
    ...(payloadTools ? { payloadTools } : {}),
    piConversation: piConversationTexts(conversation, snapshot.blockImages),
  });
  const assistantTokens = convertToLlm(conversation).reduce(
    (sum, message) => sum + estimateTokens(assistantText(message)),
    0,
  );
  return {
    report,
    conversationTokens: report.piConversationSent.reduce(
      (sum, text) => sum + estimateTokens(text),
      assistantTokens,
    ),
    options,
    piSections,
    hiddenTools: tools.hidden,
    toolsInferred: tools.inferred,
  };
}
