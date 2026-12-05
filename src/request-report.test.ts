// Extensions Budget Section of a captured request.
//
// Oracles: Pi's own renderer (buildSystemPromptSections, imported from Pi's internal
// dist path as parser-tagged.test.ts does) builds Pi's prompt state, and pi-ai's
// getSystemMessageText renders the request's prompt. Expected token counts are the
// o200k counts of those independently rendered texts.
import { getSystemMessageText, renderSystemMessageUpdate } from '@earendil-works/pi-ai';
import type { SystemMessage, Tool } from '@earendil-works/pi-ai';
import type { BuildSystemPromptOptions, Skill } from '@earendil-works/pi-coding-agent';
import fc from 'fast-check';

import {
  buildSystemPrompt,
  buildSystemPromptSections,
  diffSystemPromptSections,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { estimateTokens, parseSystemPrompt } from './parser.js';
import {
  addExtensionsRow,
  alignConversation,
  buildRequestReport,
  piHeadSections,
} from './request-report.js';
import type { PayloadTexts, PromptSection, RequestReportInput } from './types.js';

function skill(name: string): Skill {
  return {
    name,
    description: `Use ${name} for tasks.`,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: {
      path: `/skills/${name}/SKILL.md`,
      source: 'local',
      scope: 'user',
      origin: 'top-level',
    },
    disableModelInvocation: false,
  };
}

const OPTIONS: BuildSystemPromptOptions = {
  cwd: '/repo',
  selectedTools: ['read', 'bash'],
  toolSnippets: { read: 'Read file contents', bash: 'Execute bash commands' },
  contextFiles: [{ path: '/repo/AGENTS.md', content: '# Rules\n\nBe brief.' }],
  skills: [skill('alpha'), skill('beta')],
};

const TOOLS: Tool[] = [
  { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } },
  { name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: {} } },
];

const REPLY_STYLE = '<reply_style>\nUse status pills.\n</reply_style>';
const AGENT_SKILLS =
  '<agent_skills>\nRelative paths resolve from the skill directory.\n</agent_skills>';
const DATE_NOTE =
  "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# currentDate\nToday's date is 2026-12-04.\n</system-reminder>\n\n";

/** Pi's persisted system state for options: Pi's real section rendering. */
function piState(options: BuildSystemPromptOptions, tools: Tool[] = TOOLS): SystemMessage {
  return {
    role: 'system',
    content: '',
    sections: buildSystemPromptSections(options),
    toolsAdded: tools,
    timestamp: 0,
  };
}

function user(text: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text }], timestamp: 1 };
}

function input(overrides: Partial<RequestReportInput>): RequestReportInput {
  const state = piState(OPTIONS);
  return {
    piSections: buildSystemPromptSections(OPTIONS),
    requestMessages: [state, user('hello')],
    forcedPrompt: undefined,
    hiddenTools: [],
    inPlaceSystemMessages: false,
    payload: undefined,
    piConversation: ['hello'],
    ...overrides,
  };
}

function child(section: PromptSection, label: string) {
  const found = section.children?.find((entry) => entry.label === label);
  if (!found) {
    throw new Error(
      `no "${label}" row in ${JSON.stringify(section.children?.map((c) => c.label))}`,
    );
  }
  return found;
}

function withoutSection(
  sections: Record<string, string | null>,
  name: string,
): Record<string, string | null> {
  return Object.fromEntries(Object.entries(sections).filter(([key]) => key !== name));
}

function render(sections: Record<string, string | null>): string {
  return getSystemMessageText({ role: 'system', content: '', sections, timestamp: 0 });
}

