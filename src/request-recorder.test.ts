import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';
import fc from 'fast-check';

import { readPayloadTexts } from './readPayloadTexts.js';
import { RequestRecorder } from './request-recorder.js';

const MESSAGES = [{ role: 'user' as const, content: 'hi', timestamp: 1 }];
/** Pi's active tools at each request, in Pi's order. */
const ACTIVE_TOOLS = ['read'];

function requestContext(model: unknown = { api: 'anthropic-messages', provider: 'anthropic' }) {
  return { model, sessionManager: { getLeafId: () => 'leaf-1' } };
}

function runOptions(): BuildSystemPromptOptions {
  return { cwd: '/repo', selectedTools: ['read'], hiddenTools: [], sections: {}, skills: [] };
}

function payload(name: string) {
  return { system: name, messages: [{ role: 'user', content: `${name} message` }] };
}

function assistant(input: number) {
  return { role: 'assistant', usage: { input, output: 5, cacheRead: 10, cacheWrite: 1 } };
}

describe('RequestRecorder', () => {
  it('has no snapshot before the first request', () => {
    expect(new RequestRecorder().latest()).toBeUndefined();
  });

  // Pi shares one options object among all before_agent_start handlers: edits by
  // handlers that run after pi-token-burden's are still in the snapshot. Pi's converter
  // replaces images when blockImages is set, which decides Pi's own conversation.
  it('takes a forced prompt that later handlers set on the run options, and blockImages', () => {
    const recorder = new RequestRecorder();
    const options = runOptions();
    recorder.recordRun(options);
    options.sections = { reply_style: 'Use pills.' };
    options.forceSystemPrompt = 'Forced.';
    options.hiddenTools = ['secret'];

    recorder.recordRequest(
      MESSAGES,
      requestContext(),
      { images: { blockImages: true } },
      ACTIVE_TOOLS,
    );

    expect(recorder.latest()).toMatchObject({
      // Conversation messages are kept by role only: the session holds them.
      messages: [{ role: 'user' }],
      leafId: 'leaf-1',
      forcedPrompt: 'Forced.',
      hiddenTools: ['secret'],
      blockImages: true,
      activeTools: ['read'],
      model: { api: 'anthropic-messages', provider: 'anthropic', inPlaceSystemMessages: false },
    });
  });

  // A retry of the request (Anthropic and Bedrock strict tools) calls before_provider_request
  // again before the response: the last payload wins. Requests after the response, such as
  // compaction, never mix in.
  it('pairs the last payload before the response and the reported input with the request', () => {
    const recorder = new RequestRecorder();
    recorder.recordPayload(payload('before'));
    recorder.recordRun(runOptions());
    recorder.recordRequest(MESSAGES, requestContext(), {}, ACTIVE_TOOLS);
    recorder.recordPayload(payload('first'));
    recorder.recordPayload(payload('retry'));
    recorder.recordMessageEnd({ role: 'user', content: 'x' });
    recorder.recordMessageEnd(assistant(100));
    recorder.recordPayload(payload('compaction'));
    recorder.recordMessageEnd(assistant(999));

    expect(recorder.latest()?.payload?.texts).toStrictEqual(readPayloadTexts(payload('retry')));
    expect(recorder.latest()?.reportedInput).toStrictEqual({
      input: 100,
      cacheRead: 10,
      cacheWrite: 1,
    });
  });

  it('marks APIs that keep system messages in place, never Google or Bedrock', () => {
    const recorder = new RequestRecorder();
    const inPlace = { supportsMidConvoSystemMessages: true };
    recorder.recordRequest(
      MESSAGES,
      requestContext({ api: 'anthropic-messages', compat: inPlace }),
      {},
      ACTIVE_TOOLS,
    );
    expect(recorder.latest()?.model.inPlaceSystemMessages).toBe(true);
    recorder.recordRequest(
      MESSAGES,
      requestContext({ api: 'google-generative-ai', compat: inPlace }),
      {},
      ACTIVE_TOOLS,
    );
    expect(recorder.latest()?.model.inPlaceSystemMessages).toBe(false);
  });

  it('forgets the last request when a new session starts', () => {
    const recorder = new RequestRecorder();
    recorder.recordRequest(MESSAGES, requestContext(), {}, ACTIVE_TOOLS);
    recorder.reset();
    recorder.recordPayload({ late: true });

    expect(recorder.latest()).toBeUndefined();
  });
});

