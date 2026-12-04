import type { Api, Context, Model } from '@earendil-works/pi-ai';
// Oracle: real payloads. pi-ai's own provider serializers build them from one transcript;
// onPayload captures each payload and stops the request before it is sent.
import { getModel, stream } from '@earendil-works/pi-ai/compat';

import { readPayloadTexts } from './readPayloadTexts.js';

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

async function payloadFor(model: Model<Api>): Promise<unknown> {
  let payload: unknown;
  const events = stream({ ...model, baseUrl: 'http://127.0.0.1:9' }, CONTEXT, {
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

  it('reads nothing from a payload without a known message list', () => {
    expect(readPayloadTexts({ model: 'm', context: { messages: [] } })).toBeUndefined();
    expect(readPayloadTexts('text')).toBeUndefined();
  });
});
