import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fromPartial } from '@total-typescript/shoehorn';

import type { BasePromptTraceResult } from './base-trace/index.js';
import { DisableMode } from './enums.js';
import type { ParsedPrompt, PromptSection } from './types.js';

type CommandHandler = (
  args: string[],
  ctx: {
    getSystemPrompt(): string;
    getSystemPromptOptions?(): unknown;
    getContextUsage(): { contextWindow?: number } | null;
    hasUI: boolean;
    isIdle(): boolean;
    cwd: string;
    isProjectTrusted(): boolean;
    model?: { api?: string; provider?: string; contextWindow?: number };
    ui?: { notify: (message: string, level?: string) => void };
  },
) => Promise<void>;

interface ToolDefinition {
  name: string;
  description: string;
  parameters: unknown;
}

interface ParserModule {
  parseSystemPrompt(prompt: string, options?: unknown): ParsedPrompt;
  buildToolDefinitionsSection(
    tools: ToolDefinition[],
    activeToolNames?: string[],
    countedEnvelope?: string,
  ): PromptSection | null;
  estimateTokens(text: string): number;
  toolEnvelopeForModel(api?: string, provider?: string): string;
}

interface SkillsModule {
  formatSkillPromptEntry(skill: { name: string; description: string; filePath: string }): string;
}

interface ReportViewModule {
  showReport(
    parsed: ParsedPrompt,
    ctx: unknown,
    options?: {
      onToolToggle?: (
        toolNames: readonly string[],
        active: boolean,
      ) => { section: PromptSection; applied: readonly string[] } | null;
      activeTools?: readonly string[];
      persistedDisabledTools?: readonly string[];
      onRunTrace?: () => Promise<BasePromptTraceResult>;
      discoveredSkills?: { name: string; mode: string }[];
      onToggleResult?: (result: { applied: boolean; changes: Map<string, DisableMode> }) => boolean;
      notes?: readonly string[];
      promptTools?: {
        selectedTools?: readonly string[];
        hiddenTools?: readonly string[];
      };
    },
  ): Promise<void>;
}

function requireHandler(handler: CommandHandler | null): CommandHandler {
  if (handler === null) {
    throw new Error('context command handler not registered');
  }

  return handler;
}

type CapturedHandler = (event: unknown, ctx: unknown) => unknown;

interface SessionStartExtensionMount {
  pi: {
    registerCommand: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    getAllTools: ReturnType<typeof vi.fn>;
    getActiveTools: ReturnType<typeof vi.fn>;
    setActiveTools: ReturnType<typeof vi.fn>;
  };
  handlerFor: (event: string) => (event?: unknown) => Promise<unknown>;
  notify: ReturnType<typeof vi.fn>;
  root: string;
}

const pendingCleanups: Array<() => void> = [];

async function mountExtensionWithPersistedTools(
  disabledTools: string[],
  options: { argv: string[]; allTools: string[]; activeTools: string[] },
): Promise<SessionStartExtensionMount> {
  return mountExtensionInAgentDir(
    {
      'pi-context.json': {
        tools: disabledTools.map((name) => `-${name}`),
      },
    },
    options,
  );
}

/** Mount the extension on a fresh agent directory holding `files` (name -> JSON content). */
async function mountExtensionInAgentDir(
  files: Record<string, unknown>,
  options: { argv: string[]; allTools: string[]; activeTools: string[] } = {
    argv: ['node', 'pi'],
    allTools: [],
    activeTools: [],
  },
): Promise<SessionStartExtensionMount> {
  const root = mkdtempSync(join(tmpdir(), 'pi-context-session-start-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(root, name), JSON.stringify(content));
  }

  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const savedArgv = process.argv;
  process.env.PI_CODING_AGENT_DIR = root;
  process.argv = [...options.argv];

  const handlers = new Map<string, CapturedHandler>();
  const pi = {
    registerCommand: vi.fn(),
    on: vi.fn((event: string, handler: CapturedHandler) => {
      handlers.set(event, handler);
    }),
    getAllTools: vi.fn(() =>
      options.allTools.map((name) => ({
        name,
        description: `${name} tool`,
        parameters: {},
      })),
    ),
    getActiveTools: vi.fn(() => [...options.activeTools]),
    setActiveTools: vi.fn(),
  };

  const { default: extension } = await import('./index.js');
  await extension(fromPartial(pi));

  pendingCleanups.push(() => {
    process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    process.argv = savedArgv;
    rmSync(root, { recursive: true, force: true });
  });

  const notify = vi.fn();
  const handlerFor = (event: string): ((event?: unknown) => Promise<unknown>) => {
    const handler = handlers.get(event);
    if (!handler) {
      throw new Error(`no handler registered for ${event}`);
    }
    return (arg?: unknown) =>
      Promise.resolve(
        handler(arg ?? { type: event, reason: 'startup' }, {
          ui: { notify },
          cwd: root,
          isProjectTrusted: () => true,
        }),
      );
  };

  return { pi, handlerFor, notify, root };
}

/** A working directory without project skills, for command contexts. */
const NO_PROJECT_DIR = '/nonexistent-pi-context-project';

// Source Trace must never load extensions or resolve packages; these spies record any attempt.
// The overlay's skill list does use Pi's package manager (resolve only, never install), so
// that one is recorded and still works.
const RESOURCE_LOADER_SPY = vi.fn();
const PACKAGE_MANAGER_SPY = vi.fn();
const DISCOVER_EXTENSIONS_SPY = vi.fn();

vi.mock(import('@earendil-works/pi-coding-agent'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    DefaultResourceLoader: RESOURCE_LOADER_SPY,
    DefaultPackageManager: class extends actual.DefaultPackageManager {
      constructor(options: ConstructorParameters<typeof actual.DefaultPackageManager>[0]) {
        PACKAGE_MANAGER_SPY(options);
        super(options);
      }
    },
    discoverAndLoadExtensions: DISCOVER_EXTENSIONS_SPY,
  };
});

const PARSE_SYSTEM_PROMPT_MOCK = vi.fn<ParserModule['parseSystemPrompt']>();
const BUILD_TOOL_DEFINITIONS_SECTION_MOCK = vi.fn<ParserModule['buildToolDefinitionsSection']>();
const ESTIMATE_TOKENS_MOCK = vi.fn<ParserModule['estimateTokens']>();
const TOOL_ENVELOPE_FOR_MODEL_MOCK = vi.fn<ParserModule['toolEnvelopeForModel']>();
const SHOW_REPORT_MOCK = vi.fn<ReportViewModule['showReport']>();
const FORMAT_SKILL_PROMPT_ENTRY_MOCK = vi.fn<SkillsModule['formatSkillPromptEntry']>();

