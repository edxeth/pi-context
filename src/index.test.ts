import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fromPartial } from '@total-typescript/shoehorn';

import type { BasePromptTraceResult } from './base-trace/index.js';
import type { ParsedPrompt, PromptSection } from './types.js';

type CommandHandler = (
  args: string[],
  ctx: {
    getSystemPrompt(): string;
    getSystemPromptOptions?(): unknown;
    getContextUsage(): { contextWindow?: number } | null;
    hasUI: boolean;
    isIdle(): boolean;
    model?: { api?: string; provider?: string; contextWindow?: number };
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
  formatSkillsPromptSection(
    skills: { name: string; description: string; filePath: string; mode: string }[],
  ): string;
}

interface ReportViewModule {
  showReport(
    parsed: ParsedPrompt,
    ctx: unknown,
    options?: {
      onToolToggle?: (toolName: string, activeToolNames: string[]) => PromptSection | null;
      persistedDisabledTools?: readonly string[];
      onRunTrace?: () => Promise<BasePromptTraceResult>;
    },
  ): Promise<void>;
}

function requireHandler(handler: CommandHandler | null): CommandHandler {
  if (handler === null) {
    throw new Error('token-burden handler not registered');
  }

  return handler;
}

type CapturedHandler = (event: unknown) => Promise<void> | void;

interface SessionStartExtensionMount {
  pi: {
    registerCommand: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    getAllTools: ReturnType<typeof vi.fn>;
    getActiveTools: ReturnType<typeof vi.fn>;
    setActiveTools: ReturnType<typeof vi.fn>;
  };
  handlerFor: (event: string) => (event?: unknown) => Promise<void>;
}

const pendingCleanups: Array<() => void> = [];

async function mountExtensionWithPersistedTools(
  disabledTools: string[],
  options: { argv: string[]; allTools: string[]; activeTools: string[] },
): Promise<SessionStartExtensionMount> {
  const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-session-start-'));
  writeFileSync(
    join(root, 'settings.json'),
    JSON.stringify({ tokenBurdenDisabledTools: disabledTools }),
  );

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

  const handlerFor = (event: string): ((event?: unknown) => Promise<void>) => {
    const handler = handlers.get(event);
    if (!handler) {
      throw new Error(`no handler registered for ${event}`);
    }
    return (arg?: unknown) => Promise.resolve(handler(arg ?? { type: event, reason: 'startup' }));
  };

  return { pi, handlerFor };
}

// Source Trace must never load extensions or resolve packages; these spies record any attempt.
const RESOURCE_LOADER_SPY = vi.fn();
const PACKAGE_MANAGER_SPY = vi.fn();
const DISCOVER_EXTENSIONS_SPY = vi.fn();

vi.mock(import('@earendil-works/pi-coding-agent'), async (importOriginal) => ({
  ...(await importOriginal()),
  DefaultResourceLoader: RESOURCE_LOADER_SPY,
  DefaultPackageManager: PACKAGE_MANAGER_SPY,
  discoverAndLoadExtensions: DISCOVER_EXTENSIONS_SPY,
}));

const PARSE_SYSTEM_PROMPT_MOCK = vi.fn<ParserModule['parseSystemPrompt']>();
const BUILD_TOOL_DEFINITIONS_SECTION_MOCK = vi.fn<ParserModule['buildToolDefinitionsSection']>();
const ESTIMATE_TOKENS_MOCK = vi.fn<ParserModule['estimateTokens']>();
const TOOL_ENVELOPE_FOR_MODEL_MOCK = vi.fn<ParserModule['toolEnvelopeForModel']>();
const SHOW_REPORT_MOCK = vi.fn<ReportViewModule['showReport']>();
const FORMAT_SKILL_PROMPT_ENTRY_MOCK = vi.fn<SkillsModule['formatSkillPromptEntry']>();
const FORMAT_SKILLS_PROMPT_SECTION_MOCK = vi.fn<SkillsModule['formatSkillsPromptSection']>();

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
  formatSkillsPromptSection: FORMAT_SKILLS_PROMPT_SECTION_MOCK,
}));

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
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-toggle-persist-'));
    const settingsPath = join(root, 'settings.json');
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

      const setActiveTools = vi.fn();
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
        }),
      );

      const onToolToggle = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.onToolToggle;
      expect(onToolToggle).toBeTypeOf('function');

      // Disabling bash removes it from the active set and persists the denylist entry.
      onToolToggle?.('bash', ['read']);
      expect(setActiveTools).toHaveBeenCalledWith(['read']);
      expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toMatchObject({
        tokenBurdenDisabledTools: ['bash'],
      });

      // Re-enabling bash removes the denylist entry.
      onToolToggle?.('bash', ['read', 'bash']);
      expect(setActiveTools).toHaveBeenCalledWith(['read', 'bash']);
      expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toMatchObject({
        tokenBurdenDisabledTools: [],
      });
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the persisted disabled-tool denylist to the report view', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-denylist-'));
    const settingsPath = join(root, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ tokenBurdenDisabledTools: ['bash'] }));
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
        { path: '/home/user/project/AGENTS.override.md', content: '# Override rules' },
      ],
      skills: [],
    };

    await runHandler([], {
      getSystemPrompt: () => 'prompt',
      getSystemPromptOptions: () => promptOptions,
      getContextUsage: () => null,
      hasUI: false,
      isIdle: () => true,
      model: { api: 'anthropic-messages', provider: 'openrouter' },
    });

    expect(TOOL_ENVELOPE_FOR_MODEL_MOCK).toHaveBeenCalledWith('anthropic-messages', 'openrouter');
    expect(BUILD_TOOL_DEFINITIONS_SECTION_MOCK).toHaveBeenCalledWith(tools, ['read'], 'anthropic');
    expect(PARSE_SYSTEM_PROMPT_MOCK).toHaveBeenCalledWith('prompt', promptOptions);
  });

  it('reconstructs only model-visible skills when Pi omits the literal catalog', async () => {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 10, tokens: 2 },
        { label: 'Metadata [date/time, cwd]', chars: 5, tokens: 1 },
      ],
      totalChars: 15,
      totalTokens: 3,
      skills: [],
      skillsCatalogPresent: false,
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    FORMAT_SKILL_PROMPT_ENTRY_MOCK.mockReturnValue('entry');
    FORMAT_SKILLS_PROMPT_SECTION_MOCK.mockReturnValue('estimated skill catalog');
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
    });

    const parsed = PARSE_SYSTEM_PROMPT_MOCK.mock.results.at(-1);
    expect(parsed).toBeDefined();
    // The handler mutates the parsed result after the mock returns: verify
    // the estimated section is inserted but excluded from totals.
    const reportCall = SHOW_REPORT_MOCK.mock.calls.at(-1);
    const reportParsed: ParsedPrompt | undefined = reportCall?.[0];
    const estimated = reportParsed?.sections.find((section) =>
      section.label.startsWith('Agent skills'),
    );
    expect(estimated).toBeDefined();
    // Base mock total (3) plus the estimated skills section the handler adds.
    expect(reportParsed?.totalTokens).toBe(3 + (estimated?.tokens ?? 0));
    expect(reportParsed?.totalChars).toBe(15 + (estimated?.chars ?? 0));
    expect(estimated?.tokens ?? 0).toBeGreaterThan(0);
    expect(FORMAT_SKILLS_PROMPT_SECTION_MOCK).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'visible' }),
    ]);
    expect(FORMAT_SKILLS_PROMPT_SECTION_MOCK).not.toHaveBeenCalledWith([
      expect.objectContaining({ name: 'manual-only' }),
    ]);
  });

  it('omits the skills estimate when runtime rewrites injected prompt content', async () => {
    PARSE_SYSTEM_PROMPT_MOCK.mockReturnValue({
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 7498, tokens: 1900, content: 'x' },
        { label: 'Metadata [date/time, cwd]', chars: 5, tokens: 1 },
      ],
      totalChars: 7503,
      totalTokens: 1901,
      skills: [],
      skillsCatalogPresent: false,
      runtimePromptRewrites: true,
    });
    BUILD_TOOL_DEFINITIONS_SECTION_MOCK.mockReturnValue(null);
    FORMAT_SKILL_PROMPT_ENTRY_MOCK.mockReturnValue('entry');
    FORMAT_SKILLS_PROMPT_SECTION_MOCK.mockReturnValue('estimated');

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
    });

    const reportCall = SHOW_REPORT_MOCK.mock.calls.at(-1);
    const reportParsed: ParsedPrompt | undefined = reportCall?.[0];
    expect(
      reportParsed?.sections.some((section) => section.label.startsWith('Agent skills')),
    ).toBeFalsy();
    expect(reportParsed?.totalTokens).toBe(1901);
  });

  it('attaches matching SYSTEM.md and APPEND_SYSTEM.md edit paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-prompts-'));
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

  it('heals clobbered manual skills at session start', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-heal-'));
    const skillDir = join(root, 'skills', 'my-skill');
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    // Registry reinstalled the skill: flag gone, content fresh.
    writeFileSync(skillPath, '---\nname: my-skill\ndescription: fresh\n---\n\nNew body.\n');
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({ tokenBurdenManualSkills: ['my-skill'] }),
    );

    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;

    const handlers = new Map<string, (event?: unknown) => Promise<void> | void>();
    const pi = {
      registerCommand: vi.fn(),
      on: vi.fn((event: string, handler: (event?: unknown) => Promise<void> | void) => {
        handlers.set(event, handler);
      }),
      getAllTools: vi.fn(() => []),
      getActiveTools: vi.fn(() => []),
      setActiveTools: vi.fn(),
    };

    try {
      const { default: extension } = await import('./index.js');
      await extension(fromPartial(pi));

      await handlers.get('session_start')?.({ type: 'session_start', reason: 'startup' });

      const content = readFileSync(skillPath, 'utf8');
      expect(content).toContain('disable-model-invocation: true');
      expect(content).toContain('New body.');
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(root, { recursive: true, force: true });
    }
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
    options: { idle?: boolean } = {},
  ): Promise<BasePromptTraceResult> {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-trace-'));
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
        }),
      );

      const onRunTrace = SHOW_REPORT_MOCK.mock.calls.at(-1)?.[2]?.onRunTrace;
      if (!onRunTrace) {
        throw new Error('showReport received no onRunTrace callback');
      }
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

    await runTrace(FULL_OPTIONS);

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