describe('RequestRecorder snapshot', () => {
  // F1: the snapshot holds a measurement of the payload, not the object: a handler that
  // keeps the payload and changes it after the request was sent changes nothing, and no
  // image data stays in memory.
  it('keeps a copy of the payload measurement, and no image data', () => {
    const recorder = new RequestRecorder();
    recorder.recordRequest(MESSAGES, requestContext(), {}, ACTIVE_TOOLS);
    const image = 'IMAGEDATA'.repeat(1000);
    const sent = {
      system: 'Base.',
      tools: [{ name: 'read', input_schema: { type: 'object' } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { data: image } },
            { type: 'text', text: 'hi' },
          ],
        },
      ],
    };
    recorder.recordPayload(sent);
    sent.system = 'AFTER SEND';
    sent.tools[0]!.name = 'renamed';
    sent.messages[0]!.content.push({ type: 'text', text: 'late' });

    const snapshot = recorder.latest();
    expect(snapshot?.payload?.texts).toStrictEqual({ system: ['Base.'], conversation: ['hi'] });
    expect(JSON.stringify(snapshot?.payload?.tools?.pieces)).toContain('"read"');
    expect(JSON.stringify(snapshot)).not.toContain('IMAGEDATA');
  });

  // F1: the transcript's system messages are copied too.
  it('copies the system messages of the transcript', () => {
    const recorder = new RequestRecorder();
    const system = {
      role: 'system' as const,
      content: '',
      sections: { preamble: 'Base.' },
      timestamp: 0,
    };
    recorder.recordRequest([system, ...MESSAGES], requestContext(), {}, ACTIVE_TOOLS);
    system.sections.preamble = 'Changed later.';
    expect(recorder.latest()?.messages[0]).toMatchObject({ sections: { preamble: 'Base.' } });
  });

  // Requirement (F1 retries): whatever the order of hooks, the snapshot holds the last
  // payload recorded between its request and the request's reported response.
  it('holds the last payload between the request and its response', () => {
    type Step =
      | { kind: 'request' }
      | { kind: 'payload'; name: string }
      | { kind: 'response' }
      | { kind: 'reset' };
    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ kind: 'request' as const }),
      fc.record({ kind: fc.constant('payload' as const), name: fc.constantFrom('a', 'b', 'c') }),
      fc.constant({ kind: 'response' as const }),
      fc.constant({ kind: 'reset' as const }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
        const recorder = new RequestRecorder();
        let model: { taken: boolean; open: boolean; payload?: string } = {
          taken: false,
          open: false,
        };
        for (const entry of steps) {
          if (entry.kind === 'request') {
            recorder.recordRequest(MESSAGES, requestContext(), {}, ACTIVE_TOOLS);
            model = { taken: true, open: true };
          } else if (entry.kind === 'payload') {
            recorder.recordPayload(payload(entry.name));
            if (model.open) {
              model = { ...model, payload: entry.name };
            }
          } else if (entry.kind === 'response') {
            recorder.recordMessageEnd(assistant(1));
            model = { ...model, open: false };
          } else {
            recorder.reset();
            model = { taken: false, open: false };
          }
        }
        const snapshot = recorder.latest();
        expect(snapshot !== undefined).toBe(model.taken);
        expect(snapshot?.payload?.texts).toStrictEqual(
          model.payload === undefined ? undefined : readPayloadTexts(payload(model.payload)),
        );
      }),
    );
  });
});