vi.mock<ParserModule>(import('./parser.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  parseSystemPrompt: PARSE_SYSTEM_PROMPT_MOCK,
  buildToolDefinitionsSection: BUILD_TOOL_DEFINITIONS_SECTION_MOCK,
  estimateTokens: ESTIMATE_TOKENS_MOCK,
  toolEnvelopeForModel: TOOL_ENVELOPE_FOR_MODEL_MOCK,
}));

vi.mock<ReportViewModule>(import('./report-view.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  showReport: SHOW_REPORT_MOCK,
}));

vi.mock<SkillsModule>(import('./skills.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  formatSkillPromptEntry: FORMAT_SKILL_PROMPT_ENTRY_MOCK,
}));

// Every test reads and writes a throwaway agent directory, never the real ~/.pi/agent.
let isolatedAgentDir: string | undefined;
let agentDirBeforeTest: string | undefined;
beforeEach(() => {
  agentDirBeforeTest = process.env.PI_CODING_AGENT_DIR;
  isolatedAgentDir = mkdtempSync(join(tmpdir(), 'pi-context-agent-'));
  process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
});
afterEach(() => {
  if (agentDirBeforeTest === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = agentDirBeforeTest;
  }
  if (isolatedAgentDir) {
    rmSync(isolatedAgentDir, { recursive: true, force: true });
  }
});