describe('buildRequestReport', () => {
  // User's live setup: pi-emphasis adds <reply_style> (before_agent_start sections),
  // pi-better-skills adds <agent_skills> and strips <docs> (context_with_system), and
  // pi-cpa-date-pin puts a date note in the first user message of the payload.
  it('lists each extension change of the request with its tokens, net in the Extensions row', () => {
    const runOptions = { ...OPTIONS, sections: { reply_style: 'Use status pills.' } };
    const pi = piState(runOptions);
    const piSections = pi.sections ?? {};
    const requestSections = {
      ...withoutSection(piSections, 'docs'),
      agent_skills: AGENT_SKILLS,
    };
    const requestPrompt = render(requestSections);
    const payload: PayloadTexts = { system: [requestPrompt], conversation: [DATE_NOTE, 'hello'] };

    const report = buildRequestReport(
      input({
        requestMessages: [{ ...pi, sections: requestSections }, user('hello')],
        payload,
      }),
    );

    const piPrompt = buildSystemPrompt(OPTIONS);
    expect(report.piPrompt).toBe(piPrompt);
    expect(report.extensions.children?.map((entry) => entry.label.split(':')[0])).toStrictEqual([
      'Removed <docs>',
      'Added <reply_style>',
      'Added <agent_skills>',
      'Added to the conversation (last request)',
    ]);
    const withoutDocs = render(withoutSection(buildSystemPromptSections(OPTIONS), 'docs'));
    expect(child(report.extensions, 'Removed <docs>').tokens).toBe(
      estimateTokens(withoutDocs) - estimateTokens(piPrompt),
    );
    expect(child(report.extensions, 'Removed <docs>').tokens).toBeLessThan(0);
    expect(child(report.extensions, 'Added <reply_style>').content).toBe(REPLY_STYLE);
    expect(child(report.extensions, 'Added <agent_skills>').content).toBe(AGENT_SKILLS);
    expect(report.extensions.children?.at(-1)).toMatchObject({
      content: DATE_NOTE,
      tokens: estimateTokens(DATE_NOTE),
    });
    expect(report.extensions.tokens).toBe(
      estimateTokens(requestPrompt) - estimateTokens(piPrompt) + estimateTokens(DATE_NOTE),
    );
    expect(report.extensions.note).toMatch(/does not record which extension/);
  });

  it("shows a forced prompt as replacing all of Pi's prompt", () => {
    const forced = 'You are an orchestrator.';
    const report = buildRequestReport(input({ forcedPrompt: forced }));

    const piPrompt = buildSystemPrompt(OPTIONS);
    expect(report.extensions.children?.map((entry) => [entry.label, entry.tokens])).toStrictEqual([
      ["Pi's prompt not sent (forced prompt)", -estimateTokens(piPrompt)],
      ['Forced system prompt', estimateTokens(forced)],
    ]);
    expect(report.declaredTools.map((tool) => tool.name)).toStrictEqual(['read', 'bash']);
  });

  // Bug fixes: prepareLoadout-hidden declarations are not sent, and a tool is declared
  // with the description prepareLoadout gave it, not the registry's.
  it('measures the tools the request declares, as declared', () => {
    const declared: Tool[] = [
      { ...TOOLS[0]!, description: 'Read a file (declared by prepareLoadout)' },
      TOOLS[1]!,
      { name: 'secret', description: 'Hidden tool', parameters: {} },
    ];
    const state = piState(OPTIONS, declared);
    const report = buildRequestReport(
      input({ requestMessages: [state, user('hello')], hiddenTools: ['secret'] }),
    );

    expect(report.declaredTools).toStrictEqual([
      {
        name: 'read',
        description: 'Read a file (declared by prepareLoadout)',
        parameters: TOOLS[0]!.parameters,
      },
      { name: 'bash', description: 'Run a command', parameters: TOOLS[1]!.parameters },
    ]);
  });

  it('counts earlier prompt versions an in-place API keeps in the conversation', () => {
    const head = piState(OPTIONS);
    const update: SystemMessage = {
      role: 'system',
      content: '',
      sections: { docs: null, note: '<note>\nNew.\n</note>' },
      timestamp: 2,
    };
    const messages = [head, user('hello'), update];
    const current = render({
      ...withoutSection(head.sections ?? {}, 'docs'),
      note: '<note>\nNew.\n</note>',
    });
    const updateText =
      'Removed system prompt section "docs".\n\nUpdated system prompt section "note":\n\n<note>\nNew.\n</note>';

    // Pi's own sections for the head the request keeps.
    const inPlace = buildRequestReport(
      input({
        piSections: buildSystemPromptSections(OPTIONS),
        requestMessages: messages,
        inPlaceSystemMessages: true,
      }),
    );
    const collapsed = buildRequestReport(
      input({
        piSections: currentSections(messages),
        requestMessages: messages,
        inPlaceSystemMessages: false,
      }),
    );

    // Pi's rows are the head as sent; Prompt updates the patch as sent.
    expect(inPlace.piPrompt).toBe(buildSystemPrompt(OPTIONS));
    expect(inPlace.extensions.children).toStrictEqual([]);
    expect(inPlace.promptUpdates?.tokens).toBe(estimateTokens(updateText));
    expect(inPlace.promptUpdates?.children?.map((entry) => entry.label)).toStrictEqual([
      'Removed <docs>; Added <note>',
    ]);
    expect(inPlace.currentSections).toStrictEqual(currentSections(messages));
    expect(render(currentSections(messages))).toBe(current);
    expect(collapsed.promptUpdates).toBeUndefined();
  });

  // Requirement: Pi re-sends a whole section when any line of it changes; the patch row says
  // how many lines changed, not only that the section was sent again.
  it('summarizes the lines a patch changed in a section other than <skills>', () => {
    const headOptions = { ...OPTIONS, appendSystemPrompt: 'Rule one.\nRule two.\nRule three.' };
    const head = piState(headOptions);
    const update: SystemMessage = {
      role: 'system',
      content: '',
      sections: {
        addendum: '<addendum>\nRule one.\nRule 2.\nRule three.\nRule four.\n</addendum>',
      },
      timestamp: 2,
    };
    const report = buildRequestReport(
      input({
        piSections: buildSystemPromptSections(headOptions),
        requestMessages: [head, user('hello'), update],
        inPlaceSystemMessages: true,
      }),
    );

    expect(report.promptUpdates?.children?.map((entry) => entry.label)).toStrictEqual([
      'Updated <addendum>: 2 lines added, 1 removed',
    ]);
    expect(report.promptUpdates?.children?.[0]?.tokens).toBe(
      estimateTokens(renderSystemMessageUpdate(update)),
    );
  });

  it('shows system text the provider request adds outside the transcript', () => {
    const identity = "You are Claude Code, Anthropic's official CLI for Claude.";
    const piPrompt = buildSystemPrompt(OPTIONS);
    const report = buildRequestReport(
      input({ payload: { system: [identity, piPrompt], conversation: ['hello'] } }),
    );

    expect(report.extensions.children).toStrictEqual([
      {
        label: 'Added in the provider request (system text)',
        chars: identity.length,
        tokens: estimateTokens(identity),
        content: identity,
      },
    ]);
  });

  it('finds text a request prepends to a message, and nothing in text a provider joins', () => {
    const piPrompt = buildSystemPrompt(OPTIONS);
    const report = buildRequestReport(
      input({
        piConversation: ['hello', 'second block'],
        payload: {
          system: [piPrompt],
          conversation: [`${DATE_NOTE}hello`, 'hello\nsecond block'],
        },
      }),
    );

    expect(report.extensions.children?.map((entry) => entry.content)).toStrictEqual([DATE_NOTE]);
  });
});

