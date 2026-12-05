// Regression tests for the review of the Request Snapshot (F1-F7) and the idle Tools figure.
// Each test drives the extension through its real hooks and its /token-burden command,
// with Pi's real renderer (buildSystemPromptSections) for Pi's prompt and the run's
// prompt, Pi's real SessionManager, and pi-ai's real Anthropic serializer for payloads.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  getCurrentSystemMessage,
  getCurrentTools,
  getToolStateChanges,
  renderSystemMessageUpdate,
} from '@earendil-works/pi-ai';
import type { Api, Model, SystemMessage, Tool } from '@earendil-works/pi-ai';
import { getModel, stream } from '@earendil-works/pi-ai/compat';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';

import {
  buildSystemPrompt,
  buildSystemPromptSections,
  diffSystemPromptSections,
  normalizeBuildSystemPromptOptions,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { estimateTokens } from './parser.js';
import { readPayloadTexts, readPayloadTools } from './readPayloadTexts.js';
import { buildRequestReport } from './request-report.js';
import type { ParsedPrompt, PromptSection } from './types.js';

interface ShowReportOptions {
  notes?: readonly string[];
  onToolToggle?: unknown;
}
type ShowReport = (
  parsed: ParsedPrompt,
  ctx: unknown,
  options?: ShowReportOptions,
) => Promise<void>;

const SHOW_REPORT_MOCK = vi.fn<ShowReport>();
vi.mock(import('./report-view.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  showReport: SHOW_REPORT_MOCK,
}));

type Hook = (event: unknown, ctx: unknown) => unknown;
type Command = (args: string[], ctx: unknown) => Promise<void>;
type Message = SystemMessage | { role: 'user'; content: unknown; timestamp: number };
/** A message saved in Pi's session; Pi's converter sends it as a user message. */
type Saved =
  | Message
  | { role: 'custom'; customType: string; content: string; display: boolean; timestamp: number };

// Pi's built-in read and bash as Pi declares them: with json_schema constrained sampling
// (pi-coding-agent dist/core/tools/*.js), which pi.getAllTools() does not show (review F4).
const TOOLS: Tool[] = [
  {
    name: 'read',
    description: 'Read the contents of a file. '.repeat(8),
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
  },
  {
    name: 'bash',
    description: 'Execute a bash command.',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
  },
];
/** The tools as `pi.getAllTools()` lists them: Pi's ToolInfo has no constrained sampling. */
const REGISTERED = TOOLS.map(({ name, description, parameters }) => ({
  name,
  description,
  parameters,
  exposure: 'direct',
}));

const BASE_INPUT: BuildSystemPromptOptions = {
  cwd: '/repo',
  selectedTools: ['read', 'bash'],
  toolSnippets: { read: 'Read file contents', bash: 'Execute bash commands' },
  contextFiles: [{ path: '/repo/AGENTS.md', content: '# Rules\n\nBe brief.' }],
  skills: [],
};

const MODEL = getModel('anthropic', 'claude-opus-5-5');
/** MODEL keeps system messages in place; this copy collapses them into one prompt. */
const COLLAPSED_MODEL: Model<Api> = {
  ...MODEL,
  compat: { ...MODEL.compat, supportsMidConvoSystemMessages: false },
};

