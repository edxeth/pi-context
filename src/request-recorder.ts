/**
 * Keep a Request Snapshot of the last model request. Pi records no final request, so
 * pi-token-burden takes it from its own hooks as late as they run:
 *   - `before_agent_start`: a reference to the run's prompt options. Every
 *     `before_agent_start` handler edits this one object, so by the first request it holds
 *     the forced prompt of every handler, also those that run after pi-token-burden's.
 *     The Manual/Enabled map pi-token-burden applies to the run is copied here.
 *   - `context_with_system`: the request transcript, after the `context` handlers and the
 *     `context_with_system` handlers that load before pi-token-burden, and Pi's base prompt
 *     options when they can be read. Pi projects a forced prompt and hides `prepareLoadout`
 *     declarations after this point; both are applied from the run's options.
 *   - `before_provider_request`: the provider payload, after the payload handlers that load
 *     before pi-token-burden. Anthropic and Bedrock call it again when they retry a rejected
 *     strict-tool request, so each call until the request's response replaces the last:
 *     the payload sent last wins. Compaction and other requests after the response never
 *     mix in.
 *   - `message_end` of the request's assistant message: the provider's reported input.
 * Handlers that load after pi-token-burden run later on each hook. Their transcript
 * changes reach the payload; their payload changes do not reach the snapshot, and Pi
 * exposes neither the final payload nor which extensions register these handlers, so the
 * report says so.
 *
 * The snapshot is immutable and bounded: it copies the system messages, the base options
 * and the payload's measurement (its texts and tool declarations) when they are recorded,
 * and keeps no object a handler could change after the request was sent, no conversation
 * messages (the session holds them) and no image data.
 */

import type {
  BuildSystemPromptOptions,
  ContextWithSystemEvent,
} from '@earendil-works/pi-coding-agent';

import { sentToolEntries } from './next-request.js';
import { readPayloadTexts, readPayloadTools } from './readPayloadTexts.js';
import type {
  CapturedPayload,
  ReportedInput,
  RequestSnapshot,
  SentToolEntry,
  SnapshotModel,
  SystemPromptOptions,
} from './types.js';
import { isRecord } from './utils.js';

/** APIs whose providers always collapse system messages into one leading prompt. */
const COLLAPSING_API_PATTERN = /google|bedrock/;

/** What the recorder reads from a hook's context. */
interface RequestContext {
  readonly model: unknown;
  readonly sessionManager: { getLeafId(): string | null };
}

/** Pi's settings as `pi.getSettings()` returns them, read for `images.blockImages`. */
function blocksImages(settings: unknown): boolean {
  return isRecord(settings) && isRecord(settings.images) && settings.images.blockImages === true;
}

function snapshotModel(model: unknown): SnapshotModel {
  if (!isRecord(model)) {
    return { inPlaceSystemMessages: false };
  }
  const api = typeof model.api === 'string' ? model.api : undefined;
  const compat = isRecord(model.compat) ? model.compat : {};
  return {
    api,
    provider: typeof model.provider === 'string' ? model.provider : undefined,
    contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : undefined,
    inPlaceSystemMessages:
      compat.supportsMidConvoSystemMessages === true &&
      !(api !== undefined && COLLAPSING_API_PATTERN.test(api)),
  };
}

function reportedInput(message: unknown): ReportedInput | undefined {
  if (!isRecord(message) || message.role !== 'assistant' || !isRecord(message.usage)) {
    return undefined;
  }
  const { input, cacheRead, cacheWrite } = message.usage;
  if (
    typeof input !== 'number' ||
    typeof cacheRead !== 'number' ||
    typeof cacheWrite !== 'number'
  ) {
    return undefined;
  }
  return { input, cacheRead, cacheWrite };
}

/** The transcript, copied: system messages whole, other messages by role only. */
function copyTranscript(messages: ContextWithSystemEvent['messages']): RequestSnapshot['messages'] {
  return messages.map((message) =>
    message.role === 'system' ? structuredClone(message) : { role: message.role },
  );
}

/** A payload's measurement, copied: its texts are strings, its tool declarations cloned. */
function capturePayload(payload: unknown): CapturedPayload {
  const tools = readPayloadTools(payload);
  return {
    texts: readPayloadTexts(payload),
    tools: tools && { ...structuredClone(tools), names: new Set(tools.names) },
  };
}