function currentSections(messages: readonly { role: string }[]): Record<string, string> {
  return Object.fromEntries(
    Object.entries(getCurrent(messages).sections ?? {}).flatMap(
      ([name, text]): [string, string][] => (text === null ? [] : [[name, text]]),
    ),
  );
}

function getCurrent(messages: readonly { role: string }[]): SystemMessage {
  const systems = messages.filter((message): message is SystemMessage => message.role === 'system');
  const sections: Record<string, string> = {};
  for (const message of systems) {
    for (const [name, text] of Object.entries(message.sections ?? {})) {
      if (text === null) {
        delete sections[name];
      } else {
        sections[name] = text;
      }
    }
  }
  return { role: 'system', content: '', sections, timestamp: 0 };
}

describe('addExtensionsRow', () => {
  it('moves sections the parser found after <cwd> into the Extensions row', () => {
    const prompt = buildSystemPrompt({ ...OPTIONS, sections: { mcp_servers: 'server list' } });
    const parsed = parseSystemPrompt(prompt, OPTIONS);
    const total = parsed.totalTokens;

    addExtensionsRow(parsed, undefined);

    expect(parsed.sections.some((section) => section.label.startsWith('Extension section'))).toBe(
      false,
    );
    const extensions = parsed.sections.at(-1);
    expect(extensions?.children?.map((entry) => entry.label)).toStrictEqual([
      'Added <mcp_servers>',
    ]);
    expect(parsed.totalTokens).toBe(total);
    expect(parsed.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(total);
  });

  it('adds no row before the first request when the parser found no extension section', () => {
    const parsed = parseSystemPrompt(buildSystemPrompt(OPTIONS), OPTIONS);
    const labels = parsed.sections.map((section) => section.label);

    addExtensionsRow(parsed, undefined);

    expect(parsed.sections.map((section) => section.label)).toStrictEqual(labels);
  });
});

describe('Extensions row property', () => {
  const PI_NAMES = [
    'preamble',
    'tools',
    'rules',
    'docs',
    'addendum',
    'project_context',
    'skills',
    'cwd',
  ];
  const words = fc
    .array(fc.constantFrom('a', 'Rule.', ' ', '\n', '- item', 'ünï', '<x>', '\n\n'), {
      minLength: 1,
      maxLength: 6,
    })
    .map((pieces) => pieces.join(''))
    .filter((value) => value.trim().length > 0);
  const extraName = fc.constantFrom('reply_style', 'agent_skills', 'note', 'mcp_servers');
  const optionsArb: fc.Arbitrary<BuildSystemPromptOptions> = fc.record({
    customPrompt: fc.option(words, { nil: undefined }),
    appendSystemPrompt: fc.option(words, { nil: undefined }),
    selectedTools: fc.subarray(['read', 'bash', 'edit']),
    toolSnippets: fc.constant({ read: 'Read file contents', bash: 'Execute bash commands' }),
    cwd: fc.constantFrom('/repo', '/a b/c'),
    contextFiles: fc.array(fc.record({ path: fc.constant('/repo/AGENTS.md'), content: words }), {
      maxLength: 1,
    }),
    skills: fc.subarray([skill('alpha'), skill('beta')]),
  });
  const editsArb = fc.record({
    runSections: fc.dictionary(extraName, words, { maxKeys: 2 }),
    removed: fc.subarray(PI_NAMES),
    replaced: fc.dictionary(fc.constantFrom(...PI_NAMES), words, { maxKeys: 2 }),
    added: fc.dictionary(fc.constantFrom('agent_skills', 'late_note'), words, { maxKeys: 2 }),
    forced: fc.option(words, { nil: undefined }),
    injected: fc.array(fc.constantFrom(DATE_NOTE, '<note>per request</note>', 'Mode: plan.\n'), {
      maxLength: 2,
    }),
    withPayload: fc.boolean(),
  });

  /** Removals are the only changes that may count below zero. */
  function mayBeNegative(label: string): boolean {
    return (
      label.startsWith('Removed') ||
      label.startsWith('Replaced') ||
      label.startsWith("Pi's prompt not sent")
    );
  }

  // Requirement: rows plus Extensions partition the captured request and equal its
  // total; no row is negative except the Extensions net row and its removal children.
  it('partitions the request: rows and Extensions sum to the request total', () => {
    fc.assert(
      fc.property(optionsArb, editsArb, (options, edits) => {
        const runOptions = { ...options, sections: edits.runSections };
        const pi = piState(runOptions);
        const requestSections: Record<string, string | null> = { ...pi.sections };
        for (const name of edits.removed) {
          delete requestSections[name];
        }
        for (const [name, text] of Object.entries(edits.replaced)) {
          if (requestSections[name] !== undefined) {
            requestSections[name] = name === 'preamble' ? text : `<${name}>\n${text}\n</${name}>`;
          }
        }
        for (const [name, text] of Object.entries(edits.added)) {
          requestSections[name] = `<${name}>\n${text}\n</${name}>`;
        }
        const requestPrompt = edits.forced ?? render(requestSections);
        const payload: PayloadTexts | undefined = edits.withPayload
          ? {
              system: requestPrompt ? [requestPrompt] : [],
              conversation: [...edits.injected, 'hello'],
            }
          : undefined;

        const report = buildRequestReport(
          input({
            piSections: buildSystemPromptSections(options),
            requestMessages: [{ ...pi, sections: requestSections }, user('hello')],
            forcedPrompt: edits.forced,
            payload,
          }),
        );
        const parsed = parseSystemPrompt(report.piPrompt, options);
        addExtensionsRow(parsed, report.extensions);

        const injectedTokens = edits.withPayload
          ? edits.injected.reduce((sum, text) => sum + estimateTokens(text), 0)
          : 0;
        const expectedTotal = estimateTokens(requestPrompt) + injectedTokens;
        expect(parsed.totalTokens).toBe(expectedTotal);
        expect(parsed.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(
          expectedTotal,
        );
        expect(parsed.totalChars).toBe(
          requestPrompt.length + (edits.withPayload ? edits.injected.join('').length : 0),
        );

        const extensions = parsed.sections.filter((section) =>
          section.label.startsWith('Extensions'),
        );
        expect(extensions).toHaveLength(1);
        const [row] = extensions;
        expect(row?.children?.reduce((sum, entry) => sum + entry.tokens, 0)).toBe(row?.tokens);
        for (const section of parsed.sections) {
          if (section !== row) {
            expect(section.tokens).toBeGreaterThanOrEqual(0);
          }
        }
        for (const entry of row?.children ?? []) {
          if (!mayBeNegative(entry.label)) {
            expect(entry.tokens, entry.label).toBeGreaterThanOrEqual(0);
          }
        }
      }),
    );
  });
});

// Requirement: a 0-token base row never appears when the head has a preamble. Without the
// head Pi saved there is nothing to revert a patched section to, so Pi's rendering stays.
describe('piHeadSections', () => {
  it("keeps Pi's current sections when the saved head is unknown", () => {
    const sections = buildSystemPromptSections(OPTIONS);
    const patch: SystemMessage = {
      role: 'system',
      content: '',
      sections: { preamble: 'Older.', skills: null },
      timestamp: 2,
    };

    expect(piHeadSections(sections, undefined, [patch])).toStrictEqual(sections);
  });
});

/** The Prompt updates row for the section headers of a head sent as an update. */
const HEAD_HEADERS_LABEL = 'First prompt sent as an update: section headers';

describe('in-place request property', () => {
  const words = fc
    .array(fc.constantFrom('a', 'Rule.', ' ', '\n', '- item', 'ünï', '<x>', '\n\n'), {
      minLength: 1,
      maxLength: 6,
    })
    .map((pieces) => pieces.join(''))
    .filter((value) => value.trim().length > 0);
  const optionsArb: fc.Arbitrary<BuildSystemPromptOptions> = fc.record({
    customPrompt: fc.option(words, { nil: undefined }),
    appendSystemPrompt: fc.option(words, { nil: undefined }),
    selectedTools: fc.subarray(['read', 'bash', 'edit']),
    toolSnippets: fc.constant({ read: 'Read file contents', bash: 'Execute bash commands' }),
    cwd: fc.constantFrom('/repo', '/a b/c'),
    contextFiles: fc.array(fc.record({ path: fc.constant('/repo/AGENTS.md'), content: words }), {
      maxLength: 1,
    }),
    skills: fc.subarray([skill('alpha'), skill('beta')]),
  });
  /** A run: Pi's base options and the sections before_agent_start handlers add to them. */
  const runArb = fc.record({
    base: optionsArb,
    sections: fc.dictionary(fc.constantFrom('reply_style', 'note'), words, { maxKeys: 1 }),
  });
  const runSections = (run: { base: BuildSystemPromptOptions; sections: Record<string, string> }) =>
    buildSystemPromptSections({ ...run.base, sections: run.sections });

  // Requirement: a request that keeps its head (in-place system messages) shows in Pi's rows
  // the head Pi built, in the Extensions row only what extensions changed in the head, and
  // under Prompt updates each patch as sent; together they are every system text it sends.
  it('shows the head Pi built, each patch once, and sums to the system text sent', () => {
    fc.assert(
      fc.property(
        runArb,
        fc.array(runArb, { maxLength: 2 }),
        fc.dictionary(fc.constantFrom('agent_skills', 'late_note'), words, { maxKeys: 1 }),
        // Messages before Pi's first system message (a /skill: message sent before the first
        // prompt): the head is then not the leading message and is sent as an update.
        fc.array(fc.constant(user('earlier')), { maxLength: 2 }),
        (headRun, laterRuns, added, earlier) => {
          // Pi saves the head, then patches what each later run renders differently.
          const headOptions = headRun.base;
          const savedHead: SystemMessage = {
            ...piState(headOptions),
            sections: runSections(headRun),
          };
          const messages: (SystemMessage | ReturnType<typeof user>)[] = [savedHead, user('hello')];
          const patches: SystemMessage[] = [];
          for (const [index, run] of laterRuns.entries()) {
            const sections = diffSystemPromptSections(currentSections(messages), runSections(run));
            if (sections) {
              const patch: SystemMessage = {
                role: 'system',
                content: '',
                sections,
                timestamp: index + 2,
              };
              patches.push(patch);
              messages.push(user('next'), patch);
            }
          }
          const nowOptions = (laterRuns.at(-1) ?? headRun).base;
          // A context handler adds sections to the head the request sends, not to the saved one.
          const sentHead: SystemMessage = {
            ...savedHead,
            sections: {
              ...savedHead.sections,
              ...Object.fromEntries(
                Object.entries(added).map(([name, text]) => [
                  name,
                  `<${name}>\n${text}\n</${name}>`,
                ]),
              ),
            },
          };
          const report = buildRequestReport(
            input({
              piSections: piHeadSections(buildSystemPromptSections(nowOptions), savedHead, patches),
              requestMessages: [...earlier, sentHead, ...messages.slice(1)],
              inPlaceSystemMessages: true,
            }),
          );
          // pi-ai sends a head that is not the leading message as an update.
          const sentHeadText =
            earlier.length === 0
              ? getSystemMessageText(sentHead)
              : renderSystemMessageUpdate(sentHead);

          expect(report.piPrompt).toBe(buildSystemPrompt(headOptions));
          const piNames = Object.keys(buildSystemPromptSections(headOptions));
          expect(report.extensions.children?.map((entry) => entry.label)).toStrictEqual(
            Object.keys(sentHead.sections ?? {})
              .filter((name) => !piNames.includes(name))
              .map((name) => `Added <${name}>`),
          );
          const patchTexts = patches.map((patch) => renderSystemMessageUpdate(patch));
          expect(
            report.promptUpdates?.children
              ?.filter((entry) => entry.label !== HEAD_HEADERS_LABEL)
              .map((entry) => entry.content) ?? [],
          ).toStrictEqual(patchTexts);
          const parsed = parseSystemPrompt(report.piPrompt, headOptions);
          addExtensionsRow(parsed, report.extensions);
          const total = parsed.totalTokens + (report.promptUpdates?.tokens ?? 0);
          expect(total).toBe(
            estimateTokens(sentHeadText) +
              patchTexts.reduce((sum, text) => sum + estimateTokens(text), 0),
          );
          expect(report.currentSections).toStrictEqual(
            currentSections([sentHead, ...messages.slice(1)]),
          );
        },
      ),
    );
  });
});

describe('conversation injections property', () => {
  const piText = fc.constantFrom('hello', 'second block', 'tool output\nline 2', 'ok then');
  // Injected texts, some of which contain Pi's texts (F3: overlap must not corrupt them).
  const injected = fc.constantFrom(
    '<note>per request</note>',
    'Mode: plan.',
    DATE_NOTE,
    '[ctx] ',
    '<note>hello again</note>',
    'Quote: ok then.',
  );
  const placement = fc.oneof(
    fc.constant({ kind: 'none' as const }),
    fc.record({ kind: fc.constant('block' as const), text: injected }),
    fc.record({ kind: fc.constant('prefix' as const), text: injected }),
    fc.record({ kind: fc.constant('wrap' as const), text: injected, after: injected }),
    fc.constant({ kind: 'edit' as const }),
    // A conditional injection: only after this text, and quoting it.
    fc.constant({ kind: 'conditional' as const }),
  );
  type Placement = typeof placement extends fc.Arbitrary<infer T> ? T : never;

  function request(texts: readonly string[], placements: readonly Placement[]) {
    const sent: string[] = [];
    const expected: string[] = [];
    texts.forEach((text, index) => {
      const place = placements[index] ?? { kind: 'none' as const };
      if (place.kind === 'block') {
        sent.push(place.text, text);
        expected.push(place.text);
      } else if (place.kind === 'prefix') {
        sent.push(place.text + text);
        expected.push(place.text);
      } else if (place.kind === 'wrap') {
        sent.push(place.text + text + place.after);
        expected.push(place.text, place.after);
      } else if (place.kind === 'edit') {
        sent.push(text.toUpperCase());
        expected.push(text.toUpperCase());
      } else if (place.kind === 'conditional') {
        sent.push(text, `Triggered by ${text}: details`);
        expected.push(`Triggered by ${text}: details`);
      } else {
        sent.push(text);
      }
    });
    return { sent, expected: expected.filter((text) => text.trim().length > 0) };
  }

  function contents(texts: readonly string[], sent: readonly string[]): string[] {
    const piPrompt = buildSystemPrompt(OPTIONS);
    const report = buildRequestReport(
      input({ piConversation: texts, payload: { system: [piPrompt], conversation: sent } }),
    );
    return (report.extensions.children ?? []).map((entry) => entry.content ?? '');
  }

  // Requirement (user decision for F3): everything extensions add to the last request is
  // counted exactly once and whole, also text that quotes Pi's texts, conditional text and
  // edited text; the user's and Pi's own text never is. Excluded: a Pi text that is not
  // sent as itself (wrapped or edited) while an injected text quotes it, where the text
  // alone cannot tell which copy is Pi's.
  it("counts each added text once and whole, and no text of Pi's conversation", () => {
    fc.assert(
      fc.property(
        fc.array(piText, { minLength: 1, maxLength: 4 }),
        fc.array(placement, { minLength: 4, maxLength: 4 }),
        (texts, placements) => {
          const { sent, expected } = request(texts, placements);
          fc.pre(
            texts.every((text, index) => {
              const kind = placements[index]?.kind;
              const notSentAsItself = kind === 'prefix' || kind === 'wrap' || kind === 'edit';
              return !notSentAsItself || expected.every((added) => !added.includes(text));
            }),
          );
          expect(contents(texts, sent)).toStrictEqual(expected);
        },
      ),
    );
  });

  // Requirement: no character is counted both as Pi's and as added, every added piece is
  // sent text, and a sent text that holds no Pi text is counted whole.
  it('never counts a character twice and counts text without Pi text whole', () => {
    fc.assert(
      fc.property(
        fc.array(piText, { minLength: 1, maxLength: 4 }),
        fc.array(placement, { minLength: 4, maxLength: 4 }),
        (texts, placements) => {
          const { sent } = request(texts, placements);
          const { inserted, matched } = alignConversation(texts, sent);
          const length = (list: readonly string[]): number =>
            list.reduce((sum, text) => sum + text.length, 0);
          expect(length(inserted) + length(matched)).toBeLessThanOrEqual(length(sent));
          for (const piece of inserted) {
            expect(sent.some((text) => text.includes(piece))).toBe(true);
          }
          for (const text of sent) {
            if (text.trim().length > 0 && texts.every((pi) => !text.includes(pi))) {
              expect(inserted).toContain(text);
            }
          }
        },
      ),
    );
  });
});