describe('extension', () => {
  afterEach(() => {
    for (const cleanup of pendingCleanups.splice(0)) {
      cleanup();
    }
  });

  it('exports a default function', async () => {
    const mod = await import('./index.js');
    expectTypeOf(mod.default).toBeFunction();
  });

  it('applies persisted disabled tools at session start', async () => {
    const { pi, handlerFor } = await mountExtensionWithPersistedTools(['bash'], {
      argv: ['node', 'pi'],
      allTools: ['read', 'bash'],
      activeTools: ['read', 'bash'],
    });

    await handlerFor('session_start')();

    expect(pi.setActiveTools).toHaveBeenCalledWith(['read']);
  });

  it('does not apply persisted tools when launched with an explicit --tools flag', async () => {
    const { pi, handlerFor } = await mountExtensionWithPersistedTools(['bash'], {
      argv: ['node', 'pi', '--tools', 'bash'],
      allTools: ['read', 'bash'],
      activeTools: ['bash'],
    });

    await handlerFor('session_start')();

    expect(pi.setActiveTools).not.toHaveBeenCalled();
  });

  it('ignores persisted tools that no longer exist', async () => {
    const { pi, handlerFor } = await mountExtensionWithPersistedTools(['gone', 'bash'], {
      argv: ['node', 'pi'],
      allTools: ['read', 'bash'],
      activeTools: ['read', 'bash'],
    });

    await handlerFor('session_start')();

    expect(pi.setActiveTools).toHaveBeenCalledWith(['read']);
  });

  it('leaves the active set untouched when nothing is persisted', async () => {
    const { pi, handlerFor } = await mountExtensionWithPersistedTools([], {
      argv: ['node', 'pi'],
      allTools: ['read', 'bash'],
      activeTools: ['read', 'bash'],
    });

    await handlerFor('session_start')();

    expect(pi.setActiveTools).not.toHaveBeenCalled();
  });

  it('persists overlay tool toggles through the report callback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-toggle-persist-'));
    const stateFilePath = join(root, 'pi-context.json');
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;

    try {
      PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
        sections: [],
        totalChars: 0,
        totalTokens: 0,
        skills: [],
      });
      BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue({
        label: 'Tools [2 total, 1 active]',
        chars: 10,
        tokens: 2,
      });
      SHOW_REPORT_MOCK.mockResolvedValue(undefined);

      // Pi's active set, as Pi keeps it: setActiveTools ignores tools it cannot activate.
      let active = ['read', 'bash'];
      const setActiveTools = vi.fn((names: string[]) => {
        active = names.filter((name) => name !== 'hidden_tool');
      });
      const notify = vi.fn();
      let registeredCommand: { handler: CommandHandler } | undefined;
      const pi = {
        on: vi.fn(),
        registerCommand: vi.fn((_name: string, command: { handler: CommandHandler }) => {
          registeredCommand = command;
        }),
        getAllTools: vi.fn(() => [
          { name: 'read', description: 'Read files', parameters: {} },
          { name: 'bash', description: 'Run commands', parameters: {} },
          { name: 'hidden_tool', description: 'Hidden', parameters: {} },
        ]),
        getActiveTools: vi.fn(() => [...active]),
        setActiveTools,
      };

      const { default: extension } = await import('./index.js');
      await extension(fromPartial(pi));

      expect(registeredCommand).toBeDefined();
      await registeredCommand?.handler(
        [],
        fromPartial({
          getSystemPrompt: () => 'prompt',
          getSystemPromptOptions: () => ({ cwd: '/repo', skills: [] }),
          getContextUsage: () => null,
          hasUI: true,
          isIdle: () => true,
          cwd: NO_PROJECT_DIR,
          isProjectTrusted: () => true,
          ui: { notify },
        }),
      );

      const onToolToggle = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.onToolToggle;
      expect(onToolToggle).toBeTypeOf('function');

      // Disabling bash removes it from the active set and persists the denylist entry.
      expect(onToolToggle?.(['bash'], false)?.applied).toEqual(['bash']);
      expect(setActiveTools).toHaveBeenCalledWith(['read']);
      expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toMatchObject({
        tools: ['-bash'],
      });

      // Re-enabling bash removes the denylist entry.
      onToolToggle?.(['bash'], true);
      expect(setActiveTools).toHaveBeenCalledWith(['read', 'bash']);
      expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toMatchObject({
        tools: [],
      });

      // Several tools change in one call; a tool Pi refuses is reported, not applied or saved.
      onToolToggle?.(['read', 'bash'], false);
      expect(setActiveTools).toHaveBeenCalledTimes(3);
      expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toMatchObject({
        tools: ['-read', '-bash'],
      });
      expect(onToolToggle?.(['hidden_tool', 'bash'], true)?.applied).toEqual(['bash']);
      expect(notify).toHaveBeenCalledWith('Pi did not turn on: hidden_tool', 'warning');
      expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toMatchObject({
        tools: ['-read'],
      });
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the persisted disabled-tool denylist to the report view', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-denylist-'));
    writeFileSync(join(root, 'pi-context.json'), JSON.stringify({ tools: ['-bash'] }));
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;

    try {
      PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
        sections: [],
        totalChars: 0,
        totalTokens: 0,
        skills: [],
      });
      BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue({
        label: 'Tools [2 total, 2 active]',
        chars: 10,
        tokens: 2,
      });
      SHOW_REPORT_MOCK.mockClear();
      SHOW_REPORT_MOCK.mockResolvedValue(undefined);

      let registeredCommand: { handler: CommandHandler } | undefined;
      const pi = {
        on: vi.fn(),
        registerCommand: vi.fn((_name: string, command: { handler: CommandHandler }) => {
          registeredCommand = command;
        }),
        getAllTools: vi.fn(() => [
          { name: 'read', description: 'Read files', parameters: {} },
          { name: 'bash', description: 'Run commands', parameters: {} },
        ]),
        getActiveTools: vi.fn(() => ['read', 'bash']),
        setActiveTools: vi.fn(),
      };

      const { default: extension } = await import('./index.js');
      await extension(fromPartial(pi));

      await registeredCommand?.handler(
        [],
        fromPartial({
          getSystemPrompt: () => 'prompt',
          getSystemPromptOptions: () => ({ cwd: '/repo', skills: [] }),
          getContextUsage: () => null,
          hasUI: true,
          isIdle: () => true,
          cwd: NO_PROJECT_DIR,
          isProjectTrusted: () => true,
        }),
      );

      expect(SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.persistedDisabledTools).toEqual(['bash']);
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes active tool names when building the tools section', async () => {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [],
      totalChars: 0,
      totalTokens: 0,
      skills: [],
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    TOOL_ENVELOPE_FOR_MODEL_MOCK.mockReturnValue('anthropic');

    const tools = [
      { name: 'read', description: 'Read files', parameters: {} },
      { name: 'bash', description: 'Run commands', parameters: {} },
    ];

    let handler: CommandHandler | null = null;
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(
        (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => tools),
      getActiveTools: vi.fn(() => ['read']),
    };

    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));

    expect(handler).toBeTypeOf('function');

    const runHandler = requireHandler(handler);

    const promptOptions = {
      cwd: '/home/user/project',
      contextFiles: [
        {
          path: '/home/user/project/AGENTS.override.md',
          content: '# Override rules',
        },
      ],
      skills: [],
    };

    await runHandler([], {
      getSystemPrompt: () => 'prompt',
      getSystemPromptOptions: () => promptOptions,
      getContextUsage: () => null,
      hasUI: false,
      isIdle: () => true,
      cwd: NO_PROJECT_DIR,
      isProjectTrusted: () => true,
      model: { api: 'anthropic-messages', provider: 'openrouter' },
    });

    expect(TOOL_ENVELOPE_FOR_MODEL_MOCK).toHaveBeenCalledWith('anthropic-messages', 'openrouter');
    expect(BUILD_TOOL_DEFINITIONS_SECTION_MOCK).toHaveBeenCalledWith(tools, ['read'], 'anthropic');
    expect(PARSE_SYSTEM_PROMPT_MOCK).toHaveBeenCalledWith('prompt', promptOptions);
  });

  // Bug fix: a tool whose declaration prepareLoadout hides is not sent, so it is not counted.
  it('leaves hidden declarations out of the Tools row before the first request', async () => {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [],
      totalChars: 0,
      totalTokens: 0,
      skills: [],
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    TOOL_ENVELOPE_FOR_MODEL_MOCK.mockReturnValue('anthropic');
    const tools = [
      { name: 'read', description: 'Read files', parameters: {} },
      { name: 'secret', description: 'Reached through codemode', parameters: {} },
    ];
    let handler: CommandHandler | null = null;
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(
        (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => tools),
      getActiveTools: vi.fn(() => ['read', 'secret']),
    };
    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));

    await requireHandler(handler)([], {
      getSystemPrompt: () => 'prompt',
      getSystemPromptOptions: () => ({ cwd: '/repo', hiddenTools: ['secret'], skills: [] }),
      getContextUsage: () => null,
      hasUI: false,
      isIdle: () => true,
      cwd: NO_PROJECT_DIR,
      isProjectTrusted: () => true,
      model: { api: 'anthropic-messages', provider: 'anthropic' },
    });

    expect(BUILD_TOOL_DEFINITIONS_SECTION_MOCK).toHaveBeenLastCalledWith(
      [tools[0]],
      ['read'],
      'anthropic',
    );
  });

  // Requirement: after a request the report measures it, with one Extensions row in the
  // total; before it, a note says extension changes appear after the next message.
  it('measures the last request from its hooks, with the Extensions row counted', async () => {
    const actual = await vi.importActual<ParserModule>('./parser.js');
    PARSE_SYSTEM_PROMPT_MOCK.mockImplementation((...args) => actual.parseSystemPrompt(...args));
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockImplementation((...args) =>
      actual.buildToolDefinitionsSection(...args),
    );
    ESTIMATE_TOKENS_MOCK.mockImplementation((text) => actual.estimateTokens(text));
    TOOL_ENVELOPE_FOR_MODEL_MOCK.mockImplementation((...args) =>
      actual.toolEnvelopeForModel(...args),
    );
    SHOW_REPORT_MOCK.mockClear();
    SHOW_REPORT_MOCK.mockResolvedValue(undefined);

    // The module mock spreads Pi's own exports, so this is Pi's real SessionManager.
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const hooks = new Map<string, CapturedHandler>();
    let handler: CommandHandler | null = null;
    const registry = [{ name: 'read', description: 'Registry text', parameters: {} }];
    const pi = {
      on: vi.fn((event: string, hook: CapturedHandler) => hooks.set(event, hook)),
      registerCommand: vi.fn(
        (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => registry),
      getActiveTools: vi.fn(() => ['read']),
      getSettings: vi.fn(() => ({})),
    };
    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));
    const session = SessionManager.inMemory('/repo');
    // Pi's base options, and the state Pi renders from them for the run's loadout.
    const { buildSystemPromptSections } =
      await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js');
    const baseOptions = { cwd: '/repo', skills: [] };
    const piState = {
      role: 'system' as const,
      content: '',
      sections: buildSystemPromptSections({ ...baseOptions, selectedTools: ['read'] }),
      toolsAdded: [{ name: 'read', description: 'Declared text', parameters: {} }],
      timestamp: 0,
    };
    const ctx = {
      getSystemPrompt: () => 'You are pi.',
      getSystemPromptOptions: () => ({ cwd: '/repo', skills: [] }),
      getContextUsage: () => null,
      hasUI: true,
      isIdle: () => true,
      cwd: NO_PROJECT_DIR,
      isProjectTrusted: () => true,
      model: { api: 'anthropic-messages', provider: 'anthropic' },
      sessionManager: session,
      ui: { notify: vi.fn() },
    };
    const hook = (event: string): CapturedHandler => {
      const found = hooks.get(event);
      if (!found) {
        throw new Error(`no ${event} hook`);
      }
      return found;
    };

    await requireHandler(handler)([], ctx);
    expect(SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.notes?.[0]).toMatch(/after the next message/);

    await hook('before_agent_start')(
      {
        type: 'before_agent_start',
        systemPromptOptions: { cwd: '/repo', sections: {}, skills: [] },
      },
      ctx,
    );
    session.appendMessage(piState);
    session.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
      timestamp: 1,
    });
    const requestSections = Object.fromEntries(
      Object.entries(piState.sections).filter(([name]) => name !== 'docs'),
    );
    await hook('context_with_system')(
      {
        type: 'context_with_system',
        messages: [
          { ...piState, sections: requestSections },
          { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 },
        ],
      },
      ctx,
    );
    await requireHandler(handler)([], ctx);

    const [parsed, , options] = SHOW_REPORT_MOCK.mock.calls.at(-1) ?? [];
    const extensions = parsed?.sections.find((section) => section.label.startsWith('Extensions'));
    expect(extensions?.children?.map((child) => child.label)).toStrictEqual(['Removed <docs>']);
    expect(parsed?.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(
      parsed?.totalTokens,
    );
    expect(parsed?.sections.find((section) => section.tools)?.tools?.active[0]?.content).toContain(
      'Declared text',
    );
    expect(options?.notes?.[0]).toMatch(/As of the last request/);
  });

  // User decision: Pi renders no catalog without read or bash; the report adds no
  // estimate (the estimate this replaced is removed by request).
  it('adds no skills estimate when Pi renders no catalog', async () => {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 10, tokens: 2 },
        { label: 'Metadata [cwd]', chars: 5, tokens: 1 },
      ],
      totalChars: 15,
      totalTokens: 3,
      skills: [],
      skillsCatalogPresent: false,
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    FORMAT_SKILL_PROMPT_ENTRY_MOCK.mockReturnValue('entry');
    ESTIMATE_TOKENS_MOCK.mockImplementation((text) => text.length);

    let handler: CommandHandler | null = null;
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(
        (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => []),
      getActiveTools: vi.fn(() => ['exec_command']),
    };

    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));
    const runHandler = requireHandler(handler);

    await runHandler([], {
      getSystemPrompt: () => 'prompt',
      getSystemPromptOptions: () => ({
        cwd: '/repo',
        selectedTools: ['edit', 'write'],
        skills: [
          {
            name: 'visible',
            description: 'Visible',
            filePath: '/visible/SKILL.md',
            disableModelInvocation: false,
          },
          {
            name: 'manual-only',
            description: 'Manual',
            filePath: '/manual/SKILL.md',
            disableModelInvocation: true,
          },
        ],
      }),
      getContextUsage: () => null,
      hasUI: true,
      isIdle: () => true,
      cwd: NO_PROJECT_DIR,
      isProjectTrusted: () => true,
    });

    const reportParsed: ParsedPrompt | undefined = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[0];
    expect(
      reportParsed?.sections.some((section) => section.label.startsWith('Agent skills')),
    ).toBeFalsy();
    expect(reportParsed?.totalTokens).toBe(3);
    expect(reportParsed?.totalChars).toBe(15);
  });

  it('omits the skills estimate when runtime rewrites injected prompt content', async () => {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [
        {
          label: 'System prompt [SYSTEM.md]',
          chars: 7498,
          tokens: 1900,
          content: 'x',
        },
        { label: 'Metadata [cwd]', chars: 5, tokens: 1 },
      ],
      totalChars: 7503,
      totalTokens: 1901,
      skills: [],
      skillsCatalogPresent: false,
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    FORMAT_SKILL_PROMPT_ENTRY_MOCK.mockReturnValue('entry');

    let handler: CommandHandler | null = null;
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(
        (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => []),
      getActiveTools: vi.fn(() => ['exec_command']),
    };

    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));
    await requireHandler(handler)([], {
      getSystemPrompt: () => 'prompt',
      getSystemPromptOptions: () => ({
        cwd: '/repo',
        skills: [
          {
            name: 'visible',
            description: 'Visible',
            filePath: '/visible/SKILL.md',
            disableModelInvocation: false,
          },
        ],
      }),
      getContextUsage: () => null,
      hasUI: true,
      isIdle: () => true,
      cwd: NO_PROJECT_DIR,
      isProjectTrusted: () => true,
    });

    const reportCall = SHOW_REPORT_MOCK.mock.calls.at(-1);
    const reportParsed: ParsedPrompt | undefined = reportCall?.[0];
    expect(
      reportParsed?.sections.some((section) => section.label.startsWith('Agent skills')),
    ).toBeFalsy();
    expect(reportParsed?.totalTokens).toBe(1901);
  });

  it('attaches matching SYSTEM.md and APPEND_SYSTEM.md edit paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-prompts-'));
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'project');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    const systemPath = join(cwd, '.pi', 'SYSTEM.md');
    const appendPath = join(agentDir, 'APPEND_SYSTEM.md');
    writeFileSync(systemPath, 'Custom system prompt');
    writeFileSync(appendPath, 'Appended prompt');

    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
        sections: [
          {
            label: 'System prompt [SYSTEM.md]',
            chars: 20,
            tokens: 4,
            content: 'Custom system prompt',
          },
          {
            label: 'Extra system prompt [APPEND_SYSTEM.md]',
            chars: 15,
            tokens: 3,
            content: '\n\nAppended prompt',
          },
        ],
        totalChars: 35,
        totalTokens: 7,
        skills: [],
        skillsCatalogPresent: false,
      });
      BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);

      let handler: CommandHandler | null = null;
      const pi = {
        on: vi.fn(),
        registerCommand: vi.fn(
          (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
            handler = registeredHandler;
          },
        ),
        getAllTools: vi.fn(() => []),
        getActiveTools: vi.fn(() => []),
      };

      const { default: extension } = await import('./index.js');
      await extension(fromPartial(pi));
      await requireHandler(handler)([], {
        getSystemPrompt: () => 'prompt',
        getSystemPromptOptions: () => ({
          cwd,
          customPrompt: 'Custom system prompt',
          appendSystemPrompt: 'Appended prompt',
          skills: [],
        }),
        getContextUsage: () => null,
        hasUI: true,
        isIdle: () => true,
        cwd: NO_PROJECT_DIR,
        isProjectTrusted: () => true,
      });

      const reportCall = SHOW_REPORT_MOCK.mock.calls.at(-1);
      const reportParsed: ParsedPrompt | undefined = reportCall?.[0];
      expect(reportParsed?.sections[0]?.editPath).toBe(systemPath);
      expect(reportParsed?.sections[1]?.editPath).toBe(appendPath);
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Review finding Astra F6: the replaced text is not the file content, so e must not open the file.
  it('attaches no SYSTEM.md edit path to a prompt another extension replaced', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-prompts-'));
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'project');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    const systemPath = join(cwd, '.pi', 'SYSTEM.md');
    const appendPath = join(agentDir, 'APPEND_SYSTEM.md');
    writeFileSync(systemPath, 'Custom system prompt');
    writeFileSync(appendPath, 'Appended prompt');

    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
        sections: [
          {
            label: 'System prompt [replaced by extension]',
            chars: 11,
            tokens: 3,
            content: 'New prompt.',
          },
          {
            label: 'Extra system prompt [APPEND_SYSTEM.md]',
            chars: 15,
            tokens: 3,
            content: '\n\nAppended prompt',
          },
        ],
        totalChars: 35,
        totalTokens: 7,
        skills: [],
        skillsCatalogPresent: false,
      });
      BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);

      let handler: CommandHandler | null = null;
      const pi = {
        on: vi.fn(),
        registerCommand: vi.fn(
          (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
            handler = registeredHandler;
          },
        ),
        getAllTools: vi.fn(() => []),
        getActiveTools: vi.fn(() => []),
      };

      const { default: extension } = await import('./index.js');
      await extension(fromPartial(pi));
      await requireHandler(handler)([], {
        getSystemPrompt: () => 'prompt',
        getSystemPromptOptions: () => ({
          cwd,
          customPrompt: 'Custom system prompt',
          appendSystemPrompt: 'Appended prompt',
          skills: [],
        }),
        getContextUsage: () => null,
        hasUI: true,
        isIdle: () => true,
        cwd: NO_PROJECT_DIR,
        isProjectTrusted: () => true,
      });

      const reportCall = SHOW_REPORT_MOCK.mock.calls.at(-1);
      const reportParsed: ParsedPrompt | undefined = reportCall?.[0];
      expect(reportParsed?.sections[0]?.editPath).toBeUndefined();
      expect(reportParsed?.sections[1]?.editPath).toBe(appendPath);
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Closure finding F9: the edit path follows the parser's provenance. A
  // replaced prompt that merely starts with SYSTEM.md's text opens no file.
  it('attaches no SYSTEM.md edit path to a replaced prompt that shares its prefix', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-prompts-'));
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'project');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(join(cwd, '.pi', 'SYSTEM.md'), 'P');
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
        sections: [
          {
            label: 'System prompt [replaced by extension]',
            chars: 14,
            tokens: 4,
            content: 'Plan the trip.',
          },
        ],
        totalChars: 14,
        totalTokens: 4,
        skills: [],
        skillsCatalogPresent: false,
      });
      BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);

      let handler: CommandHandler | null = null;
      const pi = {
        on: vi.fn(),
        registerCommand: vi.fn(
          (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
            handler = registeredHandler;
          },
        ),
        getAllTools: vi.fn(() => []),
        getActiveTools: vi.fn(() => []),
      };

      const { default: extension } = await import('./index.js');
      await extension(fromPartial(pi));
      await requireHandler(handler)([], {
        getSystemPrompt: () => 'Plan the trip.',
        getSystemPromptOptions: () => ({ cwd, customPrompt: 'P', skills: [] }),
        getContextUsage: () => null,
        hasUI: true,
        isIdle: () => true,
        cwd: NO_PROJECT_DIR,
        isProjectTrusted: () => true,
      });

      const reportParsed: ParsedPrompt | undefined = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[0];
      expect(reportParsed?.sections[0]?.editPath).toBeUndefined();
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Closure finding F14: during a run the prompt was rendered for the run's tool
  // loadout (Pi's active tools), not for the base options' selection.
  it('measures a report opened during a run with the run tool loadout', async () => {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [],
      totalChars: 0,
      totalTokens: 0,
      skills: [],
      skillsCatalogPresent: false,
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    SHOW_REPORT_MOCK.mockClear();
    SHOW_REPORT_MOCK.mockResolvedValue(undefined);

    let handler: CommandHandler | null = null;
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(
        (name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => []),
      getActiveTools: vi.fn(() => ['edit']),
    };

    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));
    await requireHandler(handler)([], {
      getSystemPrompt: () => 'prompt',
      getSystemPromptOptions: () => ({
        cwd: '/repo',
        selectedTools: ['read', 'edit'],
        hiddenTools: [],
        skills: [],
      }),
      getContextUsage: () => null,
      hasUI: true,
      isIdle: () => false,
      cwd: NO_PROJECT_DIR,
      isProjectTrusted: () => true,
    });

    expect(SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.promptTools?.selectedTools).toStrictEqual([
      'edit',
    ]);
    expect(PARSE_SYSTEM_PROMPT_MOCK.mock.calls.at(-1)?.[1]).toMatchObject({
      selectedTools: ['edit'],
    });
  });

  function skillFixture(root: string, name: string, extraFrontmatter = ''): string {
    const skillDir = join(root, 'skills', name);
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(
      skillPath,
      `---\nname: ${name}\ndescription: ${name} help\n${extraFrontmatter}---\n\nBody.\n`,
    );
    return skillPath;
  }

  function promptSkill(root: string, name: string, disableModelInvocation = false) {
    return {
      name,
      description: `${name} help`,
      filePath: join(root, 'skills', name, 'SKILL.md'),
      disableModelInvocation,
    };
  }

  function beforeAgentStartEvent(skills: unknown[], forceSystemPrompt?: string) {
    return {
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'hi',
      systemPromptOptions: {
        cwd: '/repo',
        selectedTools: ['read'],
        hiddenTools: [],
        skills,
        forceSystemPrompt,
      },
    };
  }

  // Issue requirement: a Manual-list skill is absent from the model-visible skill list
  // and its SKILL.md bytes are unchanged after session start.
  it('hides a Manual-list skill at run start and never writes its SKILL.md', async () => {
    const { handlerFor, root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: { 'disable-model-invocation': { 'my-skill': true } },
      },
    });
    const skillPath = skillFixture(root, 'my-skill');
    const before = readFileSync(skillPath);

    await handlerFor('session_start')();
    expect(readFileSync(skillPath)).toStrictEqual(before);

    const event = beforeAgentStartEvent([
      promptSkill(root, 'my-skill'),
      promptSkill(root, 'other'),
    ]);
    await handlerFor('before_agent_start')(event);
    await handlerFor('session_start')();

    expect(event.systemPromptOptions.skills).toStrictEqual([
      promptSkill(root, 'my-skill', true),
      promptSkill(root, 'other'),
    ]);
    expect(readFileSync(skillPath)).toStrictEqual(before);
  });

  // Issue requirement: an author-shipped flag is honoured and untouched; `false` shows it.
  it('honours an author-shipped flag and shows it when the map says false, without writes', async () => {
    const { handlerFor, root } = await mountExtensionInAgentDir({});
    const shippedPath = skillFixture(root, 'shipped', 'disable-model-invocation: true\n');
    const before = readFileSync(shippedPath);

    await handlerFor('session_start')();
    const untouched = beforeAgentStartEvent([promptSkill(root, 'shipped', true)]);
    await handlerFor('before_agent_start')(untouched);
    expect(untouched.systemPromptOptions.skills).toStrictEqual([
      promptSkill(root, 'shipped', true),
    ]);

    writeFileSync(
      join(root, 'pi-context.json'),
      JSON.stringify({
        skills: { 'disable-model-invocation': { shipped: false } },
      }),
    );
    const shown = beforeAgentStartEvent([promptSkill(root, 'shipped', true)]);
    await handlerFor('before_agent_start')(shown);

    expect(shown.systemPromptOptions.skills).toStrictEqual([promptSkill(root, 'shipped', false)]);
    expect(readFileSync(shippedPath)).toStrictEqual(before);
  });

  // Requirement: a pi-subagents helper annotation wins for the names it annotates.
  it('skips skills a pi-subagents helper annotates', async () => {
    const { handlerFor, root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: {
          'disable-model-invocation': { annotated: true, plain: true },
        },
      },
    });
    const saved = process.env.PI_SUBAGENT_SKILL_VISIBILITY;
    process.env.PI_SUBAGENT_SKILL_VISIBILITY = 'annotated=auto, plain';
    try {
      const event = beforeAgentStartEvent([
        promptSkill(root, 'annotated'),
        promptSkill(root, 'plain'),
      ]);
      await handlerFor('before_agent_start')(event);
      expect(event.systemPromptOptions.skills).toStrictEqual([
        promptSkill(root, 'annotated'),
        promptSkill(root, 'plain', true),
      ]);
    } finally {
      if (saved === undefined) {
        delete process.env.PI_SUBAGENT_SKILL_VISIBILITY;
      } else {
        process.env.PI_SUBAGENT_SKILL_VISIBILITY = saved;
      }
    }
  });

  it('rewrites the catalog of a prompt an earlier handler replaced', async () => {
    const { handlerFor, root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: { 'disable-model-invocation': { 'my-skill': true } },
      },
    });
    const skills = [promptSkill(root, 'my-skill'), promptSkill(root, 'other')];
    const { formatSkillsForPrompt } = await vi.importActual<{
      formatSkillsForPrompt: (skills: unknown[], tool: string) => string;
    }>('@earendil-works/pi-coding-agent');
    const section = (list: unknown[]): string =>
      `<skills>\n${formatSkillsForPrompt(list, 'read').trim()}\n</skills>`;
    const forced = `Forced preamble\n\n${section(skills)}\n\n<cwd>\n/repo\n</cwd>`;

    const result = await handlerFor('before_agent_start')(beforeAgentStartEvent(skills, forced));

    expect(result).toStrictEqual({
      systemPrompt: `Forced preamble\n\n${section([promptSkill(root, 'other')])}\n\n<cwd>\n/repo\n</cwd>`,
    });
  });

  // Requirement: settings-file problems show once, not on every turn, and apply nothing.
  it('reports a broken settings file once and applies nothing from it', async () => {
    const { handlerFor, notify, root } = await mountExtensionInAgentDir({});
    writeFileSync(join(root, 'pi-context.json'), '{ "skills": ');
    const first = beforeAgentStartEvent([promptSkill(root, 'a')]);

    await handlerFor('before_agent_start')(first);
    await handlerFor('before_agent_start')(beforeAgentStartEvent([promptSkill(root, 'a')]));

    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('not valid JSON'), 'error');
    expect(first.systemPromptOptions.skills).toStrictEqual([promptSkill(root, 'a')]);
  });

  /** Open /context on the mounted agent dir and return the report options and notify spy. */
  async function openReport(root: string, skills: unknown[] = []) {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [],
      totalChars: 0,
      totalTokens: 0,
      skills: [],
      skillsCatalogPresent: true,
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    SHOW_REPORT_MOCK.mockResolvedValue(undefined);
    let handler: CommandHandler | null = null;
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(
        (_name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => []),
      getActiveTools: vi.fn(() => ['read']),
    };
    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));
    const notify = vi.fn();
    await requireHandler(handler)(
      [],
      fromPartial({
        getSystemPrompt: () => 'prompt',
        getSystemPromptOptions: () => ({
          cwd: root,
          selectedTools: ['read'],
          skills,
        }),
        getContextUsage: () => null,
        hasUI: true,
        isIdle: () => true,
        cwd: NO_PROJECT_DIR,
        isProjectTrusted: () => true,
        ui: { notify },
      }),
    );
    const options = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2];
    return { options, notify };
  }

  // F10 + issue requirement: Manual saved through the overlay's save callback
  // lands in the map and leaves SKILL.md bytes unchanged. F7: the notice says
  // Manual applies from the next message, and a move into or out of Disabled needs /reload.
  it('saves Manual through the overlay save callback without touching SKILL.md', async () => {
    const { root } = await mountExtensionInAgentDir({});
    const skillPath = skillFixture(root, 'my-skill');
    const before = readFileSync(skillPath);

    const first = await openReport(root);
    expect(
      first.options?.onToggleResult?.({
        applied: true,
        changes: new Map([['my-skill', DisableMode.MANUAL]]),
      }),
    ).toBeTruthy();

    expect(JSON.parse(readFileSync(join(root, 'pi-context.json'), 'utf8'))).toMatchObject({
      skills: { 'disable-model-invocation': { 'my-skill': true } },
    });
    expect(readFileSync(skillPath)).toStrictEqual(before);
    expect(first.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('apply from the next message'),
      'info',
    );
    expect(String(first.notify.mock.calls.at(-1)?.[0])).not.toContain('/reload');

    first.options?.onToggleResult?.({
      applied: true,
      changes: new Map([['my-skill', DisableMode.DISABLED]]),
    });
    expect(first.notify).toHaveBeenLastCalledWith(expect.stringContaining('/reload'), 'info');
    expect(String(first.notify.mock.calls.at(-1)?.[0])).not.toContain('next message');

    // Reopened: the skill is now Disabled; switching it back also needs /reload.
    const second = await openReport(root);
    second.options?.onToggleResult?.({
      applied: true,
      changes: new Map([['my-skill', DisableMode.ENABLED]]),
    });
    expect(second.notify).toHaveBeenLastCalledWith(expect.stringContaining('/reload'), 'info');
    expect(String(second.notify.mock.calls.at(-1)?.[0])).not.toContain('next message');
    expect(readFileSync(skillPath)).toStrictEqual(before);
  });

  // F8: in a pi-subagents helper the report shows the helper's own annotation.
  it('reports a helper-annotated skill with the annotation value', async () => {
    const { root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: { 'disable-model-invocation': { a: false } },
      },
    });
    skillFixture(root, 'a');
    skillFixture(root, 'b', 'disable-model-invocation: true\n');
    const saved = process.env.PI_SUBAGENT_SKILL_VISIBILITY;
    process.env.PI_SUBAGENT_SKILL_VISIBILITY = 'a=manual,b=auto';
    try {
      const { options } = await openReport(root);
      const modes = new Map(
        (options?.discoveredSkills ?? []).map((skill) => [skill.name, skill.mode]),
      );
      expect(modes.get('a')).toBe('manual');
      expect(modes.get('b')).toBe('enabled');
    } finally {
      if (saved === undefined) {
        delete process.env.PI_SUBAGENT_SKILL_VISIBILITY;
      } else {
        process.env.PI_SUBAGENT_SKILL_VISIBILITY = saved;
      }
    }
  });

  // F5: a replaced prompt whose catalog is not Pi's rendering is not edited; warn once.
  it('warns once when another extension replaced the prompt with an unmatched catalog', async () => {
    const { handlerFor, notify, root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: { 'disable-model-invocation': { 'my-skill': true } },
      },
    });
    const forced =
      'Custom prompt\n<available_skills><skill><name>my-skill</name></skill></available_skills>';

    const first = await handlerFor('before_agent_start')(
      beforeAgentStartEvent([promptSkill(root, 'my-skill')], forced),
    );
    await handlerFor('before_agent_start')(
      beforeAgentStartEvent([promptSkill(root, 'my-skill')], forced),
    );

    expect(first).toBeUndefined();
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Another extension replaced the system prompt'),
      'warning',
    );
  });

  // F5 (owner decision): a forced prompt never gets a catalog inserted.
  it('leaves a forced prompt alone when Pi rendered no catalog to replace', async () => {
    const { handlerFor, notify, root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: { 'disable-model-invocation': { shipped: false } },
      },
    });
    const forced = 'Custom prompt\n\n<skills>custom catalog</skills>\n\n<cwd>\n/repo\n</cwd>';
    const event = beforeAgentStartEvent([promptSkill(root, 'shipped', true)], forced);

    const result = await handlerFor('before_agent_start')(event);

    expect(result).toBeUndefined();
    expect(event.systemPromptOptions.skills).toStrictEqual([promptSkill(root, 'shipped', false)]);
    expect(notify).not.toHaveBeenCalled();
  });

  // F5: the flags already say Manual, but the forced prompt lists the skill; warn once.
  it('warns once when a forced prompt lists a Manual skill whose flag already matches', async () => {
    const { handlerFor, notify, root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: { 'disable-model-invocation': { 'my-skill': true } },
      },
    });
    const forced =
      'Custom\n<skills><available_skills><skill><name>my-skill</name></skill></available_skills></skills>';

    for (let run = 0; run < 2; run++) {
      const result = await handlerFor('before_agent_start')(
        beforeAgentStartEvent([promptSkill(root, 'my-skill', true)], forced),
      );
      expect(result).toBeUndefined();
    }

    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Another extension replaced the system prompt'),
      'warning',
    );
  });

  // F9: one session start shows each distinct problem once.
  it('shows a broken settings file once at session start', async () => {
    const { handlerFor, notify, root } = await mountExtensionInAgentDir({});
    writeFileSync(join(root, 'pi-context.json'), '{ broken');

    await handlerFor('session_start')();

    const messages = notify.mock.calls.map((call) => String(call[0]));
    expect(messages.filter((message) => message.includes('not valid JSON'))).toHaveLength(1);
    expect(new Set(messages).size).toBe(messages.length);
  });

  // Issue requirement 4: the report counts a settings-Manual skill as Manual while idle.
  it('measures the idle prompt and discovered skills with the Manual map applied', async () => {
    const { root } = await mountExtensionInAgentDir({
      'pi-context.json': {
        skills: { 'disable-model-invocation': { 'my-skill': true } },
      },
    });
    skillFixture(root, 'my-skill');
    skillFixture(root, 'other');
    const skills = [promptSkill(root, 'my-skill'), promptSkill(root, 'other')];
    const { formatSkillsForPrompt } = await vi.importActual<{
      formatSkillsForPrompt: (skills: unknown[], tool: string) => string;
    }>('@earendil-works/pi-coding-agent');
    const promptWith = (list: unknown[]): string =>
      `Preamble\n\n<skills>\n${formatSkillsForPrompt(list, 'read').trim()}\n</skills>\n\n<cwd>\n/repo\n</cwd>`;

    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [],
      totalChars: 0,
      totalTokens: 0,
      skills: [],
      skillsCatalogPresent: true,
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    SHOW_REPORT_MOCK.mockResolvedValue(undefined);

    let handler: CommandHandler | null = null;
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(
        (_name: string, { handler: registeredHandler }: { handler: CommandHandler }) => {
          handler = registeredHandler;
        },
      ),
      getAllTools: vi.fn(() => []),
      getActiveTools: vi.fn(() => ['read']),
    };
    const { default: extension } = await import('./index.js');
    await extension(fromPartial(pi));

    const options = {
      cwd: '/repo',
      selectedTools: ['read'],
      hiddenTools: [],
      skills,
    };
    await requireHandler(handler)([], {
      getSystemPrompt: () => promptWith(skills),
      getSystemPromptOptions: () => options,
      getContextUsage: () => null,
      hasUI: true,
      isIdle: () => true,
      cwd: NO_PROJECT_DIR,
      isProjectTrusted: () => true,
    });

    expect(PARSE_SYSTEM_PROMPT_MOCK).toHaveBeenLastCalledWith(
      promptWith([promptSkill(root, 'other')]),
      expect.objectContaining({
        skills: [promptSkill(root, 'my-skill', true), promptSkill(root, 'other')],
      }),
    );
    // Pi's base options stay as Pi gave them.
    expect(options.skills).toStrictEqual([
      promptSkill(root, 'my-skill'),
      promptSkill(root, 'other'),
    ]);
    const discovered = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.discoveredSkills ?? [];
    const modes = new Map(discovered.map((skill) => [skill.name, skill.mode]));
    expect(modes.get('my-skill')).toBe('manual');
    expect(modes.get('other')).toBe('enabled');
  });
});

