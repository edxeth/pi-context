// Requirement (verifier D, review F2): the next-request estimate is the system text Pi sends
// next, from Pi's real renderer and section diff, whether the model replays the prompt or
// keeps it in place, with stable extension sections in the prompt.
import {
  getCurrentSystemMessage,
  getSystemMessageText,
  renderSystemMessageUpdate,
} from '@earendil-works/pi-ai';
import type { SystemMessage } from '@earendil-works/pi-ai';
import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';
import fc from 'fast-check';

import {
  buildSystemPromptSections,
  diffSystemPromptSections,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { predictNextRequest } from './next-request.js';
import { estimateTokens } from './parser.js';

const skill = (name: string, hidden: boolean) => ({
  name,
  description: `Use ${name}.`,
  filePath: `/skills/${name}/SKILL.md`,
  baseDir: `/skills/${name}`,
  sourceInfo: {
    path: `/skills/${name}/SKILL.md`,
    source: 'local',
    scope: 'user' as const,
    origin: 'top-level' as const,
  },
  disableModelInvocation: hidden,
});

const optionsArb: fc.Arbitrary<BuildSystemPromptOptions> = fc.record({
  cwd: fc.constant('/repo'),
  selectedTools: fc.subarray(['read', 'bash', 'edit']),
  toolSnippets: fc.constant({
    read: 'Read file contents',
    bash: 'Execute bash commands',
    edit: 'Edit files',
  }),
  toolGuidelines: fc.constant({ edit: ['Edit with care'] }),
  skills: fc
    .tuple(fc.boolean(), fc.boolean())
    .map(([a, b]) => [skill('alpha', a), skill('beta', b)]),
});
/** Sections another extension sets on every run: an added tag and a replaced <docs>. */
const extensionArb = fc.dictionary(
  fc.constantFrom('reply_style', 'docs'),
  fc.constantFrom('<x>Mode.</x>', 'Short docs.'),
  { maxKeys: 2 },
);

describe('predictNextRequest', () => {
  it("equals the system text change of Pi's next request", () => {
    fc.assert(
      fc.property(
        optionsArb,
        optionsArb,
        extensionArb,
        fc.boolean(),
        (now, next, extension, inPlace) => {
          const head: SystemMessage = {
            role: 'system',
            content: '',
            sections: buildSystemPromptSections({ ...now, sections: extension }),
            timestamp: 0,
          };
          const messages = [head, { role: 'user' }];
          const current = getCurrentSystemMessage(messages);
          const patch = diffSystemPromptSections(
            current?.sections ?? {},
            buildSystemPromptSections({ ...next, sections: extension }),
          );
          const update: SystemMessage = {
            role: 'system',
            content: '',
            sections: patch ?? {},
            timestamp: 1,
          };
          const replayed = getCurrentSystemMessage([...messages, update]);
          const expected = !patch
            ? 0
            : inPlace
              ? estimateTokens(renderSystemMessageUpdate(update))
              : estimateTokens(replayed ? getSystemMessageText(replayed) : '') -
                estimateTokens(current ? getSystemMessageText(current) : '');

          const prediction = predictNextRequest(
            {
              messages,
              forcedPrompt: undefined,
              inPlace,
              piSections: buildSystemPromptSections(now),
              payloadTools: undefined,
              transcriptPayload: false,
              hiddenTools: [],
            },
            { piSections: buildSystemPromptSections(next), declaredTools: [] },
          );
          expect(prediction).toStrictEqual({ delta: expected, notPredicted: [] });
        },
      ),
    );
  });

  it('names a section another extension changes when Pi changes it too', () => {
    const now = { cwd: '/repo', selectedTools: ['read'], skills: [skill('alpha', false)] };
    const next = { ...now, skills: [skill('alpha', true)] };
    const edited = { ...buildSystemPromptSections(now), skills: '<skills>\nEdited.\n</skills>' };
    const prediction = predictNextRequest(
      {
        messages: [{ role: 'system', content: '', sections: edited, timestamp: 0 }],
        forcedPrompt: undefined,
        inPlace: true,
        piSections: buildSystemPromptSections(now),
        payloadTools: undefined,
        transcriptPayload: false,
        hiddenTools: [],
      },
      { piSections: buildSystemPromptSections(next), declaredTools: [] },
    );
    expect(prediction).toStrictEqual({
      delta: 0,
      notPredicted: ['<skills> (another extension changes it)'],
    });
  });
});