/** Records the last model request from pi-token-burden's hooks. */
export class RequestRecorder {
  private runOptions: BuildSystemPromptOptions | undefined;
  private runSkillInvocation: ReadonlyMap<string, boolean> = new Map();
  private snapshot: RequestSnapshot | undefined;
  private awaitingResponse = false;
  /**
   * The latest payload entry of each tool name, for the model in `entriesModel`: how that
   * model's payloads write a declaration the last payload may no longer hold.
   */
  private readonly sentEntries = new Map<string, SentToolEntry>();
  private entriesModel: string | undefined;
  /** The last base options seen and their copy: Pi replaces the object when they change. */
  private baseCopy:
    | { readonly source: SystemPromptOptions; readonly copy: SystemPromptOptions }
    | undefined;

  /**
   * `before_agent_start`: keep the run's prompt options object, which later handlers edit
   * too, and a copy of the Manual/Enabled map pi-token-burden applies to the run.
   */
  recordRun(
    options: BuildSystemPromptOptions,
    skillInvocation: ReadonlyMap<string, boolean> = new Map(),
  ): void {
    this.runOptions = options;
    this.runSkillInvocation = new Map(skillInvocation);
  }

  /**
   * `context_with_system`: take the request transcript, the run's prompt state, Pi's
   * active tools (`pi.getActiveTools()`) and Pi's base prompt options, when they can be
   * read now.
   */
  recordRequest(
    messages: ContextWithSystemEvent['messages'],
    ctx: RequestContext,
    settings: unknown,
    activeTools: readonly string[],
    baseOptions?: SystemPromptOptions,
  ): void {
    const options = this.runOptions;
    const base = baseOptions && this.copyBase(baseOptions);
    const model = isRecord(ctx.model)
      ? JSON.stringify([ctx.model.api, ctx.model.provider, ctx.model.id])
      : undefined;
    if (model !== this.entriesModel) {
      this.sentEntries.clear();
      this.entriesModel = model;
    }
    this.snapshot = {
      takenAt: Date.now(),
      messages: copyTranscript(messages),
      leafId: ctx.sessionManager.getLeafId(),
      forcedPrompt: options?.forceSystemPrompt,
      hiddenTools: [...(options?.hiddenTools ?? [])],
      blockImages: blocksImages(settings),
      activeTools: [...activeTools],
      model: snapshotModel(ctx.model),
      ...(base ? { baseOptions: base } : {}),
      skillInvocation: this.runSkillInvocation,
    };
    this.awaitingResponse = true;
  }

  /**
   * `before_provider_request`: measure the payload of the request just taken. A retry of
   * the request calls it again before the response: the last payload wins.
   */
  recordPayload(payload: unknown): void {
    if (!this.snapshot || !this.awaitingResponse) {
      return;
    }
    const captured = capturePayload(payload);
    for (const entry of sentToolEntries(captured.tools, this.snapshot.messages)) {
      this.sentEntries.set(entry.name, entry);
    }
    this.snapshot = {
      ...this.snapshot,
      payload: captured,
      sentToolEntries: [...this.sentEntries.values()],
    };
  }

  /** `message_end`: attach the provider's reported input from the request's response. */
  recordMessageEnd(message: unknown): void {
    if (!this.snapshot || !this.awaitingResponse) {
      return;
    }
    const input = reportedInput(message);
    if (!input) {
      return;
    }
    this.snapshot = { ...this.snapshot, reportedInput: input };
    this.awaitingResponse = false;
  }

  /**
   * The report opens on a snapshot taken without Pi's base options (pi-token-burden could
   * not read them at the request): freeze the current ones into it, once.
   */
  attachBaseOptions(baseOptions: SystemPromptOptions): void {
    if (this.snapshot && !this.snapshot.baseOptions) {
      this.snapshot = { ...this.snapshot, baseOptions: this.copyBase(baseOptions) };
    }
  }

  /** A new session: nothing recorded applies to it. */
  reset(): void {
    this.runOptions = undefined;
    this.runSkillInvocation = new Map();
    this.snapshot = undefined;
    this.awaitingResponse = false;
    this.baseCopy = undefined;
    this.sentEntries.clear();
    this.entriesModel = undefined;
  }

  /** The last request, or undefined before the first one in this session. */
  latest(): RequestSnapshot | undefined {
    return this.snapshot;
  }

  private copyBase(source: SystemPromptOptions): SystemPromptOptions {
    if (this.baseCopy?.source !== source) {
      this.baseCopy = { source, copy: structuredClone(source) };
    }
    return this.baseCopy.copy;
  }
}
