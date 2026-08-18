import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fromPartial } from '@total-typescript/shoehorn';

import type { ParsedPrompt, PromptSection } from './types.js';

type CommandHandler = (
  args: string[],
  ctx: {
    getSystemPrompt(): string;
    getSystemPromptOptions?(): unknown;
    getContextUsage(): { contextWindow?: number } | null;
    hasUI: boolean;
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
  showReport(parsed: ParsedPrompt, ...args: unknown[]): Promise<void>;
}

function requireHandler(handler: CommandHandler | null): CommandHandler {
  if (handler === null) {
    throw new Error('token-burden handler not registered');
  }

  return handler;
}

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
  it('exports a default function', async () => {
    const mod = await import('./index.js');
    expectTypeOf(mod.default).toBeFunction();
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
});