/** The payload pi-ai's real serializer builds for these messages; nothing is sent. */
async function capturePayload(
  messages: readonly Message[],
  inPlace = false,
  base: Model<Api> = MODEL,
  compat: Record<string, boolean> = { supportsMidConvoToolChanges: true },
): Promise<unknown> {
  let payload: unknown;
  const model = {
    ...base,
    baseUrl: 'http://127.0.0.1:9',
    ...(inPlace ? { compat: { supportsMidConvoSystemMessages: true, ...compat } } : {}),
  };
  const events = stream(model, fromAny({ messages }), {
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

function user(content: unknown, timestamp = 1): Message {
  return { role: 'user', content, timestamp };
}

function text(value: string): { type: 'text'; text: string } {
  return { type: 'text', text: value };
}

interface Harness {
  readonly session: SessionManager;
  readonly agentDir: string;
  /** Pi's base prompt options from now on, as Pi rebuilds them. */
  setBase(input: BuildSystemPromptOptions): void;
  /** The input Pi's base and each run's options are built from. */
  baseInput(): BuildSystemPromptOptions;
  /** Declarations Pi's loadout hides now (`prepareLoadout`), as its base options say. */
  readonly hiddenNow: string[];
  readonly live: string[];
  readonly setActiveTools: ReturnType<typeof vi.fn>;
  hook(name: string): (event: unknown) => Promise<unknown>;
  open(): Promise<{ parsed: ParsedPrompt; options: ShowReportOptions }>;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

async function mount(
  settings: Record<string, unknown> = {},
  baseInput: BuildSystemPromptOptions = BASE_INPUT,
  model: Model<Api> = MODEL,
): Promise<Harness> {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-token-burden-measure-'));
  const saved = process.env.PI_CODING_AGENT_DIR;
  const savedHome = process.env.HOME;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Skill discovery also reads ~/.agents/skills: keep the user's own skills out.
  process.env.HOME = agentDir;
  cleanups.push(() => {
    process.env.PI_CODING_AGENT_DIR = saved;
    process.env.HOME = savedHome;
    rmSync(agentDir, { recursive: true, force: true });
  });

  const hooks = new Map<string, Hook>();
  let command: Command | undefined;
  const live = ['read', 'bash'];
  const setActiveTools = vi.fn((names: string[]) => {
    live.splice(0, live.length, ...names);
  });
  const pi = {
    on: vi.fn((event: string, hook: Hook) => hooks.set(event, hook)),
    registerCommand: vi.fn((_name: string, options: { handler: Command }) => {
      command = options.handler;
    }),
    getAllTools: vi.fn(() => REGISTERED),
    getActiveTools: vi.fn(() => [...live]),
    setActiveTools,
    getSettings: vi.fn(() => settings),
  };
  const { default: extension } = await import('./index.js');
  await extension(fromPartial(pi));

  const session = SessionManager.inMemory('/repo');
  let currentInput = baseInput;
  let base = normalizeBuildSystemPromptOptions(baseInput);
  // Pi rebuilds its base options with the loadout's hidden declarations (_rebuildSystemPrompt).
  const hiddenNow: string[] = [];
  const ctx = {
    getSystemPrompt: () => buildSystemPrompt({ ...base, hiddenTools: [...hiddenNow] }),
    getSystemPromptOptions: () => ({ ...base, hiddenTools: [...hiddenNow] }),
    getContextUsage: () => null,
    hasUI: true,
    isIdle: () => true,
    cwd: '/nonexistent-pi-token-burden-project',
    isProjectTrusted: () => true,
    model,
    sessionManager: session,
    ui: { notify: vi.fn() },
  };
  return {
    session,
    agentDir,
    setBase: (input) => {
      currentInput = input;
      base = normalizeBuildSystemPromptOptions(input);
    },
    baseInput: () => currentInput,
    hiddenNow,
    live,
    setActiveTools,
    hook: (name) => {
      const found = hooks.get(name);
      if (!found) {
        throw new Error('no ' + name + ' hook');
      }
      return (event) => Promise.resolve(found(event, ctx));
    },
    open: async () => {
      if (!command) {
        throw new Error('no command');
      }
      SHOW_REPORT_MOCK.mockClear();
      await command([], ctx);
      const call = SHOW_REPORT_MOCK.mock.calls.at(-1);
      if (!call) {
        throw new Error('no report');
      }
      return { parsed: call[0], options: call[2] ?? {} };
    },
  };
}

interface RequestSpec {
  /** Edits handlers make to the run's prompt options in before_agent_start. */
  edit?: (options: BuildSystemPromptOptions) => void;
  /** Declarations prepareLoadout hides on the run's first turn. */
  hidden?: string[];
  /** The user's message content. */
  content?: unknown;
  /** What context_with_system handlers before pi-token-burden return. */
  transform?: (messages: Message[]) => Message[];
  /** Text Pi's converter sends for the user's message. */
  converted?: unknown;
  /** Payload changes of before_provider_request handlers. */
  editPayload?: (payload: Record<string, unknown>) => void;
  /** The payload of a later turn whose loadout declares other tools. */
  payloadTools?: Tool[];
  /** Send with the pi-messages API, whose payload is Pi's transcript itself. */
  piMessages?: boolean;
}

/** One request through the hooks, in Pi's order, and Pi's persisted session entries. */
async function request(harness: Harness, spec: RequestSpec = {}): Promise<Record<string, unknown>> {
  const options = normalizeBuildSystemPromptOptions(harness.baseInput());
  await harness.hook('before_agent_start')({
    type: 'before_agent_start',
    prompt: 'hello',
    systemPromptOptions: options,
  });
  spec.edit?.(options);
  // Pi applies the loadout to the run's options after before_agent_start.
  options.selectedTools = [...harness.live];
  options.hiddenTools = spec.hidden ?? [];
  harness.hiddenNow.splice(0, harness.hiddenNow.length, ...options.hiddenTools);
  const state: SystemMessage = {
    role: 'system',
    content: '',
    sections: buildSystemPromptSections(options),
    toolsAdded: TOOLS.filter((tool) => harness.live.includes(tool.name)),
    timestamp: 0,
  };
  const message = user(spec.content ?? [text('hello')]);
  harness.session.appendMessage(state);
  harness.session.appendMessage(fromAny(message));
  const messages = spec.transform?.([state, message]) ?? [state, message];
  await harness.hook('context_with_system')({ type: 'context_with_system', messages });
  const sent = messages.map((entry) => {
    if (entry.role === 'system') {
      const declared = spec.payloadTools ?? entry.toolsAdded;
      const hidden = new Set(spec.payloadTools ? [] : options.hiddenTools);
      return { ...entry, toolsAdded: declared?.filter((tool) => !hidden.has(tool.name)) };
    }
    return spec.converted === undefined ? entry : { ...entry, content: spec.converted };
  });
  const payload: Record<string, unknown> =
    spec.piMessages === true
      ? { model: MODEL.id, context: { messages: sent }, options: {} }
      : fromAny(await capturePayload(sent));
  spec.editPayload?.(payload);
  await harness.hook('before_provider_request')({ type: 'before_provider_request', payload });
  return payload;
}

function section(parsed: ParsedPrompt, prefix: string): PromptSection | undefined {
  return parsed.sections.find((entry) => entry.label.startsWith(prefix));
}

function changeLabels(parsed: ParsedPrompt): string[] {
  return section(parsed, 'Extensions')?.children?.map((child) => child.label) ?? [];
}

interface Overlay {
  handleInput(data: string): void;
  render(width: number): string[];
}

/** Open /token-burden with the real overlay and return it. */
async function openOverlay(harness: Harness): Promise<Overlay> {
  const actual = await vi.importActual<{ showReport: ShowReport }>('./report-view.js');
  let overlay: Overlay | undefined;
  const custom = (factory: (...args: unknown[]) => Overlay): Promise<void> => {
    overlay = factory(
      { requestRender() {}, stop() {}, start() {} },
      undefined,
      undefined,
      () => {},
    );
    return Promise.resolve();
  };
  SHOW_REPORT_MOCK.mockImplementationOnce((parsed, ctx, options) =>
    actual.showReport(parsed, Object.assign({}, ctx, { ui: { custom, notify: vi.fn() } }), options),
  );
  await harness.open();
  if (!overlay) {
    throw new Error('no overlay');
  }
  return overlay;
}

function screen(overlay: Overlay): string {
  return stripTerminalSequences(overlay.render(160).join('\n'));
}

const PLAIN_SECTIONS = buildSystemPromptSections(
  normalizeBuildSystemPromptOptions({ ...BASE_INPUT, hiddenTools: [] }),
);

describe('Request Snapshot review regressions', () => {
  beforeEach(() => {
    SHOW_REPORT_MOCK.mockReset();
    SHOW_REPORT_MOCK.mockResolvedValue(undefined);
  });

  // F1: Pi offers no hook after every before_provider_request handler, so the report
  // must not present the measurement as complete.
  it('says that extensions loading later can still change the measured request', async () => {
    const harness = await mount();
    await request(harness);
    const { options } = await harness.open();
    expect(options.notes?.join(' ')).toMatch(/after (this|the) measurement/i);
  });

  // F2: a before_agent_start override of a Pi section replaces Pi's text: old text
  // out, new text in, and Pi's rows keep Pi's original section.
  it("shows a Pi section an extension overrode as replaced, with Pi's text in Pi's rows", async () => {
    const harness = await mount();
    await request(harness, {
      edit: (options) => {
        options.sections = { ...options.sections, docs: 'Replacement docs.' };
      },
    });
    const { parsed } = await harness.open();
    const replaced = section(parsed, 'Extensions')?.children?.filter((child) =>
      child.label.startsWith('Replaced <docs>'),
    );
    expect(replaced).toHaveLength(1);
    expect(replaced?.[0]?.content).toContain(PLAIN_SECTIONS.docs);
    expect(replaced?.[0]?.content).toContain('Replacement docs.');
    const piRows = parsed.sections.filter(
      (entry) => !entry.label.startsWith('Extensions') && !entry.tools,
    );
    expect(piRows.map((entry) => entry.content ?? '').join('')).toContain(
      'Pi documentation (read only',
    );
  });

  // F2: Pi ignores an empty section override, so nothing changed.
  it('shows no change for an empty override of a Pi section', async () => {
    const harness = await mount();
    await request(harness, {
      edit: (options) => {
        options.sections = { ...options.sections, docs: '' };
      },
    });
    const { parsed } = await harness.open();
    expect(changeLabels(parsed)).toStrictEqual([]);
  });

  // F2: edits to non-section options are extension changes too.
  it('lists an appended prompt and changed context files as extension changes', async () => {
    const harness = await mount();
    await request(harness, {
      edit: (options) => {
        options.appendSystemPrompt = 'Extension appended text';
        options.contextFiles = [
          ...(options.contextFiles ?? []),
          { path: '/ext/RULES.md', content: 'Extension rules.' },
        ];
      },
    });
    const { parsed } = await harness.open();
    expect(changeLabels(parsed)).toStrictEqual([
      expect.stringMatching(/^Replaced <project_context>/),
      'Added <addendum>',
    ]);
    const piRows = parsed.sections.filter(
      (entry) => !entry.label.startsWith('Extensions') && !entry.tools,
    );
    expect(piRows.map((entry) => entry.content ?? '').join('')).not.toContain(
      'Extension appended text',
    );
  });

  // F3: a constant reminder an earlier context_with_system handler puts in every request
  // is an extension change.
  it('counts text an earlier context handler adds to every request', async () => {
    const harness = await mount();
    await request(harness, {
      transform: ([state, message]) => [
        state!,
        fromAny<Message, unknown>({ ...message!, content: [text('ALWAYS '), text('hello')] }),
      ],
    });
    const { parsed } = await harness.open();
    const added = section(parsed, 'Extensions')?.children?.filter((child) =>
      child.label.startsWith('Added to the conversation'),
    );
    expect(added?.map((child) => child.content?.trim())).toStrictEqual(['ALWAYS']);
  });

  // F3: Pi's converter replaces images with a placeholder when blockImages is set; that
  // is Pi's own conversation, not an extension's.
  it("does not count Pi's blocked-image placeholder", async () => {
    const harness = await mount({ images: { blockImages: true } });
    await request(harness, {
      content: [text('hello'), { type: 'image', data: 'AAAA', mimeType: 'image/png' }],
      converted: [text('hello'), text('Image reading is disabled.')],
    });
    const { parsed } = await harness.open();
    expect(changeLabels(parsed)).toStrictEqual([]);
  });

  // F3: text a handler wraps around the user's message is counted once, without the
  // user's own text.
  it("counts a wrapper around the user's text without the user's text", async () => {
    const harness = await mount();
    await request(harness, {
      editPayload: (payload) => {
        const messages: { content: { text: string }[] }[] = fromAny(payload.messages);
        messages[0]!.content[0]!.text = 'PREFIX hello SUFFIX';
      },
    });
    const { parsed } = await harness.open();
    const contents = section(parsed, 'Extensions')?.children?.map((child) => child.content?.trim());
    expect(contents).toStrictEqual(['PREFIX', 'SUFFIX']);
  });

  // F4: with native mid-conversation tool changes, Anthropic keeps the original tools at
  // the top level with a placeholder and adds tool_addition/tool_removal blocks; the
  // Tools row counts all of it.
  it('counts the tool history an in-place request sends', async () => {
    const harness = await mount();
    const head: SystemMessage = {
      role: 'system',
      content: '',
      sections: buildSystemPromptSections(normalizeBuildSystemPromptOptions(BASE_INPUT)),
      toolsAdded: TOOLS,
      timestamp: 0,
    };
    const fresh: Tool = {
      name: 'grep',
      description: 'Search files.',
      parameters: { type: 'object', properties: {} },
    };
    const patch: SystemMessage = {
      role: 'system',
      content: '',
      toolsRemoved: [{ name: 'read' }],
      toolsAdded: [fresh],
      timestamp: 2,
    };
    const messages: Message[] = [head, user([text('hello')]), patch, user([text('next')], 3)];
    await harness.hook('before_agent_start')({
      type: 'before_agent_start',
      prompt: 'next',
      systemPromptOptions: normalizeBuildSystemPromptOptions(BASE_INPUT),
    });
    for (const message of messages) {
      harness.session.appendMessage(fromAny(message));
    }
    await harness.hook('context_with_system')({
      type: 'context_with_system',
      messages,
    });
    const payload: {
      tools: unknown[];
      messages: { content: string | { type?: string }[] }[];
    } = fromAny(await capturePayload(messages, true));
    await harness.hook('before_provider_request')({ type: 'before_provider_request', payload });
    const blocks = payload.messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter(
            (block) => block.type === 'tool_addition' || block.type === 'tool_removal',
          )
        : [],
    );
    expect(blocks.length).toBeGreaterThan(0);
    const sent =
      estimateTokens(JSON.stringify(payload.tools)) +
      blocks.reduce(
        (sum: number, block: unknown) => sum + estimateTokens(JSON.stringify(block)),
        0,
      );

    const { parsed } = await harness.open();
    const tools = parsed.sections.find((entry) => entry.tools);
    expect(tools?.tokens).toBe(sent);
    expect(tools?.children?.reduce((sum, child) => sum + child.tokens, 0)).toBe(sent);
  });

  // F5: the loadout runs again on each turn; a declaration hidden on the first turn and
  // declared on a later one is in that request's Tools row.
  it('takes hidden declarations from each request, not from the start of the run', async () => {
    const harness = await mount();
    await request(harness, { hidden: ['read'], payloadTools: TOOLS });
    const { parsed } = await harness.open();
    expect(
      parsed.sections.find((entry) => entry.tools)?.tools?.active.map((tool) => tool.name),
    ).toContain('read');
  });

  // F6: the report's tool toggles change Pi's live tools, one tool at a time; reopening
  // the report after a request never undoes an earlier toggle.
  it('keeps an earlier tool toggle when the report is reopened after a request', async () => {
    const harness = await mount();
    await request(harness);

    const drive = async (keys: string[]): Promise<void> => {
      const overlay = await openOverlay(harness);
      for (const key of keys) {
        overlay.handleInput(key);
      }
    };
    // Up from the first row wraps to the last one, the Tools row.
    const toTools = ['\u001B[A', '\r'];

    await drive([...toTools, '\r']);
    expect(harness.live).toStrictEqual(['bash']);
    await drive([...toTools, '\u001B[B', '\r']);
    expect(harness.live).toStrictEqual([]);
  });

  // Root's live finding: before the first message the Tools row uses registry
  // descriptions, which prepareLoadout hooks may rewrite for the request.
  it('marks the Tools figure before the first message as provisional', async () => {
    const harness = await mount();
    const { parsed } = await harness.open();
    const tools = parsed.sections.find((entry) => entry.tools);
    expect(tools?.label).toMatch(/provisional/i);
    expect(tools?.note).toMatch(/prepareLoadout|per request/i);
  });

  // F7 and root's note: the usage note calls the gap a difference that includes the
  // tokenizer difference.
  it('describes the provider usage gap as a difference that includes tokenizers', async () => {
    const harness = await mount();
    await request(harness);
    await harness.hook('message_end')({
      type: 'message_end',
      message: { role: 'assistant', usage: { input: 9000, cacheRead: 0, cacheWrite: 0 } },
    });
    const { options } = await harness.open();
    const usage = options.notes?.find((note) => note.startsWith('Provider counted'));
    expect(usage).toMatch(/difference/i);
    expect(usage).toMatch(/tokenizer/i);
    expect(usage).not.toMatch(/unexplained/i);
  });
});

const ALPHA_SKILL = {
  name: 'alpha',
  description: 'Use alpha for alpha work.',
  filePath: '/skills/alpha/SKILL.md',
  baseDir: '/skills/alpha',
  sourceInfo: {
    path: '/skills/alpha/SKILL.md',
    source: 'local',
    scope: 'user' as const,
    origin: 'top-level' as const,
  },
  disableModelInvocation: false,
};

function conversationContents(parsed: ParsedPrompt): (string | undefined)[] {
  return (
    section(parsed, 'Extensions')
      ?.children?.filter((child) => child.label.startsWith('Added to the conversation'))
      .map((child) => child.content) ?? []
  );
}

describe('Request Snapshot closure regressions', () => {
  beforeEach(() => {
    SHOW_REPORT_MOCK.mockReset();
    SHOW_REPORT_MOCK.mockResolvedValue(undefined);
  });

  // F1: the payload is copied when it is recorded. A handler that keeps the object and
  // changes it after the request was sent changes nothing in the report.
  it('keeps the payload as it was sent when a handler changes it afterwards', async () => {
    const harness = await mount();
    const payload = await request(harness);
    const before = await harness.open();
    const system: unknown[] = fromAny(payload.system);
    system.push(text('AFTER SEND'));
    const messages: { content: unknown[] }[] = fromAny(payload.messages);
    messages[0]?.content.push(text('LATE'));
    const after = await harness.open();
    expect(changeLabels(after.parsed)).toStrictEqual(changeLabels(before.parsed));
    expect(after.parsed.totalTokens).toBe(before.parsed.totalTokens);
  });

  // F1: Anthropic and Bedrock call onPayload again when they retry a rejected strict-tool
  // request; the payload sent last is the request's.
  it('measures the last payload of a request that is retried', async () => {
    const harness = await mount();
    const strict = await request(harness, {
      editPayload: (payload) => {
        const tools: Record<string, unknown>[] = fromAny(payload.tools);
        payload.tools = tools.map((tool) => ({ ...tool, strict: true }));
      },
    });
    const strictTools: Record<string, unknown>[] = fromAny(strict.tools);
    const retried = {
      ...strict,
      tools: strictTools.map((tool) =>
        Object.fromEntries(Object.entries(tool).filter(([key]) => key !== 'strict')),
      ),
    };
    await harness.hook('before_provider_request')({
      type: 'before_provider_request',
      payload: retried,
    });
    const { parsed } = await harness.open();
    expect(parsed.sections.find((entry) => entry.tools)?.tokens).toBe(
      estimateTokens(JSON.stringify(retried.tools)),
    );
  });

  // F1: later handlers stay unobserved, so the header does not claim every change.
  it('does not claim that the total holds every extension change', async () => {
    const harness = await mount();
    await request(harness);
    const { options } = await harness.open();
    expect(options.notes?.[0]).not.toMatch(/including extension changes/i);
    expect(options.notes?.join(' ')).toMatch(/load after pi-token-burden/i);
  });

  // F2: the baseline is the request's. Setting a skill to Manual after the request does
  // not turn the request's own catalog into an extension change.
  it("keeps the request's skill baseline when a skill is set to Manual afterwards", async () => {
    const harness = await mount({}, { ...BASE_INPUT, skills: [ALPHA_SKILL] });
    await request(harness);
    const before = await harness.open();
    writeFileSync(
      join(harness.agentDir, 'pi-token-burden.json'),
      JSON.stringify({ skills: { 'disable-model-invocation': { alpha: true } } }),
    );
    const after = await harness.open();
    expect(changeLabels(before.parsed)).toStrictEqual([]);
    expect(changeLabels(after.parsed)).toStrictEqual([]);
    expect(after.parsed.totalTokens).toBe(before.parsed.totalTokens);
  });

  // F2: Pi's base options are taken with the request (here the report was opened before,
  // which gives pi-token-burden Pi's getter), not when the report opens.
  it("keeps the request's Pi baseline when Pi's base options change afterwards", async () => {
    const harness = await mount();
    await harness.open();
    await request(harness);
    harness.setBase({ ...BASE_INPUT, appendSystemPrompt: 'Changed after the request.' });
    const { parsed } = await harness.open();
    expect(changeLabels(parsed)).toStrictEqual([]);
  });

  // F3: an injected text that contains the user's text is kept whole.
  it("keeps injected text whole when it contains the user's text", async () => {
    const harness = await mount();
    await request(harness, {
      transform: ([state, message]) => [
        state!,
        fromAny<Message, unknown>({
          ...message!,
          content: [text('<note>hello world</note>'), text('hello')],
        }),
      ],
    });
    const { parsed } = await harness.open();
    expect(conversationContents(parsed)).toStrictEqual(['<note>hello world</note>']);
  });

  // F3: everything extensions add to the last request counts, also text that depends on
  // the conversation, labelled as the last request's.
  it('counts text an extension adds to the last request only, by its whole text', async () => {
    const harness = await mount();
    await request(harness, {
      transform: ([state, message]) => [
        state!,
        message!,
        fromAny<Message, unknown>({ ...message!, content: [text('Triggered by hello: secrets')] }),
      ],
    });
    const { parsed } = await harness.open();
    expect(conversationContents(parsed)).toStrictEqual(['Triggered by hello: secrets']);
    expect(changeLabels(parsed)[0]).toMatch(/^Added to the conversation \(last request\)/);
  });

  // F3: the pi-messages API sends Pi's transcript itself, under payload.context.messages.
  it('reads the conversation of a pi-messages request', async () => {
    const harness = await mount();
    await request(harness, {
      piMessages: true,
      transform: ([state, message]) => [
        state!,
        fromAny<Message, unknown>({ ...message!, content: [text('ALWAYS '), text('hello')] }),
      ],
    });
    const { parsed } = await harness.open();
    expect(conversationContents(parsed).map((content) => content?.trim())).toStrictEqual([
      'ALWAYS',
    ]);
  });

  // F4: OpenAI Responses sends Pi's incremental-tools and removal notices as developer
  // messages; they are tool history, counted in Tools, not extension changes.
  it('counts the OpenAI Responses tool notices with the tools, not the extensions', async () => {
    const head: SystemMessage = {
      role: 'system',
      content: '',
      sections: PLAIN_SECTIONS,
      toolsAdded: TOOLS,
      timestamp: 0,
    };
    const grep: Tool = {
      name: 'grep',
      description: 'Search files.',
      parameters: { type: 'object', properties: {} },
    };
    const patch: SystemMessage = {
      role: 'system',
      content: '',
      toolsRemoved: [{ name: 'read' }],
      toolsAdded: [grep],
      timestamp: 2,
    };
    const messages: Message[] = [head, user([text('hello')]), patch, user([text('next')], 3)];
    const payload = await capturePayload(messages, true, getModel('openai', 'gpt-5'), {
      supportsAdditionalTools: true,
    });
    const payloadTools = readPayloadTools(payload);
    const report = buildRequestReport({
      piSections: PLAIN_SECTIONS,
      requestMessages: messages,
      forcedPrompt: undefined,
      hiddenTools: [],
      inPlaceSystemMessages: true,
      payload: readPayloadTexts(payload),
      ...(payloadTools ? { payloadTools } : {}),
      piConversation: ['hello', 'next'],
    });
    expect(report.extensions.children).toStrictEqual([]);
    expect(report.toolWire?.content).toContain('incremental tools update');
    expect(report.toolWire?.content).toContain('no longer available');
  });

  // F5: hidden declarations of a pi-messages request come from its own transcript.
  it('takes hidden declarations from a pi-messages request', async () => {
    const harness = await mount();
    await request(harness, { hidden: ['read'], payloadTools: TOOLS, piMessages: true });
    const { parsed } = await harness.open();
    const tools = parsed.sections.find((entry) => entry.tools);
    expect(tools?.tools?.active.map((tool) => tool.name)).toContain('read');
    expect(tools?.label).not.toMatch(/inferred/i);
  });

  // F5: a payload shape pi-token-burden cannot read gives no certainty about the tools.
  it('marks the Tools row as inferred for a request it cannot read', async () => {
    const harness = await mount();
    await request(harness, {
      editPayload: (payload) => {
        for (const key of Object.keys(payload)) {
          delete payload[key];
        }
        payload.custom = 'shape';
      },
    });
    const { parsed } = await harness.open();
    expect(parsed.sections.find((entry) => entry.tools)?.label).toMatch(/inferred/i);
  });

  // F8: the header keeps both halves of a replacement.
  it('keeps the added and removed tokens of a replacement in the Extensions header', async () => {
    const harness = await mount();
    await request(harness, {
      edit: (options) => {
        options.sections = { ...options.sections, docs: 'Replacement docs.' };
      },
    });
    const { parsed } = await harness.open();
    const extensions = section(parsed, 'Extensions');
    const replaced = extensions?.children?.find((child) => child.label.startsWith('Replaced'));
    const [, removed, added] = /\(−(\d+) \+(\d+)\)/.exec(replaced?.label ?? '') ?? [];
    expect(removed).toBeDefined();
    expect(extensions?.label).toBe(`Extensions [+${added ?? ''} −${removed ?? ''}]`);
  });

  // F9: after a request the rows are the request's. A tool toggle leaves them and the
  // total as measured and shows its effect as an estimate of the next request.
  it('keeps the measured rows and total after a tool toggle and shows a next-request estimate', async () => {
    const harness = await mount();
    await request(harness);
    const overlay = await openOverlay(harness);
    const before = screen(overlay);
    overlay.handleInput('\u001B[A');
    overlay.handleInput('\r');
    overlay.handleInput('\r'); // turn off the largest tool, read
    overlay.handleInput('\u001B');
    const after = screen(overlay);
    expect(harness.live).toStrictEqual(['bash']);
    const totalLine = (view: string): string | undefined =>
      view.split('\n').find((line) => line.includes('o200k-base tokens est.'));
    const toolsLine = (view: string): string | undefined =>
      view.split('\n').find((line) => line.includes('Tools ['));
    expect(totalLine(after)).toBe(totalLine(before));
    expect(toolsLine(after)).toBe(toolsLine(before));
    // In place, turning a tool off adds a patch and a tool_removal block: the sign follows
    // the API ('In-place prompt updates' pins the numbers).
    expect(after).toMatch(/Next request \(estimate\): [\d,]+ tokens \([+−]\d+\)/);
  });

  // F9: a saved skill change does not alter the measured request either.
  it('keeps the measured total after a skill change is saved, with a next-request estimate', async () => {
    // A collapsing model re-renders the catalog in the one prompt; in-place models add a
    // patch instead ('In-place prompt updates').
    const harness = await mount({}, BASE_INPUT, COLLAPSED_MODEL);
    const skillDir = join(harness.agentDir, 'skills', 'alpha');
    mkdirSync(skillDir, { recursive: true });
    const filePath = join(skillDir, 'SKILL.md');
    writeFileSync(
      filePath,
      '---\nname: alpha\ndescription: Use alpha for alpha work.\n---\n# Alpha\n',
    );
    harness.setBase({
      ...BASE_INPUT,
      skills: [
        {
          ...ALPHA_SKILL,
          filePath,
          baseDir: skillDir,
          sourceInfo: { ...ALPHA_SKILL.sourceInfo, path: filePath },
        },
      ],
    });
    await request(harness);
    const { parsed } = await harness.open();
    const skillsRow = parsed.sections.findIndex((entry) => entry.label.startsWith('Agent skills'));
    expect(skillsRow).toBeGreaterThan(-1);
    const overlay = await openOverlay(harness);
    const before = screen(overlay);
    for (let index = 0; index < skillsRow; index += 1) {
      overlay.handleInput('\u001B[B');
    }
    overlay.handleInput('\r'); // skill view
    overlay.handleInput('\r'); // alpha: Enabled -> Manual
    overlay.handleInput('\u0013'); // ctrl+s
    overlay.handleInput('\u001B');
    const after = screen(overlay);
    const totalLine = (view: string): string | undefined =>
      view.split('\n').find((line) => line.includes('o200k-base tokens est.'));
    expect(totalLine(after)).toBe(totalLine(before));
    expect(after).toMatch(/Next request \(estimate\): [\d,]+ tokens \(−\d+\)/);
  });

  // Live-check finding: tools whose declarations prepareLoadout hides (codemode hides read
  // and bash) stay selected when the overlay toggles a listed tool, so the estimate keeps
  // the skill catalog Pi still renders.
  it('keeps hidden tools selected in the next-request estimate of a tool toggle', async () => {
    const harness = await mount({}, BASE_INPUT, COLLAPSED_MODEL);
    const skillDir = join(harness.agentDir, 'skills', 'alpha');
    mkdirSync(skillDir, { recursive: true });
    const filePath = join(skillDir, 'SKILL.md');
    writeFileSync(
      filePath,
      '---\nname: alpha\ndescription: Use alpha for alpha work.\n---\n# Alpha\n',
    );
    harness.setBase({
      ...BASE_INPUT,
      skills: [
        {
          ...ALPHA_SKILL,
          filePath,
          baseDir: skillDir,
          sourceInfo: { ...ALPHA_SKILL.sourceInfo, path: filePath },
        },
      ],
    });
    await request(harness, { hidden: ['read'] });
    const { parsed } = await harness.open();
    const skills = section(parsed, 'Agent skills');
    expect(skills?.tokens).toBeGreaterThan(0);
    const overlay = await openOverlay(harness);
    overlay.handleInput('\u001B[A');
    overlay.handleInput('\r');
    overlay.handleInput('\r'); // turn off bash, the only listed tool; read stays hidden
    overlay.handleInput('\u001B');
    expect(harness.live).toStrictEqual(['read']);
    // The request() fixture serializes with the in-place Anthropic compat, which adds a
    // tool_removal block: the change can have either sign. Dropping the catalog would cost
    // more than its tokens.
    const delta = /Next request \(estimate\): [\d,]+ tokens \([+−]([\d,]+)\)/.exec(
      screen(overlay),
    )?.[1];
    expect(Number(delta?.replaceAll(',', ''))).toBeLessThan(skills?.tokens ?? 0);
  });

  // F10: the usage cross-check counts the conversation without the text extensions added
  // to it, which the Extensions row already counts.
  it('counts injected conversation text once in the usage cross-check', async () => {
    const harness = await mount();
    await request(harness, {
      transform: ([state, message]) => [
        state!,
        fromAny<Message, unknown>({ ...message!, content: [text('ALWAYS '), text('hello')] }),
      ],
    });
    await harness.hook('message_end')({
      type: 'message_end',
      message: { role: 'assistant', usage: { input: 9000, cacheRead: 0, cacheWrite: 0 } },
    });
    const { options } = await harness.open();
    const usage = options.notes?.find((note) => note.startsWith('Provider counted')) ?? '';
    const conversation = /plus ~([\d,]+) of conversation/.exec(usage)?.[1];
    expect(conversation).toBe(String(estimateTokens('hello')));
  });
});

// Live finding (Anthropic Opus, in-place system messages): when a section changes mid-session,
// Pi keeps the session's first system message (the head) as it was and sends the new section
// in a patch. Pi's rows must describe the head that was sent, Prompt updates each patch.
describe('In-place prompt updates', () => {
  const IN_PLACE_MODEL: Model<Api> = {
    ...MODEL,
    compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
  };

  beforeEach(() => {
    SHOW_REPORT_MOCK.mockReset();
    SHOW_REPORT_MOCK.mockResolvedValue(undefined);
  });

  interface AnthropicPayload {
    system?: { text: string }[];
    messages: { role: string; content: string | { type: string; text?: string }[] }[];
  }

  /** The o200k tokens of every system text the payload sends: its head and each patch. */
  function sentSystemTokens(payload: AnthropicPayload): number {
    const patches = payload.messages.flatMap((message) =>
      message.role === 'system' && Array.isArray(message.content)
        ? message.content.flatMap((block) =>
            block.type === 'text' && block.text ? [block.text] : [],
          )
        : [],
    );
    return [...(payload.system ?? []).map((block) => block.text), ...patches].reduce(
      (sum, value) => sum + estimateTokens(value),
      0,
    );
  }

  /** Skills alpha and beta on disk and in Pi's base options. */
  async function mountWithSkills(): Promise<Harness> {
    const harness = await mount({}, BASE_INPUT, IN_PLACE_MODEL);
    const skills = ['alpha', 'beta'].map((name) => {
      const skillDir = join(harness.agentDir, 'skills', name);
      mkdirSync(skillDir, { recursive: true });
      const filePath = join(skillDir, 'SKILL.md');
      writeFileSync(
        filePath,
        `---\nname: ${name}\ndescription: Use ${name} for ${name} work.\n---\n# ${name}\n`,
      );
      return {
        ...ALPHA_SKILL,
        name,
        description: `Use ${name} for ${name} work.`,
        filePath,
        baseDir: skillDir,
        sourceInfo: { ...ALPHA_SKILL.sourceInfo, path: filePath },
      };
    });
    harness.setBase({ ...BASE_INPUT, skills });
    return harness;
  }

  /**
   * One run as Pi sends it to an in-place model: the run's prompt sections are diffed
   * against the transcript's replayed sections (Pi's _preparePromptAndToolLoadout), the
   * first request gets the head, later ones a patch after the user's message; the payload
   * is pi-ai's real Anthropic serialization.
   */
  async function send(
    harness: Harness,
    transcript: Saved[],
    prompt: string,
    {
      edit,
      headFirst = false,
      model,
    }: {
      /** Edits handlers make to the run's prompt options in before_agent_start. */
      edit?: (options: BuildSystemPromptOptions) => void;
      /** Serialize with this catalog model and its own compat (default: IN_PLACE_MODEL's). */
      model?: Model<Api>;
      /**
       * A context_with_system handler after pi-token-burden moves Pi's first system message
       * first and strips its <docs> section, as pi-better-skills does.
       */
      headFirst?: boolean;
    } = {},
  ): Promise<{ payload: AnthropicPayload; update: SystemMessage | undefined }> {
    const options = normalizeBuildSystemPromptOptions(harness.baseInput());
    await harness.hook('before_agent_start')({
      type: 'before_agent_start',
      prompt,
      systemPromptOptions: options,
    });
    edit?.(options);
    options.selectedTools = [...harness.live];
    const sections = diffSystemPromptSections(
      getCurrentSystemMessage(transcript)?.sections ?? {},
      buildSystemPromptSections(options),
    );
    const first = !transcript.some((entry) => entry.role === 'system');
    // Pi's agent loop declares the loadout's tool changes on the run's system message
    // (declareToolChanges): additions, removals and redefinitions against the transcript.
    const tools = getToolStateChanges(
      getCurrentTools(fromAny(transcript)),
      harness.live.flatMap((name) => TOOLS.filter((tool) => tool.name === name)),
    );
    const toolFields = {
      ...(tools.toolsAdded.length > 0 ? { toolsAdded: tools.toolsAdded } : {}),
      ...(tools.toolsRemoved.length > 0 ? { toolsRemoved: tools.toolsRemoved } : {}),
    };
    const update: SystemMessage | undefined =
      sections || Object.keys(toolFields).length > 0
        ? {
            role: 'system',
            content: '',
            ...(sections ? { sections } : {}),
            ...toolFields,
            timestamp: transcript.length + 1,
          }
        : undefined;
    const message = user([text(prompt)], transcript.length + 2);
    const added = first ? [update, message] : [message, update];
    for (const entry of added) {
      if (entry) {
        transcript.push(entry);
        harness.session.appendMessage(fromAny(entry));
      }
    }
    await harness.hook('context_with_system')({
      type: 'context_with_system',
      messages: [...transcript],
    });
    // Pi's converter sends a custom message as a user message.
    const head = transcript.findIndex((entry) => entry.role === 'system');
    const moved = transcript[head];
    const ordered =
      headFirst && head > 0 && moved?.role === 'system'
        ? [
            {
              ...moved,
              sections: Object.fromEntries(
                Object.entries(moved.sections ?? {}).filter(([name]) => name !== 'docs'),
              ),
            },
            ...transcript.slice(0, head),
            ...transcript.slice(head + 1),
          ]
        : transcript;
    const converted = ordered.flatMap((entry): Message[] => {
      if (!entry) {
        return [];
      }
      return [entry.role === 'custom' ? user([text(entry.content)], entry.timestamp) : entry];
    });
    const payload: AnthropicPayload = fromAny(
      model ? await capturePayload(converted, false, model) : await capturePayload(converted, true),
    );
    await harness.hook('before_provider_request')({ type: 'before_provider_request', payload });
    return { payload, update };
  }

  function setManual(harness: Harness, names: string[]): void {
    writeFileSync(
      join(harness.agentDir, 'pi-token-burden.json'),
      JSON.stringify({
        skills: {
          'disable-model-invocation': Object.fromEntries(names.map((name) => [name, true])),
        },
      }),
    );
  }

  it("shows the head that was sent in Pi's rows and each patch under Prompt updates", async () => {
    const harness = await mountWithSkills();
    const transcript: Message[] = [];
    await send(harness, transcript, 'ok');
    setManual(harness, ['alpha']);
    const { payload, update } = await send(harness, transcript, 'ok again');
    expect(Object.keys(update?.sections ?? {})).toStrictEqual(['skills']);

    const { parsed } = await harness.open();
    const skills = section(parsed, 'Agent skills');
    // The head still lists alpha: the request sent both skills there.
    expect(skills?.label).toContain('2 model-visible');
    expect(skills?.content).toContain('<name>alpha</name>');
    const updates = section(parsed, 'Prompt updates');
    expect(updates?.tokens).toBe(estimateTokens(renderSystemMessageUpdate(fromAny(update))));
    expect(updates?.children?.map((child) => child.label)).toStrictEqual([
      'Updated <skills>: 1 skill removed',
    ]);
    expect(updates?.note).toContain('Updated <skills>: 1 skill removed (alpha)');
    expect(changeLabels(parsed)).toStrictEqual([]);
    const tools = parsed.sections.find((entry) => entry.tools);
    expect(parsed.totalTokens - (tools?.tokens ?? 0)).toBe(sentSystemTokens(payload));
    expect(parsed.sections.reduce((sum, entry) => sum + entry.tokens, 0)).toBe(parsed.totalTokens);
  });
  // Live finding (Opus, in-place): two /skill: messages came before Pi's first system message,
  // that head held sections extensions add, and after /reload Pi re-sent <skills> because two
  // descriptions lost a trailing newline. The base row read "[replaced by extension] 0 tokens"
  // and the patch looked as if every skill had changed.
  /** Two runs as in the live finding: a skill message, then the head, then a <skills> patch. */
  async function sendAfterSkillMessage(
    harness: Harness,
    headFirst: boolean,
  ): Promise<{ payload: AnthropicPayload; update: SystemMessage | undefined }> {
    const skillMessage: Saved = {
      role: 'custom',
      customType: 'skill',
      content: '<skill name="alpha">Alpha body.</skill>',
      display: true,
      timestamp: 0,
    };
    harness.session.appendMessage(fromAny(skillMessage));
    const transcript: Saved[] = [skillMessage];
    await send(harness, transcript, 'ok', { headFirst });
    return send(harness, transcript, 'ok', { headFirst });
  }

  // pi-better-skills moves Pi's first system message before its skill messages in its own
  // context_with_system handler, which can run after pi-token-burden's: the provider then
  // gets the head as the prompt, without section headers, and without <docs>, which the
  // report sees only in the payload.
  it('counts no section headers when a later handler sends the head as the prompt', async () => {
    const harness = await mount({}, BASE_INPUT, IN_PLACE_MODEL);
    const { payload } = await sendAfterSkillMessage(harness, true);

    const { parsed } = await harness.open();
    expect(section(parsed, 'Prompt updates')).toBeUndefined();
    expect(changeLabels(parsed)).toStrictEqual(['Removed in the provider request (system text)']);
    const tools = parsed.sections.find((entry) => entry.tools);
    expect(parsed.totalTokens - (tools?.tokens ?? 0)).toBe(sentSystemTokens(payload));
  });

  it("measures Pi's first prompt after earlier messages and names only the skills a patch changed", async () => {
    const harness = await mount({}, BASE_INPUT, IN_PLACE_MODEL);
    const skillsWith = (trailing: string) =>
      ['alpha', 'beta', 'gamma'].map((name) => ({
        ...ALPHA_SKILL,
        name,
        description: `Use ${name} for ${name} work.${name === 'gamma' ? '' : trailing}`,
        filePath: `/skills/${name}/SKILL.md`,
        baseDir: `/skills/${name}`,
      }));
    const headInput = { ...BASE_INPUT, skills: skillsWith('\n') };
    harness.setBase(headInput);
    const addReplyStyle = (options: BuildSystemPromptOptions): void => {
      options.sections = { ...options.sections, reply_style: 'Use status pills.' };
    };
    const skillMessage: Saved = {
      role: 'custom',
      customType: 'skill',
      content: '<skill name="alpha">Alpha body.</skill>',
      display: true,
      timestamp: 0,
    };
    harness.session.appendMessage(fromAny(skillMessage));
    const transcript: Saved[] = [skillMessage];
    await send(harness, transcript, 'ok', { edit: addReplyStyle });
    harness.setBase({ ...BASE_INPUT, skills: skillsWith('') });
    const { payload, update } = await send(harness, transcript, 'ok', { edit: addReplyStyle });
    expect(Object.keys(update?.sections ?? {})).toStrictEqual(['skills']);

    const { parsed } = await harness.open();
    const pi = buildSystemPromptSections(
      normalizeBuildSystemPromptOptions({ ...headInput, selectedTools: ['read', 'bash'] }),
    );
    const base = section(parsed, 'System prompt');
    expect(base?.label).toBe('System prompt [built-in SYSTEM.md]');
    expect(base?.tokens).toBe(
      estimateTokens([pi.preamble, pi.tools, pi.rules, pi.docs].join('\n\n')),
    );
    expect(changeLabels(parsed)).toStrictEqual(['Added <reply_style>']);
    const updatesRow = section(parsed, 'Prompt updates');
    const updates = updatesRow?.children ?? [];
    const skillsUpdate = updates.find((entry) => entry.label.startsWith('Updated <skills>'));
    // The row says what changed in a label the 80-column overlay shows whole; the drill-in
    // note names the skills and says why the whole section costs tokens.
    expect(skillsUpdate?.label).toBe('Updated <skills>: 2 descriptions changed');
    expect(updatesRow?.note).toContain(
      'Updated <skills>: 2 skill descriptions changed (alpha, beta), whitespace only; Pi re-sends the whole section.',
    );
    expect(updatesRow?.note).not.toContain('gamma');
    expect(skillsUpdate?.tokens).toBe(estimateTokens(renderSystemMessageUpdate(fromAny(update))));
    expect(skillsUpdate?.content).toBe(renderSystemMessageUpdate(fromAny(update)));
    const tools = parsed.sections.find((entry) => entry.tools);
    expect(parsed.totalTokens - (tools?.tokens ?? 0)).toBe(sentSystemTokens(payload));
    expect(parsed.sections.reduce((sum, entry) => sum + entry.tokens, 0)).toBe(parsed.totalTokens);
  });

  // The next request keeps the head and the patches sent so far and adds a patch for the
  // new catalog: the estimate after a skill change is that request's measured total.
  it('estimates a skill change as the patch the next request adds', async () => {
    const harness = await mountWithSkills();
    const transcript: Message[] = [];
    await send(harness, transcript, 'ok');
    setManual(harness, ['alpha']);
    await send(harness, transcript, 'ok again');
    const { parsed } = await harness.open();
    const skillsRow = parsed.sections.findIndex((entry) => entry.label.startsWith('Agent skills'));
    const overlay = await openOverlay(harness);
    for (let index = 0; index < skillsRow; index += 1) {
      overlay.handleInput('\u001B[B');
    }
    overlay.handleInput('\r'); // skill view
    const skillView = screen(overlay);
    // Modes are the catalog the model has now: alpha is Manual, beta Enabled.
    expect(skillView).toMatch(/◐ {2}alpha/);
    expect(skillView).toMatch(/● {2}beta/);
    overlay.handleInput('\u001B[B');
    overlay.handleInput('\r'); // beta: Enabled -> Manual
    overlay.handleInput('\u0013'); // ctrl+s
    overlay.handleInput('\u001B');
    const estimate = /Next request \(estimate\): ([\d,]+) tokens/.exec(screen(overlay))?.[1];

    await send(harness, transcript, 'third');
    const next = await harness.open();
    expect(
      section(next.parsed, 'Prompt updates')?.children?.map((child) => child.label),
    ).toStrictEqual(['Updated <skills>: 1 skill removed', 'Removed <skills>']);
    expect(Number(estimate?.replaceAll(',', ''))).toBe(next.parsed.totalTokens);
  });

  /** Up from the first row wraps to the last one, the Tools row; Enter opens the Tools view. */
  const TOOLS_VIEW = ['\u001B[A', '\r'];

  /** The overlay's next-request estimate, or the measured total when it shows none. */
  function estimateOf(overlay: Overlay, measured: number): number {
    overlay.handleInput('\u001B');
    const value = /Next request \(estimate\): ([\d,]+) tokens/.exec(screen(overlay))?.[1];
    return value === undefined ? measured : Number(value.replaceAll(',', ''));
  }

  async function overlayAfter(harness: Harness, keys: readonly string[]): Promise<Overlay> {
    const overlay = await openOverlay(harness);
    for (const key of keys) {
      overlay.handleInput(key);
    }
    return overlay;
  }

  // Verifier D (live, Chat Completions on zai and 9router, OpenAI Responses on gpt-6-luna):
  // after a tool toggle the estimate is the next request as Pi and pi-ai send it. Chat
  // Completions replays the whole prompt, so the tool's line leaves <tools> (and its rule
  // <rules>) and the tools list gets shorter; OpenAI Responses and Anthropic keep their
  // declarations and add a <tools>/<rules> patch and a removal notice or tool_removal block.
  it.each([
    ['Chat Completions, prompt replayed', getModel('zai', 'glm-5.3-flash')],
    ['OpenAI Responses, in place', getModel('openai', 'gpt-6-luna')],
    ['Anthropic, in place', MODEL],
  ])('estimates turning a tool off and on again as the next request (%s)', async (_api, model) => {
    const harness = await mount({}, BASE_INPUT, model);
    const transcript: Saved[] = [];
    await send(harness, transcript, 'one', { model });
    const first = await harness.open();
    const off = await overlayAfter(harness, [...TOOLS_VIEW, '\u001B[B', '\r']); // bash off
    expect(harness.live).toStrictEqual(['read']);
    const offEstimate = estimateOf(off, first.parsed.totalTokens);
    await send(harness, transcript, 'two', { model });
    const second = await harness.open();
    expect(second.parsed.totalTokens).not.toBe(first.parsed.totalTokens);
    expect(offEstimate).toBe(second.parsed.totalTokens);

    // Expand Inactive, then bash on.
    const on = await overlayAfter(harness, [...TOOLS_VIEW, '\u001B[B', '\r', '\u001B[B', '\r']);
    expect(harness.live).toStrictEqual(['read', 'bash']);
    const onEstimate = estimateOf(on, second.parsed.totalTokens);
    await send(harness, transcript, 'three', { model });
    const third = await harness.open();
    expect(onEstimate).toBe(third.parsed.totalTokens);
  });

  /** Skills alpha, beta and gamma on disk and in Pi's base options. */
  async function mountThree(model: Model<Api> = IN_PLACE_MODEL): Promise<Harness> {
    const harness = await mount({}, BASE_INPUT, model);
    const skills = ['alpha', 'beta', 'gamma'].map((name) => {
      const skillDir = join(harness.agentDir, 'skills', name);
      mkdirSync(skillDir, { recursive: true });
      const filePath = join(skillDir, 'SKILL.md');
      writeFileSync(
        filePath,
        `---\nname: ${name}\ndescription: Use ${name} for ${name} work.\n---\n# ${name}\n`,
      );
      return {
        ...ALPHA_SKILL,
        name,
        description: `Use ${name} for ${name} work.`,
        filePath,
        baseDir: skillDir,
        sourceInfo: { ...ALPHA_SKILL.sourceInfo, path: filePath },
      };
    });
    harness.setBase({ ...BASE_INPUT, skills });
    return harness;
  }

  /** Another extension rewrites every skill description in before_agent_start. */
  const rewriteDescriptions = (options: BuildSystemPromptOptions): void => {
    options.skills = options.skills?.map((entry) => ({
      ...entry,
      description: `${entry.description} (tagged by ext)`,
    }));
  };

  /** Keys from the first row to the skill view. */
  function toSkillView(parsed: ParsedPrompt): string[] {
    const row = parsed.sections.findIndex((entry) => entry.label.startsWith('Agent skills'));
    expect(row).toBeGreaterThan(-1);
    return [...Array.from({ length: row }, () => '\u001B[B'), '\r'];
  }

  // Review F2 (reviewer's REPRO F2): a skill cycled back to its saved state changes nothing
  // Pi sends next, also when another extension edits the catalog on every run.
  it.each([
    ['in place', IN_PLACE_MODEL],
    ['prompt replayed', COLLAPSED_MODEL],
  ])('estimates +0 for a skill cycled back to its saved state (%s)', async (_api, model) => {
    const harness = await mountThree(model);
    const transcript: Message[] = [];
    await send(harness, transcript, 'one', { edit: rewriteDescriptions, model });
    const { parsed } = await harness.open();
    // alpha: Enabled -> Manual -> Disabled -> Enabled, no pending change.
    const overlay = await overlayAfter(harness, [...toSkillView(parsed), '\r', '\r', '\r']);
    const estimate = estimateOf(overlay, parsed.totalTokens);
    await send(harness, transcript, 'two', { edit: rewriteDescriptions, model });
    const next = await harness.open();
    expect(estimate).toBe(parsed.totalTokens);
    expect(next.parsed.totalTokens).toBe(parsed.totalTokens);
  });

  // Review F2: Pi plus pi-token-burden's own filter cannot say what another extension makes
  // of a changed catalog, so the estimate leaves the change out and says so.
  it('says a skill change is not predicted when another extension edits the catalog', async () => {
    const harness = await mountThree();
    const transcript: Message[] = [];
    await send(harness, transcript, 'one', { edit: rewriteDescriptions });
    const { parsed } = await harness.open();
    const overlay = await overlayAfter(harness, [...toSkillView(parsed), '\r']); // alpha Manual
    overlay.handleInput('\u001B');
    expect(screen(overlay).replaceAll(/[│\s]+/g, ' ')).toMatch(
      /Not predicted: <skills> \(another extension changes it\)/,
    );
  });

  // Review F2b (reviewer's REPRO F2b): modes come from the saved settings, not from the
  // catalog the model has: a skill another extension hides is still Enabled.
  it('shows the saved mode of a skill another extension hides', async () => {
    const harness = await mountThree();
    const transcript: Message[] = [];
    await send(harness, transcript, 'one', {
      edit: (options) => {
        options.skills = options.skills?.filter((entry) => entry.name !== 'gamma');
      },
    });
    const { parsed } = await harness.open();
    const overlay = await overlayAfter(harness, toSkillView(parsed));
    expect(screen(overlay)).toMatch(/● {2}gamma/);
  });

  // Review F1 (reviewer's REPRO F1, asserting the disclosure): once Pi patches a section that
  // another extension edits on every run, the first prompt's text of that section cannot be
  // split into Pi's text and the extension's; Pi's row says so instead of claiming it.
  it("says that Pi's row is the first prompt as sent when another extension edits a patched section", async () => {
    const harness = await mountThree();
    const transcript: Message[] = [];
    await send(harness, transcript, 'one', { edit: rewriteDescriptions });
    const before = await harness.open();
    expect(changeLabels(before.parsed)[0]).toMatch(/^Replaced <skills>/);
    expect(section(before.parsed, 'Agent skills')?.note ?? '').not.toMatch(/separated/);
    setManual(harness, ['alpha']);
    await send(harness, transcript, 'two', { edit: rewriteDescriptions });
    const { parsed } = await harness.open();
    expect(section(parsed, 'Agent skills')?.note).toContain(
      "First prompt as sent; changes by other extensions can't be separated here.",
    );
    expect(section(parsed, 'Extensions')?.note).toContain('<skills>');
  });

  // Review F1: pi-token-burden's own Manual filter is known, so a patch it causes leaves Pi's
  // row Pi's, with no disclosure.
  it("keeps pi-token-burden's own filter in Pi's rows after a patch", async () => {
    const harness = await mountThree();
    const transcript: Message[] = [];
    await send(harness, transcript, 'one');
    setManual(harness, ['alpha']);
    await send(harness, transcript, 'two');
    const { parsed } = await harness.open();
    expect(section(parsed, 'Agent skills')?.note ?? '').not.toMatch(/separated/);
    expect(changeLabels(parsed)).toStrictEqual([]);
  });

  // Review F3: each patch is described against the sections the model had just before it,
  // not against the first prompt.
  it('describes each of two patches against the state just before it', async () => {
    const harness = await mountThree();
    const transcript: Message[] = [];
    await send(harness, transcript, 'one');
    setManual(harness, ['alpha']);
    await send(harness, transcript, 'two');
    setManual(harness, []);
    const { payload } = await send(harness, transcript, 'three');
    const { parsed } = await harness.open();
    expect(section(parsed, 'Prompt updates')?.children?.map((child) => child.label)).toStrictEqual([
      'Updated <skills>: 1 skill removed',
      'Updated <skills>: 1 skill added',
    ]);
    const tools = parsed.sections.find((entry) => entry.tools);
    expect(parsed.totalTokens - (tools?.tokens ?? 0)).toBe(sentSystemTokens(payload));
  });

  // Verifier finding (item 5): without a pending change no estimate shows, also when a tool
  // was turned off and on again in the overlay, and on APIs that keep declarations in place.
  it.each([
    ['Chat Completions, prompt replayed', getModel('zai', 'glm-5.3-flash')],
    ['OpenAI Responses, in place', getModel('openai', 'gpt-6-luna')],
    ['Anthropic, in place', MODEL],
  ])('shows no estimate without a pending change (%s)', async (_api, model) => {
    const harness = await mount({}, BASE_INPUT, model);
    const transcript: Saved[] = [];
    await send(harness, transcript, 'one', { model });
    const opened = await openOverlay(harness);
    opened.handleInput('\u001B');
    expect(screen(opened)).not.toMatch(/Next request/);
    // bash off, then on again on the same row.
    const toggled = await overlayAfter(harness, [...TOOLS_VIEW, '\u001B[B', '\r', '\r']);
    expect(harness.setActiveTools).toHaveBeenCalledWith(['read']);
    expect(harness.live).toStrictEqual(['read', 'bash']);
    toggled.handleInput('\u001B');
    expect(screen(toggled)).not.toMatch(/Next request/);
  });

  // Review F6: Disabled applies at /reload; until then Pi still has the skill and the next
  // message lists it as its SKILL.md says. The estimate is that request and says so.
  it('estimates a skill set to Disabled as the next request sends it, until /reload', async () => {
    const harness = await mountThree();
    const transcript: Message[] = [];
    await send(harness, transcript, 'one');
    const { parsed } = await harness.open();
    const overlay = await overlayAfter(harness, [...toSkillView(parsed), '\r', '\r']); // alpha Disabled
    overlay.handleInput('\u0013'); // ctrl+s saves
    overlay.handleInput('\u001B');
    const view = screen(overlay).replaceAll(/[│\s]+/g, ' ');
    expect(view).toMatch(/Next request \(estimate\): [\d,]+ tokens \(\+0\)/);
    expect(view).toContain('Disabled takes effect after /reload.');
    const estimate = estimateOf(overlay, parsed.totalTokens);
    await send(harness, transcript, 'two');
    const next = await harness.open();
    expect(estimate).toBe(next.parsed.totalTokens);
  });

  // Review F7: the skill list shows a skill saved as Disabled as Disabled before /reload, and
  // says when that takes effect, instead of reading it back as Enabled from Pi's catalog.
  it('shows a saved Disabled skill as Disabled until /reload when the overlay opens again', async () => {
    const harness = await mountThree();
    const transcript: Message[] = [];
    await send(harness, transcript, 'one');
    const { parsed } = await harness.open();
    const overlay = await overlayAfter(harness, [...toSkillView(parsed), '\r', '\r']); // alpha Disabled
    overlay.handleInput('\u0013'); // ctrl+s saves
    const again = await overlayAfter(harness, toSkillView(parsed));
    const alpha = screen(again)
      .split('\n')
      .find((line) => line.includes('alpha'));
    expect(alpha).toMatch(/○ {2}alpha \(Disabled takes effect after \/reload\)/);
  });
});
