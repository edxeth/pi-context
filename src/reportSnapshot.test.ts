import type { SystemMessage } from '@earendil-works/pi-ai';
// Pi's own prompt state comes from a real in-memory SessionManager holding the system
// message Pi persisted; the request transcript is what a context_with_system handler
// before pi-token-burden turned it into.
import { SessionManager } from '@earendil-works/pi-coding-agent';

import { estimateTokens } from './parser.js';
import { readPayloadTexts, readPayloadTools } from './readPayloadTexts.js';
import { reportSnapshot } from './reportSnapshot.js';
import type { RequestSnapshot } from './types.js';

const PI_STATE: SystemMessage = {
  role: 'system',
  content: '',
  sections: {
    preamble: 'You are pi.',
    docs: '<docs>\nRead the docs.\n</docs>',
    cwd: '<cwd>\n/repo\n</cwd>',
  },
  timestamp: 0,
};

const PAYLOAD = {
  system: [{ type: 'text', text: 'You are pi.\n\n<cwd>\n/repo\n</cwd>' }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'user', content: 'extension message' },
  ],
};

describe('reportSnapshot', () => {
  it("measures the request against Pi's persisted state at the request's leaf", () => {
    const session = SessionManager.inMemory('/repo');
    session.appendMessage(PI_STATE);
    session.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
      timestamp: 1,
    });
    // A before_agent_start message: Pi's own conversation, persisted before the request.
    session.appendMessage({
      role: 'custom',
      customType: 'note',
      content: 'extension message',
      display: false,
      timestamp: 2,
    });
    const leafId = session.getLeafId();
    // A later entry on the branch does not change what the request was measured against.
    session.appendMessage({
      ...PI_STATE,
      sections: { note: '<note>\nlater\n</note>' },
      timestamp: 5,
    });

    const withoutDocs = Object.fromEntries(
      Object.entries(PI_STATE.sections ?? {}).filter(([name]) => name !== 'docs'),
    );
    const snapshot: RequestSnapshot = {
      takenAt: 0,
      // The recorder keeps system messages whole and the others by role.
      messages: [{ ...PI_STATE, sections: withoutDocs }, { role: 'user' }, { role: 'custom' }],
      leafId,
      forcedPrompt: undefined,
      hiddenTools: [],
      blockImages: false,
      activeTools: [],
      model: { inPlaceSystemMessages: false },
      skillInvocation: new Map(),
      payload: {
        texts: readPayloadTexts(PAYLOAD),
        tools: readPayloadTools(PAYLOAD),
      },
    };

    const { report, conversationTokens } = reportSnapshot(snapshot, session.getEntries());

    expect(report.extensions.children?.map((child) => child.label)).toStrictEqual([
      'Removed <docs>',
    ]);
    expect(conversationTokens).toBe(estimateTokens('hello') + estimateTokens('extension message'));
  });
});
