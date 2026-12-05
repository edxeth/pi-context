// Requirement (verifier D, review F2): the next-request estimate is the system text Pi sends
// next, from Pi's real renderer and section diff, whether the model replays the prompt or
// keeps it in place, with stable extension sections in the prompt.
import {
  getCurrentSystemMessage,
  getSystemMessageText,
  renderSystemMessageUpdate,
  toToolDeclaration,
} from '@earendil-works/pi-ai';
import type { Api, Model, SystemMessage, Tool } from '@earendil-works/pi-ai';
import { getModel, stream } from '@earendil-works/pi-ai/compat';
import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import fc from 'fast-check';

import {
  buildSystemPromptSections,
  diffSystemPromptSections,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { nextRequestPredictor, predictNextRequest, sentToolEntries } from './next-request.js';
import { estimateTokens } from './parser.js';
import { renderPiSections } from './pi-prompt-sections.js';
import { readPayloadTexts, readPayloadTools } from './read-payload-texts.js';
import type { RequestSnapshot, SystemPromptOptions } from './types.js';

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

// Tool declarations as Pi sends them (shapes of the live payloads of review F4): Pi's built-in
// tools carry json_schema constrained sampling, codemode a grammar and a description its
// prepareLoadout hook rewrites; extension tools such as ask_user carry neither.
const JSON_SCHEMA = { type: 'json_schema', strict: 'prefer' } as const;
const READ: Tool = {
  name: 'read',
  description: 'Read the contents of a file. '.repeat(8),
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  constrainedSampling: JSON_SCHEMA,
};
const BASH: Tool = {
  name: 'bash',
  description: 'Execute a bash command in the current working directory.',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' } },
    required: ['command'],
  },
  constrainedSampling: JSON_SCHEMA,
};
const GREP: Tool = {
  name: 'grep',
  description: 'Search file contents for a pattern.',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string' } },
    required: ['pattern'],
  },
  constrainedSampling: JSON_SCHEMA,
};
const CODEMODE: Tool = {
  name: 'codemode',
  description: `Run JavaScript that calls other tools.\n\nNested tools:\n\n### \`read\`\n${READ.description}`,
  parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  constrainedSampling: { type: 'grammar', variants: { openai_lark: 'start: /(.|\\n)+/' } },
};
const ASK: Tool = {
  name: 'ask_user',
  description: 'Ask the user a question and wait for the answer. '.repeat(6),
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } },
    },
    required: ['question'],
  },
};
const KILL: Tool = {
  name: 'subagent_kill',
  description: 'Stop a running background subagent by id or display name.',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
};

/** A tool as `pi.getAllTools()` lists it: no constrained sampling, the registered description. */
function registered(
  tool: Tool,
  exposure: string,
  description = tool.description,
): { name: string; description: string; parameters: Tool['parameters']; exposure: string } {
  return { name: tool.name, description, parameters: tool.parameters, exposure };
}

const APIS: [string, Model<Api>][] = [
  ['OpenAI Responses', getModel('openai', 'gpt-6-luna')],
  ['Anthropic', getModel('anthropic', 'claude-opus-5-5')],
  ['Chat Completions', getModel('zai', 'glm-5.3-flash')],
];

