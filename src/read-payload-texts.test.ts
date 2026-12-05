import type { Api, Context, Model } from '@earendil-works/pi-ai';
// Oracle: real payloads. pi-ai's own provider serializers build them from one transcript;
// onPayload captures each payload and stops the request before it is sent.
import { getModel, stream } from '@earendil-works/pi-ai/compat';

import { readPayloadTexts, readPayloadTools } from './read-payload-texts.js';
import { isRecord } from './utils.js';

const PROMPT = 'You are pi.\n\n<cwd>\n/repo\n</cwd>';

const CONTEXT: Context = {
  messages: [
    {
      role: 'system',
      content: '',
      sections: { preamble: 'You are pi.', cwd: '<cwd>\n/repo\n</cwd>' },
      toolsAdded: [
        { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
      ],
      timestamp: 0,
    },
    { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading.' },
        { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a' } },
      ],
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 2,
    },
    {
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'read',
      content: [{ type: 'text', text: 'file body' }],
      isError: false,
      timestamp: 3,
    },
  ],
};

async function payloadFor(model: Model<Api>, context: Context = CONTEXT): Promise<unknown> {
  let payload: unknown;
  const events = stream({ ...model, baseUrl: 'http://127.0.0.1:9' }, context, {
    apiKey: 'test',
    onPayload: (params: unknown) => {
      payload = params;
      throw new Error('captured');
    },
  });
  for await (const event of events) {
    if (event.type === 'error' || event.type === 'done') {
      break;
    }
  }
  return payload;
}

describe('readPayloadTexts', () => {
  const openai = getModel('openai', 'gpt-5');
  const completions: Model<Api> = { ...openai, api: 'openai-completions' };
  const models: [string, Model<Api>][] = [
    ['anthropic-messages', getModel('anthropic', 'claude-opus-5-5')],
    ['openai-responses', openai],
    ['openai-completions', completions],
    ['google-generative-ai', getModel('google', 'gemini-2.5-pro')],
    ['mistral-conversations', getModel('mistral', 'mistral-large-latest')],
  ];
  it.each(models)(
    'reads system and conversation text of a %s payload, never assistant text',
    async (_api, entry) => {
      const texts = readPayloadTexts(await payloadFor(entry));

      expect(texts?.system).toStrictEqual([PROMPT]);
      expect(texts?.conversation.filter((text) => text !== 'file body')).toStrictEqual(['hello']);
      expect(texts?.conversation).not.toContain('Reading.');
    },
  );

  it.each(models)('reads the tools a %s payload declares', async (_api, entry) => {
    const tools = readPayloadTools(await payloadFor(entry));

    expect([...(tools?.names ?? [])].map((name) => name.toLowerCase())).toContain('read');
    expect(JSON.stringify(tools?.pieces)).toContain('"read"');
  });

  // Tools added mid-conversation are declared in the message list: OpenAI Responses
  // additional_tools items and Chat Completions system tools messages.
  it.each([
    [
      'openai-responses',
      openai,
      { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    ],
    [
      'openai-completions',
      completions,
      { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
    ],
  ] as const)('reads tools a %s payload adds in the conversation', async (_api, entry, compat) => {
    const grep = {
      name: 'grep',
      description: 'Search files.',
      parameters: { type: 'object', properties: {} },
    };
    const context: Context = {
      messages: [
        ...CONTEXT.messages.slice(0, 2),
        { role: 'system', content: '', toolsAdded: [grep], timestamp: 4 },
        { role: 'user', content: [{ type: 'text', text: 'next' }], timestamp: 5 },
      ],
    };
    const payload = await payloadFor({ ...entry, compat: { ...entry.compat, ...compat } }, context);
    const tools = readPayloadTools(payload);

    expect([...(tools?.names ?? [])]).toStrictEqual(expect.arrayContaining(['read', 'grep']));
    const topLevel = isRecord(payload) ? payload.tools : undefined;
    const inConversation = (tools?.pieces ?? []).filter(
      (piece) => piece !== topLevel && JSON.stringify(piece).includes('"grep"'),
    );
    expect(inConversation).not.toHaveLength(0);
  });

  it('reads nothing from a payload without a known message list', () => {
    expect(readPayloadTexts({ model: 'm', prompt: 'hello' })).toBeUndefined();
    expect(readPayloadTools({ model: 'm', prompt: 'hello' })).toBeUndefined();
    expect(readPayloadTexts('text')).toBeUndefined();
  });

  // The pi-messages API sends Pi's transcript itself under context.messages.
  it("reads a pi-messages payload: the transcript's prompt, conversation and tool changes", () => {
    const read = { name: 'read', description: 'Read', parameters: {} };
    const payload = {
      model: 'm',
      context: {
        messages: [
          {
            role: 'system',
            content: '',
            sections: { preamble: 'Base.' },
            toolsAdded: [read],
            timestamp: 0,
          },
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
          { role: 'toolResult', content: [{ type: 'text', text: 'output' }] },
          { role: 'system', content: '', toolsRemoved: [{ name: 'read' }], timestamp: 2 },
        ],
      },
      options: {},
    };
    expect(readPayloadTexts(payload)).toStrictEqual({
      system: ['Base.'],
      conversation: ['hello', 'output'],
      transcript: true,
    });
    expect(readPayloadTools(payload)).toStrictEqual({
      names: new Set(['read']),
      pieces: [[read], [{ name: 'read' }]],
    });
  });
});
