/**
 * Keep a Request Snapshot of the last model request. Pi records no final request, so
 * pi-token-burden takes it from its own hooks as late as they run:
 *   - `before_agent_start`: a reference to the run's prompt options. Every
 *     `before_agent_start` handler edits this one object, so by the first request it holds
 *     the forced prompt of every handler, also those that run after pi-token-burden's.
 *     Pi's own prompt is rendered from Pi's base options when the report opens.
 *   - `context_with_system`: the request transcript, after the `context` handlers and the
 *     `context_with_system` handlers that load before pi-token-burden. Pi projects a forced
 *     prompt and hides `prepareLoadout` declarations after this point; both are applied
 *     from the run's options.
 *   - `before_provider_request`: the provider payload, after the payload handlers that load
 *     before pi-token-burden. Paired only with the transcript just taken, so compaction or
 *     other side requests never mix in.
 *   - `message_end` of the request's assistant message: the provider's reported input.
 * Handlers that load after pi-token-burden run later on each hook. Their transcript
 * changes reach the payload; their payload changes reach the snapshot only when made in
 * place, because the payload is read when the report opens. A payload a later handler
 * returns instead is never seen, and Pi exposes neither the final payload nor which
 * extensions register these handlers, so the report says so. Only references and a few
 * small copies are kept per request: the report computes when it opens.
 */

import type {
  BuildSystemPromptOptions,
  ContextWithSystemEvent,
} from '@earendil-works/pi-coding-agent';

import type { ReportedInput, RequestSnapshot, SnapshotModel } from './types.js';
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

/** Records the last model request from pi-token-burden's hooks. */
export class RequestRecorder {
  private runOptions: BuildSystemPromptOptions | undefined;
  private snapshot: RequestSnapshot | undefined;
  private awaitingPayload = false;
  private awaitingResponse = false;

  /** `before_agent_start`: keep the run's prompt options object, which later handlers edit too. */
  recordRun(options: BuildSystemPromptOptions): void {
    this.runOptions = options;
  }

  /** `context_with_system`: take the request transcript and the run's prompt state. */
  recordRequest(
    messages: ContextWithSystemEvent['messages'],
    ctx: RequestContext,
    settings: unknown,
  ): void {
    const options = this.runOptions;
    this.snapshot = {
      takenAt: Date.now(),
      messages,
      leafId: ctx.sessionManager.getLeafId(),
      forcedPrompt: options?.forceSystemPrompt,
      hiddenTools: [...(options?.hiddenTools ?? [])],
      blockImages: blocksImages(settings),
      model: snapshotModel(ctx.model),
    };
    this.awaitingPayload = true;
    this.awaitingResponse = true;
  }

  /** `before_provider_request`: attach the payload of the request just taken. */
  recordPayload(payload: unknown): void {
    if (!this.snapshot || !this.awaitingPayload) {
      return;
    }
    this.snapshot = { ...this.snapshot, payload };
    this.awaitingPayload = false;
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

  /** A new session: nothing recorded applies to it. */
  reset(): void {
    this.runOptions = undefined;
    this.snapshot = undefined;
    this.awaitingPayload = false;
    this.awaitingResponse = false;
  }

  /** The last request, or undefined before the first one in this session. */
  latest(): RequestSnapshot | undefined {
    return this.snapshot;
  }
}