/** The payload pi-ai's real serializer builds for these messages; nothing is sent. */
async function payloadOf(model: Model<Api>, messages: readonly unknown[]): Promise<unknown> {
  let payload: unknown;
  const events = stream({ ...model, baseUrl: 'http://127.0.0.1:9' }, fromAny({ messages }), {
    apiKey: 'test',
    onPayload: (value: unknown) => {
      payload = value;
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

/** Tokens of every value the payload sends to declare tools, as the Tools row counts them. */
const toolTokens = (payload: unknown): number =>
  (readPayloadTools(payload)?.pieces ?? []).reduce(
    (sum: number, piece) => sum + estimateTokens(JSON.stringify(piece)),
    0,
  );

type Transcript = (SystemMessage | { role: 'user'; content: unknown; timestamp: number })[];

const userMessage = (text: string, timestamp: number) => ({
  role: 'user' as const,
  content: [{ type: 'text', text }],
  timestamp,
});

/** Pi's run after the user's changes: the tool changes on a system message, then the message. */
function nextRun(messages: Transcript, change: Partial<SystemMessage>): Transcript {
  const stamp = messages.length;
  return [
    ...messages,
    { role: 'system', content: '', ...change, timestamp: stamp },
    userMessage('next', stamp + 1),
  ];
}

interface Setup {
  readonly model: Model<Api>;
  readonly options: SystemPromptOptions;
  readonly messages: Transcript;
  readonly hidden: readonly string[];
  /** An earlier request of the session, whose payload the recorder kept the entries of. */
  readonly earlier?: Transcript;
}

/** The overlay's predictor for the request these messages make, with Pi's live tool state. */
async function predictorFor(
  setup: Setup,
  live: () => { live: string[]; hidden: string[]; registered: ReturnType<typeof registered>[] },
) {
  const payload = await payloadOf(setup.model, setup.messages);
  const earlier = setup.earlier;
  const snapshot = fromPartial<RequestSnapshot>({
    sentToolEntries: earlier
      ? sentToolEntries(readPayloadTools(await payloadOf(setup.model, earlier)), earlier)
      : [],
    messages: setup.messages,
    forcedPrompt: undefined,
    model: {
      inPlaceSystemMessages: Object.entries(setup.model.compat ?? {}).some(
        ([key, value]) => key === 'supportsMidConvoSystemMessages' && value === true,
      ),
    },
    payload: { texts: readPayloadTexts(payload), tools: readPayloadTools(payload) },
  });
  return {
    payload,
    predict: nextRequestPredictor(
      snapshot,
      {
        options: setup.options,
        piSections: renderPiSections(setup.options),
        hiddenTools: setup.hidden,
      },
      live,
    ),
  };
}

/** The user's setup in the live checks: codemode "only" hides the direct tools it can call. */
function codemodeSetup(model: Model<Api>): Setup {
  // Pi's own preamble lists the declared tools with a snippet in <tools>.
  const options: SystemPromptOptions = {
    cwd: '/repo',
    selectedTools: ['codemode', 'ask_user', 'subagent_kill', 'read'],
    hiddenTools: ['read'],
    toolSnippets: { codemode: 'Run scripts', read: 'Read files', grep: 'Search files' },
    skills: [],
  };
  const head: SystemMessage = {
    role: 'system',
    content: '',
    sections: renderPiSections(options),
    toolsAdded: [CODEMODE, ASK, KILL].map((tool) => toToolDeclaration(tool)),
    timestamp: 0,
  };
  return { model, options, messages: [head, userMessage('one', 1)], hidden: ['read'] };
}

const CODEMODE_REGISTRY = [
  registered(CODEMODE, 'model-only', 'Run JavaScript that calls other tools.'),
  registered(ASK, 'model-only'),
  registered(KILL, 'model-only'),
  registered(READ, 'direct'),
  registered(GREP, 'direct'),
];

describe.each(APIS)('nextRequestPredictor with real tool declarations (%s)', (_api, model) => {
  // Review F4 / verifier item 5: nothing changed predicts nothing, also with codemode's grammar
  // and its rewritten description.
  it('predicts no change when the tools stay as they are', async () => {
    const setup = codemodeSetup(model);
    const { predict } = await predictorFor(setup, () => ({
      live: ['codemode', 'ask_user', 'subagent_kill', 'read'],
      hidden: ['read'],
      registered: CODEMODE_REGISTRY,
    }));
    expect(predict([])).toStrictEqual({ delta: 0, notPredicted: [] });
  });

  // Review F4, live D1: a tool codemode does not call (model-only) turned off, codemode kept.
  it('predicts turning off a tool codemode does not call as pi-ai sends it', async () => {
    const setup = codemodeSetup(model);
    const { payload, predict } = await predictorFor(setup, () => ({
      live: ['codemode', 'subagent_kill', 'read'],
      hidden: ['read'],
      registered: CODEMODE_REGISTRY,
    }));
    const next = await payloadOf(
      model,
      nextRun(setup.messages, { toolsRemoved: [{ name: 'ask_user' }] }),
    );
    expect(predict([])).toStrictEqual({
      delta: toolTokens(next) - toolTokens(payload),
      notPredicted: [],
    });
  });

  // Review F4 (c), live D2: a built-in tool turned on again is declared as the session declared
  // it before, with its constrained sampling, which pi.getAllTools() does not show.
  it('predicts a built-in tool turned on again from its earlier declaration', async () => {
    const options: SystemPromptOptions = {
      cwd: '/repo',
      customPrompt: 'You are helpful.',
      selectedTools: ['read'],
      skills: [],
    };
    const messages: Transcript = [
      {
        role: 'system',
        content: '',
        sections: renderPiSections(options),
        toolsAdded: [READ, BASH].map((tool) => toToolDeclaration(tool)),
        timestamp: 0,
      },
      userMessage('one', 1),
      { role: 'system', content: '', toolsRemoved: [{ name: 'bash' }], timestamp: 2 },
      userMessage('two', 3),
    ];
    const { payload, predict } = await predictorFor(
      { model, options, messages, hidden: [], earlier: messages.slice(0, 2) },
      () => ({
        live: ['read', 'bash'],
        hidden: [],
        registered: [registered(READ, 'direct'), registered(BASH, 'direct')],
      }),
    );
    const next = await payloadOf(
      model,
      nextRun(messages, { toolsAdded: [toToolDeclaration(BASH)] }),
    );
    expect(predict([])).toStrictEqual({
      delta: toolTokens(next) - toolTokens(payload),
      notPredicted: [],
    });
  });

  // Review F4 (c): a tool the session never declared may carry fields pi.getAllTools() does
  // not show (constrained sampling), so its declaration is named, not guessed.
  it('names a tool never declared in the session instead of guessing its declaration', async () => {
    const options: SystemPromptOptions = { cwd: '/repo', selectedTools: ['read'], skills: [] };
    const messages: Transcript = [
      {
        role: 'system',
        content: '',
        sections: renderPiSections(options),
        toolsAdded: [toToolDeclaration(READ)],
        timestamp: 0,
      },
      userMessage('one', 1),
    ];
    const { predict } = await predictorFor({ model, options, messages, hidden: [] }, () => ({
      live: ['read', 'grep'],
      hidden: [],
      registered: [registered(READ, 'direct'), registered(GREP, 'direct')],
    }));
    expect(predict([]).notPredicted).toStrictEqual([
      'tool declarations (grep was not declared before in this session)',
    ]);
  });

  // Review F5: Pi runs codemode's prepareLoadout again on every toggle. In "only" mode a direct
  // tool turned on is hidden (Pi's rebuilt options say so) and codemode is declared again with
  // a description the extension cannot compute: the tool part is named, the prompt follows
  // Pi's new hidden set.
  it('names the tool part when codemode recomputes the loadout for a direct tool', async () => {
    const setup = codemodeSetup(model);
    const { predict } = await predictorFor(setup, () => ({
      live: ['codemode', 'ask_user', 'subagent_kill', 'read', 'grep'],
      hidden: ['read', 'grep'],
      registered: CODEMODE_REGISTRY,
    }));
    expect(predict([])).toStrictEqual({
      delta: 0,
      notPredicted: ['tool declarations (tool loadout is recomputed by codemode)'],
    });
  });
});

// Review F9: the incremental Responses notice lists the tools still unavailable.
it('lists the tools still unavailable when a removed tool comes back (OpenAI Responses)', async () => {
  const model = getModel('openai', 'gpt-6-luna');
  const options: SystemPromptOptions = {
    cwd: '/repo',
    customPrompt: 'You are helpful.',
    selectedTools: ['ask_user', 'subagent_kill', 'codemode'],
    skills: [],
  };
  const messages: Transcript = [
    {
      role: 'system',
      content: '',
      sections: renderPiSections(options),
      toolsAdded: [ASK, KILL, CODEMODE].map((tool) => toToolDeclaration(tool)),
      timestamp: 0,
    },
    userMessage('one', 1),
    { role: 'system', content: '', toolsRemoved: [{ name: 'ask_user' }], timestamp: 2 },
    userMessage('two', 3),
    { role: 'system', content: '', toolsRemoved: [{ name: 'subagent_kill' }], timestamp: 4 },
    userMessage('three', 5),
  ];
  const { payload, predict } = await predictorFor({ model, options, messages, hidden: [] }, () => ({
    live: ['codemode', 'ask_user'],
    hidden: [],
    registered: [
      registered(ASK, 'model-only'),
      registered(KILL, 'model-only'),
      registered(CODEMODE, 'model-only'),
    ],
  }));
  const next = await payloadOf(model, nextRun(messages, { toolsAdded: [toToolDeclaration(ASK)] }));
  expect(JSON.stringify(next)).toContain('Still unavailable: subagent_kill.');
  expect(predict([])).toStrictEqual({
    delta: toolTokens(next) - toolTokens(payload),
    notPredicted: [],
  });
});