describe('source trace', () => {
  const SYSTEM_PROMPT = [
    'You are an expert coding assistant.',
    '',
    '<tools>',
    '- read: Read file contents',
    '- web_search: Search the web',
    '</tools>',
    '',
    '<rules>',
    '- Verify results before citing',
    '- Be concise in your responses',
    '</rules>',
  ].join('\n');

  const LIVE_TOOLS = [
    {
      name: 'read',
      description: 'Read',
      parameters: {},
      sourceInfo: { path: 'builtin:read', source: 'builtin' },
    },
    {
      name: 'web_search',
      description: 'Search',
      parameters: {},
      sourceInfo: { path: '/ext/web-search/index.ts', source: 'local' },
    },
    {
      name: 'quiet_helper',
      description: 'Hidden helper',
      parameters: {},
      sourceInfo: { path: '/ext/helper/index.ts', source: 'local' },
    },
  ];

  const FULL_OPTIONS = {
    cwd: '/repo',
    selectedTools: ['read', 'web_search', 'quiet_helper'],
    hiddenTools: ['quiet_helper'],
    toolSnippets: { read: 'Read file contents', web_search: 'Search the web' },
    toolGuidelines: {
      web_search: ['Verify results before citing'],
      quiet_helper: ['Verify results before citing'],
    },
  };

  async function runTrace(
    promptOptions: unknown,
    options: { idle?: boolean; beforeTrace?: () => void } = {},
  ): Promise<BasePromptTraceResult> {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-trace-'));
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    try {
      PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
        sections: [
          {
            label: 'System prompt [SYSTEM.md]',
            chars: SYSTEM_PROMPT.length,
            tokens: SYSTEM_PROMPT.length,
            content: SYSTEM_PROMPT,
          },
        ],
        totalChars: SYSTEM_PROMPT.length,
        totalTokens: SYSTEM_PROMPT.length,
        skills: [],
      });
      BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
      ESTIMATE_TOKENS_MOCK.mockImplementation((text) => text.length);
      SHOW_REPORT_MOCK.mockResolvedValue(undefined);

      let registeredCommand: { handler: CommandHandler } | undefined;
      const pi = {
        on: vi.fn(),
        registerCommand: vi.fn((_name: string, command: { handler: CommandHandler }) => {
          registeredCommand = command;
        }),
        getAllTools: vi.fn(() => LIVE_TOOLS),
        getActiveTools: vi.fn(() => ['read', 'web_search']),
        setActiveTools: vi.fn(),
      };

      const { default: extension } = await import('./index.js');
      await extension(fromPartial(pi));
      await requireHandler(registeredCommand?.handler ?? null)(
        [],
        fromPartial({
          getSystemPrompt: () => SYSTEM_PROMPT,
          getSystemPromptOptions: () => promptOptions,
          getContextUsage: () => null,
          hasUI: true,
          isIdle: () => options.idle ?? true,
          cwd: NO_PROJECT_DIR,
          isProjectTrusted: () => true,
        }),
      );

      const onRunTrace = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.onRunTrace;
      if (!onRunTrace) {
        throw new Error('showReport received no onRunTrace callback');
      }
      options.beforeTrace?.();
      return await onRunTrace();
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  }

  // Requirement: the trace attributes prompt lines from the running session's live tools
  // (recorded source plus the prompt text Pi rendered), not from a second extension load.
  it('attributes extension lines to the live tool source path', async () => {
    const trace = await runTrace(FULL_OPTIONS);

    expect(trace.errors).toStrictEqual([]);
    const webBucket = trace.buckets.find((bucket) => bucket.id === '/ext/web-search/index.ts');
    expect(webBucket?.lineCount).toBe(2);
    // read (Pi-provided) and "Be concise" (a Pi core rule).
    expect(trace.buckets.find((bucket) => bucket.id === 'built-in')?.lineCount).toBe(2);
  });

  // Requirement: a hidden tool renders no lines, so it is not credited for a guideline that
  // an active tool also declares.
  it('does not credit hidden tools', async () => {
    const trace = await runTrace(FULL_OPTIONS);

    expect(trace.buckets.find((bucket) => bucket.id === 'shared')).toBeUndefined();
    expect(trace.buckets.find((bucket) => bucket.id === '/ext/helper/index.ts')).toBeUndefined();
  });

  // Requirement (regression for trust bypass and side effects): the trace must not load
  // extensions, run their factories or resolve and install packages.
  it('calls no Pi extension loader or package manager', async () => {
    RESOURCE_LOADER_SPY.mockClear();
    PACKAGE_MANAGER_SPY.mockClear();
    DISCOVER_EXTENSIONS_SPY.mockClear();

    // Opening the overlay lists skills through Pi's package manager; the trace itself must not.
    await runTrace(FULL_OPTIONS, { beforeTrace: () => PACKAGE_MANAGER_SPY.mockClear() });

    expect(RESOURCE_LOADER_SPY).not.toHaveBeenCalled();
    expect(PACKAGE_MANAGER_SPY).not.toHaveBeenCalled();
    expect(DISCOVER_EXTENSIONS_SPY).not.toHaveBeenCalled();
  });

  // Requirement: when Pi does not expose per-tool prompt text, the trace reports itself as
  // partial instead of claiming a complete attribution.
  it('reports a partial trace when Pi exposes no per-tool prompt text', async () => {
    const trace = await runTrace({ cwd: '/repo' });

    expect(trace.errors).toHaveLength(1);
    expect(
      trace.buckets.find((bucket) => bucket.id === '/ext/web-search/index.ts'),
    ).toBeUndefined();
  });

  // Requirement: during a run the displayed prompt can differ from Pi's base options, so
  // the trace must not claim to be complete.
  it('reports a partial trace when opened during a run', async () => {
    const trace = await runTrace(FULL_OPTIONS, { idle: false });

    expect(trace.errors.map((error) => error.source)).toStrictEqual(['ctx.isIdle()']);
  });
});
