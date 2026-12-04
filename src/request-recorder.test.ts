import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';

import { RequestRecorder } from './request-recorder.js';

const MESSAGES = [{ role: 'user' as const, content: 'hi', timestamp: 1 }];

function requestContext(model: unknown = { api: 'anthropic-messages', provider: 'anthropic' }) {
  return { model, sessionManager: { getLeafId: () => 'leaf-1' } };
}

function runOptions(): BuildSystemPromptOptions {
  return { cwd: '/repo', selectedTools: ['read'], hiddenTools: [], sections: {}, skills: [] };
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

    recorder.recordRequest(MESSAGES, requestContext(), { images: { blockImages: true } });

    expect(recorder.latest()).toMatchObject({
      messages: MESSAGES,
      leafId: 'leaf-1',
      forcedPrompt: 'Forced.',
      hiddenTools: ['secret'],
      blockImages: true,
      model: { api: 'anthropic-messages', provider: 'anthropic', inPlaceSystemMessages: false },
    });
  });

  it('pairs the payload and the reported input with the request just taken, once', () => {
    const recorder = new RequestRecorder();
    recorder.recordPayload({ before: true });
    recorder.recordRun(runOptions());
    recorder.recordRequest(MESSAGES, requestContext(), {});
    recorder.recordPayload({ request: 1 });
    recorder.recordPayload({ compaction: true });
    recorder.recordMessageEnd({ role: 'user', content: 'x' });
    recorder.recordMessageEnd(assistant(100));
    recorder.recordMessageEnd(assistant(999));

    expect(recorder.latest()?.payload).toStrictEqual({ request: 1 });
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
    );
    expect(recorder.latest()?.model.inPlaceSystemMessages).toBe(true);
    recorder.recordRequest(
      MESSAGES,
      requestContext({ api: 'google-generative-ai', compat: inPlace }),
      {},
    );
    expect(recorder.latest()?.model.inPlaceSystemMessages).toBe(false);
  });

  it('forgets the last request when a new session starts', () => {
    const recorder = new RequestRecorder();
    recorder.recordRequest(MESSAGES, requestContext(), {});
    recorder.reset();
    recorder.recordPayload({ late: true });

    expect(recorder.latest()).toBeUndefined();
  });
});
