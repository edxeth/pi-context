import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { fromPartial } from '@total-typescript/shoehorn';
import fc from 'fast-check';

import { DisableMode, SettingsScope } from './enums.js';
import { getEditor, isReadOnlySection, mcpServersOf, showReport } from './report-view.js';
import type { ParsedPrompt, PromptSection, SkillInfo } from './types.js';

interface OverlayComponent {
  render(width: number): string[];
  invalidate(): void;
  handleInput(data: string): void;
}

interface MockTui {
  requestRender: ReturnType<typeof vi.fn>;
  terminal: { rows: number };
  stop: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
}

interface MountedOverlay {
  overlay: OverlayComponent;
  tui: MockTui;
}

type OverlayFactory = (
  tui: MockTui,
  theme: unknown,
  kb: unknown,
  done: (value: null) => void,
) => OverlayComponent;

/** A per-tool toggle: a section when the tool changed, null when it did not. */
type PerToolToggle = (toolName: string, active: boolean) => PromptSection | null;

/** The overlay's toggle handler from a per-tool one, called once per requested tool. */
function perToolToggle(toggle: PerToolToggle) {
  return (toolNames: readonly string[], active: boolean) => {
    let section: PromptSection | null = null;
    for (const name of toolNames) {
      section = toggle(name, active) ?? section;
    }
    // The rebuilt section stands for Pi's live tools.
    return section && { section, active: section.tools?.active.map((entry) => entry.name) ?? [] };
  };
}

async function mountOverlayWithTui(
  parsed: ParsedPrompt,
  discoveredSkills: SkillInfo[] = [],
  contextWindow?: number,
  onToolToggle?: PerToolToggle,
  persistedDisabledTools?: readonly string[],
): Promise<MountedOverlay> {
  let component: OverlayComponent | undefined;
  let tui: MockTui | undefined;

  const ctx = {
    ui: {
      custom: vi.fn(async (factory: OverlayFactory) => {
        tui = {
          requestRender: vi.fn(),
          terminal: { rows: 200 },
          stop: vi.fn(),
          start: vi.fn(),
        };
        component = factory(tui, undefined, undefined, vi.fn());
      }),
    },
  };

  await showReport(parsed, fromPartial(ctx), {
    contextWindow,
    discoveredSkills,
    ...(onToolToggle ? { onToolToggle: perToolToggle(onToolToggle) } : {}),
    persistedDisabledTools,
  });

  if (!component) {
    throw new Error('Overlay component was not created');
  }

  if (!tui) {
    throw new Error('Overlay TUI was not created');
  }

  return { overlay: component, tui };
}

async function mountOverlay(
  parsed: ParsedPrompt,
  discoveredSkills: SkillInfo[] = [],
  contextWindow?: number,
  onToolToggle?: PerToolToggle,
  persistedDisabledTools?: readonly string[],
): Promise<OverlayComponent> {
  const { overlay } = await mountOverlayWithTui(
    parsed,
    discoveredSkills,
    contextWindow,
    onToolToggle,
    persistedDisabledTools,
  );
  return overlay;
}

describe('showReport — rendering', () => {
  // F7: a note longer than the overlay is wrapped, not cut off before its result.
  it('shows every word of a long note at any width', async () => {
    const note =
      'Provider counted 21,307 input tokens; this o200k estimate plus ~2,678 of conversation is 13,860. Difference +7,447: it includes tokenizer differences.';
    let component: OverlayComponent | undefined;
    const ctx = {
      ui: {
        custom: vi.fn(async (factory: OverlayFactory) => {
          component = factory(
            { requestRender: vi.fn(), terminal: { rows: 200 }, stop: vi.fn(), start: vi.fn() },
            undefined,
            undefined,
            vi.fn(),
          );
        }),
      },
    };
    await showReport(
      {
        sections: [{ label: 'System prompt', chars: 10, tokens: 5 }],
        totalChars: 10,
        totalTokens: 5,
        skills: [],
      },
      fromPartial(ctx),
      { notes: [note] },
    );

    for (const width of [160, 60]) {
      const text = (component?.render(width) ?? [])
        .map((line) => stripTerminalSequences(line).replaceAll('│', ' '))
        .join(' ')
        .replaceAll(/\s+/g, ' ');
      expect(text).toContain('Difference +7,447: it includes tokenizer differences.');
    }
  });

  it('renders over-budget context window usage without crashing', async () => {
    const parsed: ParsedPrompt = {
      sections: [{ label: 'System prompt [SYSTEM.md]', chars: 1000, tokens: 150 }],
      totalChars: 1000,
      totalTokens: 150,
      skills: [],
    };

    const overlay = await mountOverlay(parsed, [], 100);

    expect(() => overlay.render(120)).not.toThrow();
    expect(overlay.render(120).join('\n')).toContain('150 / 100');
  });

  it('does not invent a zero-token Skills section from filesystem discovery alone', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 100, tokens: 25 },
        { label: 'Metadata [cwd]', chars: 30, tokens: 5 },
      ],
      totalChars: 130,
      totalTokens: 30,
      skills: [],
    };
    const manualSkill: SkillInfo = {
      name: 'manual-skill',
      description: 'Manual skill',
      filePath: '/skills/manual-skill/SKILL.md',
      locations: [
        {
          filePath: '/skills/manual-skill/SKILL.md',
          enabled: true,
          enabledWithoutExclusions: true,
          exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: '/' },
        },
      ],
      mode: DisableMode.MANUAL,
      tokens: 10,
      hasDuplicates: false,
    };

    const overlay = await mountOverlay(parsed, [manualSkill]);
    const text = overlay.render(120).join('\n');

    expect(text).not.toContain('Skills (');
  });

  it('renders the skills row as a fully counted section in the management view', async () => {
    const skill: SkillInfo = {
      name: 'tdd',
      description: 'Test first',
      filePath: '/skills/tdd/SKILL.md',
      locations: [
        {
          filePath: '/skills/tdd/SKILL.md',
          enabled: true,
          enabledWithoutExclusions: true,
          exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: '/' },
        },
      ],
      mode: DisableMode.ENABLED,
      tokens: 10,
      hasDuplicates: false,
    };
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 100, tokens: 25 },
        {
          label: 'Agent skills [2 total, 1 model-visible]',
          chars: 40,
          tokens: 10,
        },
      ],
      totalChars: 140,
      totalTokens: 35,
      skills: [],
    };

    const overlay = await mountOverlay(parsed, [skill]);
    overlay.handleInput('\u001B[B');
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).not.toContain('Estimate — not counted');
  });

  it('renders an estimated skills row counted like any other section', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 100, tokens: 25 },
        {
          label: 'Agent skills [2 total, 1 model-visible]',
          chars: 40,
          tokens: 10,
        },
      ],
      totalChars: 140,
      totalTokens: 35,
      skills: [],
    };

    const overlay = await mountOverlay(parsed, [], 100);
    const text = overlay.render(120).join('\n');

    expect(text).toContain('10 tokens');
    expect(text).toContain('28.6%');
    expect(text).toContain('35 /');
  });
});

describe('showReport — editor targets', () => {
  function withRecordingEditor(run: (openedPathFile: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-editor-'));
    const editorPath = join(root, 'editor.sh');
    const openedPathFile = join(root, 'opened-path');
    writeFileSync(editorPath, `#!/bin/sh\nprintf '%s' "$1" > "${openedPathFile}"\n`);
    chmodSync(editorPath, 0o755);
    const savedVisual = process.env.VISUAL;
    const savedEditor = process.env.EDITOR;
    process.env.VISUAL = '';
    process.env.EDITOR = editorPath;
    try {
      run(openedPathFile);
    } finally {
      process.env.VISUAL = savedVisual;
      process.env.EDITOR = savedEditor;
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('opens a file-backed system prompt section at its exact source path', async () => {
    const sourcePath = '/tmp/project/.pi/SYSTEM.md';
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'System prompt [SYSTEM.md]',
          chars: 10,
          tokens: 2,
          content: 'system text',
          editPath: sourcePath,
        },
      ],
      totalChars: 10,
      totalTokens: 2,
      skills: [],
    };
    const overlay = await mountOverlay(parsed);

    withRecordingEditor((openedPathFile) => {
      overlay.handleInput('e');
      expect(readFileSync(openedPathFile, 'utf8')).toBe(sourcePath);
    });
  });

  it('opens generated default system prompt content as a read-only temporary view', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'System prompt [SYSTEM.md]',
          chars: 12,
          tokens: 3,
          content: 'default text',
        },
      ],
      totalChars: 12,
      totalTokens: 3,
      skills: [],
    };
    const overlay = await mountOverlay(parsed);

    withRecordingEditor((openedPathFile) => {
      overlay.handleInput('e');
      const openedPath = readFileSync(openedPathFile, 'utf8');
      expect(readFileSync(openedPath, 'utf8')).toContain('Read-only view');
      expect(readFileSync(openedPath, 'utf8')).toContain('default text');
    });
  });

  it('opens the exact context file selected in drill-down', async () => {
    const sourcePath = '/repo/AGENTS.override.md';
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Context files [AGENTS.override.md]',
          chars: 20,
          tokens: 5,
          children: [
            {
              label: sourcePath,
              chars: 20,
              tokens: 5,
              content: 'rules',
              editPath: sourcePath,
            },
          ],
        },
      ],
      totalChars: 20,
      totalTokens: 5,
      skills: [],
    };
    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');

    withRecordingEditor((openedPathFile) => {
      overlay.handleInput('e');
      expect(readFileSync(openedPathFile, 'utf8')).toBe(sourcePath);
    });
  });

  it('opens the selected skill source file', async () => {
    const sourcePath = '/skills/tdd/SKILL.md';
    const skill: SkillInfo = {
      name: 'tdd',
      description: 'Test first',
      filePath: sourcePath,
      locations: [
        {
          filePath: sourcePath,
          enabled: true,
          enabledWithoutExclusions: true,
          exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: '/' },
        },
      ],
      mode: DisableMode.ENABLED,
      tokens: 10,
      hasDuplicates: false,
    };
    const parsed: ParsedPrompt = {
      sections: [{ label: 'Agent skills [1 total, 1 model-visible]', chars: 20, tokens: 10 }],
      totalChars: 20,
      totalTokens: 10,
      skills: [],
    };
    const overlay = await mountOverlay(parsed, [skill]);
    overlay.handleInput('\r');

    withRecordingEditor((openedPathFile) => {
      overlay.handleInput('e');
      expect(readFileSync(openedPathFile, 'utf8')).toBe(sourcePath);
    });
  });

  it('opens a file-backed append system prompt section at its exact source path', async () => {
    const sourcePath = '/tmp/project/.pi/APPEND_SYSTEM.md';
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 10, tokens: 2, content: 'base' },
        {
          label: 'Extra system prompt [APPEND_SYSTEM.md]',
          chars: 12,
          tokens: 3,
          content: '\n\nappended text',
          editPath: sourcePath,
        },
      ],
      totalChars: 22,
      totalTokens: 5,
      skills: [],
    };
    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\u001B[B');

    withRecordingEditor((openedPathFile) => {
      overlay.handleInput('e');
      expect(readFileSync(openedPathFile, 'utf8')).toBe(sourcePath);
    });
  });

  it('opens the selected tool definition as a temporary JSON file with exact contents', async () => {
    const toolContent = '{"name":"read","description":"Read files"}';
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [1 total, 1 active]',
          chars: 40,
          tokens: 8,
          children: [{ label: 'read', chars: 40, tokens: 8 }],
          tools: {
            active: [{ name: 'read', chars: 40, tokens: 8, content: toolContent }],
            inactive: [],
          },
        },
      ],
      totalChars: 40,
      totalTokens: 8,
      skills: [],
    };
    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');

    withRecordingEditor((openedPathFile) => {
      overlay.handleInput('e');
      const openedPath = readFileSync(openedPathFile, 'utf8');
      expect(readFileSync(openedPath, 'utf8')).toBe(toolContent);
    });
  });
});

describe('showReport — tools view', () => {
  it('opens a dedicated tools view with Active expanded', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [2 total, 1 active]',
          chars: 100,
          tokens: 10,
          children: [{ label: 'read', chars: 40, tokens: 10 }],
          tools: {
            active: [
              {
                name: 'read',
                chars: 40,
                tokens: 10,
                content: '{"name":"read"}',
              },
            ],
            inactive: [
              {
                name: 'bash',
                chars: 50,
                tokens: 12,
                content: '{"name":"bash"}',
              },
            ],
          },
        },
      ],
      totalChars: 100,
      totalTokens: 10,
      skills: [],
    };

    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('Active');
    expect(text).toContain('read');
    expect(text).toContain('10 tok');
    expect(text).not.toContain('bash');
  });

  it('marks persisted-disabled active tools as re-enabled by another extension', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [2 total, 2 active]',
          chars: 100,
          tokens: 15,
          children: [],
          tools: {
            active: [
              {
                name: 'read',
                chars: 40,
                tokens: 10,
                content: '{"name":"read"}',
              },
              {
                name: 'image_gen',
                chars: 40,
                tokens: 5,
                content: '{"name":"image_gen"}',
              },
            ],
            inactive: [],
          },
        },
      ],
      totalChars: 100,
      totalTokens: 15,
      skills: [],
    };

    const overlay = await mountOverlay(parsed, [], undefined, undefined, ['image_gen']);
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('image_gen');
    expect(text).toContain('↻');
    expect(text).toContain('re-enabled by another extension');
  });

  it('does not mark active tools when nothing is persisted-disabled', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [1 total, 1 active]',
          chars: 40,
          tokens: 10,
          children: [],
          tools: {
            active: [
              {
                name: 'image_gen',
                chars: 40,
                tokens: 10,
                content: '{"name":"image_gen"}',
              },
            ],
            inactive: [],
          },
        },
      ],
      totalChars: 40,
      totalTokens: 10,
      skills: [],
    };

    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('image_gen');
    expect(text).not.toContain('↻');
    expect(text).not.toContain('re-enabled by another extension');
  });

  it('shows Inactive as a collapsed counterfactual group by default', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [2 total, 1 active]',
          chars: 100,
          tokens: 10,
          children: [{ label: 'read', chars: 40, tokens: 10 }],
          tools: {
            active: [
              {
                name: 'read',
                chars: 40,
                tokens: 10,
                content: '{"name":"read"}',
              },
            ],
            inactive: [
              {
                name: 'bash',
                chars: 50,
                tokens: 12,
                content: '{"name":"bash"}',
              },
            ],
          },
        },
      ],
      totalChars: 100,
      totalTokens: 10,
      skills: [],
    };

    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('Inactive (1, +12 tok if enabled)');
    expect(text).not.toContain('bash');
  });

  it('expands inactive tools after navigating past active tools', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [2 total, 1 active]',
          chars: 100,
          tokens: 10,
          children: [{ label: 'read', chars: 40, tokens: 10 }],
          tools: {
            active: [
              {
                name: 'read',
                chars: 40,
                tokens: 10,
                content: '{"name":"read"}',
              },
            ],
            inactive: [
              {
                name: 'bash',
                chars: 50,
                tokens: 12,
                content: '{"name":"bash"}',
              },
            ],
          },
        },
      ],
      totalChars: 100,
      totalTokens: 10,
      skills: [],
    };

    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');
    overlay.handleInput('\u001B[B');
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('bash');
    expect(text).toContain('+12 tok if enabled');
  });

  it('expands Inactive to show per-tool counterfactual rows', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [1 total, 0 active]',
          chars: 50,
          tokens: 0,
          children: [],
          tools: {
            active: [],
            inactive: [
              {
                name: 'bash',
                chars: 50,
                tokens: 12,
                content: '{"name":"bash"}',
              },
            ],
          },
        },
      ],
      totalChars: 50,
      totalTokens: 0,
      skills: [],
    };

    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('bash');
    expect(text).toContain('+12 tok if enabled');
  });

  it('allows selecting inactive tools when no active tools are present', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [1 total, 0 active]',
          chars: 50,
          tokens: 0,
          children: [],
          tools: {
            active: [],
            inactive: [
              {
                name: 'bash',
                chars: 50,
                tokens: 12,
                content: '{"name":"bash"}',
              },
            ],
          },
        },
      ],
      totalChars: 50,
      totalTokens: 0,
      skills: [],
    };

    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');
    overlay.handleInput('\r');
    overlay.handleInput('\u001B[B');

    const selectedLine = overlay.render(120).find((line) => line.includes('▸'));

    expect(selectedLine).toContain('bash');
  });

  it('opens the selected tool definition in the editor', async () => {
    const savedVisual = process.env.VISUAL;
    const savedEditor = process.env.EDITOR;
    process.env.VISUAL = '';
    process.env.EDITOR = 'true';

    try {
      const parsed: ParsedPrompt = {
        sections: [
          {
            label: 'Tools [2 total, 1 active]',
            chars: 100,
            tokens: 10,
            children: [{ label: 'read', chars: 40, tokens: 10 }],
            tools: {
              active: [
                {
                  name: 'read',
                  chars: 40,
                  tokens: 10,
                  content: '{"name":"read"}',
                },
              ],
              inactive: [
                {
                  name: 'bash',
                  chars: 50,
                  tokens: 12,
                  content: '{"name":"bash"}',
                },
              ],
            },
          },
        ],
        totalChars: 100,
        totalTokens: 10,
        skills: [],
      };

      const { overlay, tui } = await mountOverlayWithTui(parsed);
      overlay.handleInput('\r');
      overlay.handleInput('e');

      expect(tui.stop).toHaveBeenCalledWith();
      expect(tui.start).toHaveBeenCalledWith();
      expect(tui.requestRender).toHaveBeenCalledWith(true);
    } finally {
      process.env.VISUAL = savedVisual;
      process.env.EDITOR = savedEditor;
    }
  });

  it('shows a view hint when a tool row is selected', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'Tools [2 total, 1 active]',
          chars: 100,
          tokens: 10,
          children: [{ label: 'read', chars: 40, tokens: 10 }],
          tools: {
            active: [
              {
                name: 'read',
                chars: 40,
                tokens: 10,
                content: '{"name":"read"}',
              },
            ],
            inactive: [
              {
                name: 'bash',
                chars: 50,
                tokens: 12,
                content: '{"name":"bash"}',
              },
            ],
          },
        },
      ],
      totalChars: 100,
      totalTokens: 10,
      skills: [],
    };

    const overlay = await mountOverlay(parsed);
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('view');
  });
});

describe('showReport — tool activation', () => {
  function buildParsed(toolsSection: PromptSection, extraSections = false): ParsedPrompt {
    const sections: PromptSection[] = extraSections
      ? [
          { label: 'System prompt [SYSTEM.md]', chars: 100, tokens: 100 },
          { label: 'Agent skills [1 total, 1 model-visible]', chars: 40, tokens: 10 },
          toolsSection,
        ]
      : [toolsSection];

    return {
      sections,
      totalChars: sections.reduce((sum, section) => sum + section.chars, 0),
      totalTokens: sections.reduce((sum, section) => sum + section.tokens, 0),
      skills: [],
    };
  }

  function activeToolsSection(): PromptSection {
    return {
      label: 'Tools [2 total, 1 active]',
      chars: 100,
      tokens: 10,
      children: [{ label: 'read', chars: 40, tokens: 10 }],
      tools: {
        active: [{ name: 'read', chars: 40, tokens: 10, content: '{"name":"read"}' }],
        inactive: [{ name: 'bash', chars: 50, tokens: 12, content: '{"name":"bash"}' }],
      },
    };
  }

  function noActiveToolsSection(): PromptSection {
    return {
      label: 'Tools [2 total, 0 active]',
      chars: 90,
      tokens: 0,
      children: [],
      tools: {
        active: [],
        inactive: [
          { name: 'bash', chars: 50, tokens: 12, content: '{"name":"bash"}' },
          { name: 'read', chars: 40, tokens: 10, content: '{"name":"read"}' },
        ],
      },
    };
  }

  it('disables the selected active tool and swaps in the rebuilt section', async () => {
    const activeCalls: [string, boolean][] = [];
    const overlay = await mountOverlay(
      buildParsed(activeToolsSection()),
      [],
      undefined,
      (toolName, active) => {
        activeCalls.push([toolName, active]);
        return noActiveToolsSection();
      },
    );
    overlay.handleInput('\r');

    overlay.handleInput('\r');

    expect(activeCalls).toEqual([['read', false]]);
    const text = overlay.render(120).join('\n');
    expect(text).toContain('Active (0)');
    expect(text).toContain('Inactive (2, +22 tok if enabled)');
  });

  it('enables the selected inactive tool', async () => {
    const activeCalls: [string, boolean][] = [];
    const overlay = await mountOverlay(
      buildParsed(noActiveToolsSection()),
      [],
      undefined,
      (toolName, active) => {
        activeCalls.push([toolName, active]);
        return activeToolsSection();
      },
    );
    overlay.handleInput('\r');
    overlay.handleInput('\r'); // expand Inactive group
    overlay.handleInput('\u001B[B'); // select bash

    overlay.handleInput('\r');

    expect(activeCalls).toEqual([['bash', true]]);
    const text = overlay.render(120).join('\n');
    expect(text).toContain('Active (1)');
    expect(text).toContain('read');
    expect(text).not.toContain('bash                       +12 tok if enabled');
  });

  it('keeps expand/collapse on the Inactive header without toggling tools', async () => {
    const activeCalls: [string, boolean][] = [];
    const overlay = await mountOverlay(
      buildParsed(activeToolsSection()),
      [],
      undefined,
      (toolName, active) => {
        activeCalls.push([toolName, active]);
        return noActiveToolsSection();
      },
    );
    overlay.handleInput('\r');
    overlay.handleInput('\u001B[B'); // select Inactive header

    overlay.handleInput('\r');

    expect(activeCalls).toEqual([]);
    const text = overlay.render(120).join('\n');
    expect(text).toContain('bash');
    expect(text).toContain('+12 tok if enabled');
  });

  it('does nothing on tool rows when no toggle handler is wired', async () => {
    const overlay = await mountOverlay(buildParsed(activeToolsSection()));
    overlay.handleInput('\r');

    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');
    expect(text).toContain('Active (1)');
    expect(text).toContain('Inactive (1, +12 tok if enabled)');
  });

  it('updates the Tools Budget Section totals after a toggle', async () => {
    const overlay = await mountOverlay(buildParsed(activeToolsSection()), [], undefined, () =>
      noActiveToolsSection(),
    );
    overlay.handleInput('\r');
    overlay.handleInput('\r'); // disable read
    overlay.handleInput('\u001B'); // back to sections

    const text = overlay.render(120).join('\n');
    expect(text).toContain('Tools [2 total, 0 active]');
    expect(text).toContain('0 tokens');
  });

  it('preserves tool activation changes when skill states are recalculated', async () => {
    const skill: SkillInfo = {
      name: 'tdd',
      description: 'Test first',
      filePath: '/skills/tdd/SKILL.md',
      locations: [
        {
          filePath: '/skills/tdd/SKILL.md',
          enabled: true,
          enabledWithoutExclusions: true,
          exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: '/' },
        },
      ],
      mode: DisableMode.ENABLED,
      tokens: 10,
      hasDuplicates: false,
    };
    const overlay = await mountOverlay(
      buildParsed(activeToolsSection(), true),
      [skill],
      undefined,
      () => noActiveToolsSection(),
    );
    overlay.handleInput('\u001B[B');
    overlay.handleInput('\u001B[B');
    overlay.handleInput('\r'); // open tools view on Tools row
    overlay.handleInput('\r'); // disable read
    overlay.handleInput('\u001B'); // back to sections
    overlay.handleInput('\u001B[A'); // skills row
    overlay.handleInput('\r'); // open skill-toggle view
    overlay.handleInput('\r'); // cycle skill state
    overlay.handleInput('\u001B'); // esc with pending change
    overlay.handleInput('y'); // discard

    const text = overlay.render(120).join('\n');
    expect(text).toContain('Tools [2 total, 0 active]');
  });
});

describe('showReport — MCP tools group', () => {
  const DOWN = '\u001B[B';
  const tool = (name: string, tokens: number) => ({
    name,
    chars: tokens * 4,
    tokens,
    content: JSON.stringify({ name }),
  });

  function parsedWith(
    active: ReturnType<typeof tool>[],
    inactive: ReturnType<typeof tool>[],
  ): ParsedPrompt {
    const tokens = active.reduce((sum, entry) => sum + entry.tokens, 0);
    return {
      sections: [
        {
          label: `Tools [${String(active.length + inactive.length)} total, ${String(active.length)} active]`,
          chars: tokens * 4,
          tokens,
          children: [],
          tools: { active, inactive },
        },
      ],
      totalChars: tokens * 4,
      totalTokens: tokens,
      skills: [],
    };
  }

  async function mountWithOptions(
    parsed: ParsedPrompt,
    options: Parameters<typeof showReport>[2],
    terminal = { rows: 200 },
  ): Promise<OverlayComponent> {
    let component: OverlayComponent | undefined;
    const ctx = {
      ui: {
        custom: vi.fn(async (factory: OverlayFactory) => {
          component = factory(
            { requestRender: vi.fn(), terminal, stop: vi.fn(), start: vi.fn() },
            undefined,
            undefined,
            vi.fn(),
          );
        }),
      },
    };
    await showReport(parsed, fromPartial(ctx), options);
    if (!component) {
      throw new Error('Overlay component was not created');
    }
    return component;
  }

  function renderText(overlay: OverlayComponent): string {
    return stripTerminalSequences(overlay.render(120).join('\n'));
  }

  // Requirement: Pi's mcp__* tools sit in one collapsed group that shows their total tokens.
  it('collapses active MCP tools into one group row with their total tokens', async () => {
    const overlay = await mountOverlay(
      parsedWith([tool('read', 10), tool('mcp__docs__search', 20), tool('mcp__docs__get', 5)], []),
    );
    overlay.handleInput('\r'); // Tools view

    const text = renderText(overlay);
    expect(text).toContain('Active (3)');
    expect(text).toContain('read');
    expect(text).toMatch(/MCP tools \(2\)\s+25 tok/);
    expect(text).not.toContain('mcp__docs__search');
  });

  // Requirement: the MCP group holds one group per server; the user can open a server and
  // toggle one of its tools.
  it('nests MCP tools under their server and toggles a single tool', async () => {
    const calls: [string, boolean][] = [];
    const overlay = await mountOverlay(
      parsedWith(
        [
          tool('read', 10),
          tool('mcp__docs__search', 20),
          tool('mcp__docs__get', 5),
          tool('mcp__web__fetch', 40),
        ],
        [],
      ),
      [],
      undefined,
      (name, active) => {
        calls.push([name, active]);
        return null;
      },
    );
    overlay.handleInput('\r'); // Tools view
    overlay.handleInput(DOWN); // MCP tools group
    overlay.handleInput('\r'); // expand, no toggle

    expect(calls).toEqual([]);
    const servers = renderText(overlay);
    expect(servers).toMatch(/MCP tools \(3\)\s+65 tok/);
    expect(servers).toMatch(/web \(1\)\s+40 tok/);
    expect(servers).toMatch(/docs \(2\)\s+25 tok/);
    expect(servers).not.toContain('search');

    overlay.handleInput(DOWN); // web (largest first)
    overlay.handleInput(DOWN); // docs
    overlay.handleInput('\r'); // expand docs, no toggle
    expect(calls).toEqual([]);
    const tools = renderText(overlay);
    expect(tools).toMatch(/· search\s+20 tok/);
    expect(tools).toMatch(/· get\s+5 tok/);

    overlay.handleInput(DOWN); // search (largest first)
    overlay.handleInput('\r');
    expect(calls).toEqual([['mcp__docs__search', false]]);
  });

  // Requirement: a server row shows the server's name from Pi's tool namespace.
  it("labels a server group with Pi's namespace name", async () => {
    const server = { key: 'mcp__chrome_devtools', label: 'chrome-devtools' };
    const component = await mountWithOptions(
      parsedWith([tool('mcp__chrome_devtools__click', 10)], []),
      { mcpServers: new Map([['mcp__chrome_devtools__click', server]]) },
    );
    component.handleInput('\r'); // Tools view
    component.handleInput('\r'); // expand MCP tools
    component.handleInput(DOWN); // chrome-devtools
    component.handleInput('\r'); // expand

    const text = stripTerminalSequences(component.render(120).join('\n'));
    expect(text).toMatch(/chrome-devtools \(1\)\s+10 tok/);
    expect(text).toMatch(/· click\s+10 tok/);
  });

  // Requirement: Space on a server row turns all its tools in that section to the other side.
  it.each([
    ['Inactive', true],
    ['Active', false],
  ])('turns a whole server over with Space in %s', async (_section, inactive) => {
    const docs = [tool('mcp__docs__search', 20), tool('mcp__docs__get', 5)];
    const calls: [string, boolean][] = [];
    const overlay = await mountOverlay(
      parsedWith(inactive ? [] : docs, inactive ? docs : []),
      [],
      undefined,
      (name, active) => {
        calls.push([name, active]);
        return null;
      },
    );
    overlay.handleInput('\r'); // Tools view
    if (inactive) {
      overlay.handleInput('\r'); // expand Inactive
      overlay.handleInput(DOWN); // MCP tools
    }
    overlay.handleInput('\r'); // expand MCP tools
    overlay.handleInput(DOWN); // docs
    overlay.handleInput(' ');

    expect(calls).toEqual([
      ['mcp__docs__search', inactive],
      ['mcp__docs__get', inactive],
    ]);
  });

  // Requirement: inactive MCP tools get their own collapsed group inside Inactive.
  it('groups inactive MCP tools inside the expanded Inactive group', async () => {
    const overlay = await mountOverlay(
      parsedWith(
        [tool('read', 10)],
        [tool('bash', 12), tool('mcp__docs__search', 30), tool('mcp__web__fetch', 8)],
      ),
    );
    overlay.handleInput('\r'); // Tools view
    overlay.handleInput(DOWN); // Inactive header
    overlay.handleInput('\r'); // expand Inactive

    const inactive = renderText(overlay);
    expect(inactive).toContain('Inactive (3, +50 tok if enabled)');
    expect(inactive).toMatch(/bash\s+\+12 tok if enabled/);
    expect(inactive).toMatch(/MCP tools \(2\)\s+\+38 tok if enabled/);
    expect(inactive).not.toContain('mcp__docs__search');

    overlay.handleInput(DOWN); // bash
    overlay.handleInput(DOWN); // MCP tools group
    overlay.handleInput('\r'); // expand

    const servers = renderText(overlay);
    expect(servers).toMatch(/docs \(1\)\s+\+30 tok if enabled/);
    expect(servers).toMatch(/web \(1\)\s+\+8 tok if enabled/);

    overlay.handleInput(DOWN); // docs
    overlay.handleInput('\r'); // expand
    expect(renderText(overlay)).toMatch(/· search\s+\+30 tok if enabled/);
  });

  /**
   * Open Inactive, the MCP row and the docs server row, after a measured request. `live` is
   * Pi's active set, which Pi keeps: it ignores tools in `refuse`.
   */
  async function measuredDocs(
    calls: [readonly string[], boolean][],
    refuse: readonly string[] = [],
    live = new Set(['mcp__docs__a']),
  ): Promise<OverlayComponent> {
    const a = tool('mcp__docs__a', 20);
    const b = tool('mcp__docs__b', 10);
    const overlay = await mountWithOptions(parsedWith([], [a, b]), {
      // Another extension turned a back on although the user's settings have it off.
      activeTools: ['mcp__docs__a'],
      persistedDisabledTools: ['mcp__docs__a'],
      measuredRequest: { predictNext: () => ({ delta: 0, notPredicted: [] }) },
      onToolToggle: (names, active) => {
        calls.push([names, active]);
        for (const name of names.filter((candidate) => !refuse.includes(candidate))) {
          if (active) {
            live.add(name);
          } else {
            live.delete(name);
          }
        }
        const section = parsedWith([], [a, b]).sections[0];
        if (!section) {
          throw new Error('missing Tools section');
        }
        return { section, active: [...live] };
      },
    });
    overlay.handleInput('\r'); // Tools view
    overlay.handleInput('\r'); // expand Inactive
    overlay.handleInput(DOWN); // MCP tools
    overlay.handleInput('\r'); // expand
    overlay.handleInput(DOWN); // docs
    return overlay;
  }

  // Review 2 F1, F4: Space sends every tool of the server in one call, also a tool another
  // extension already turned on, so the saved settings follow the whole server.
  it('turns a whole server on in one call, including tools already live', async () => {
    const calls: [readonly string[], boolean][] = [];
    const overlay = await measuredDocs(calls);
    overlay.handleInput(' ');

    expect(calls).toEqual([[['mcp__docs__a', 'mcp__docs__b'], true]]);
    expect(renderText(overlay)).not.toContain('↻');
  });

  // Review 2 F3: the footer names what the next Space does, also once all tools changed.
  it('offers to turn a fully changed server back in the footer', async () => {
    const calls: [readonly string[], boolean][] = [];
    const overlay = await measuredDocs(calls);
    expect(renderText(overlay)).toContain('space enable all');
    overlay.handleInput(' ');

    expect(renderText(overlay)).toContain('space disable all');
    overlay.handleInput(' ');
    expect(calls.at(-1)).toEqual([['mcp__docs__a', 'mcp__docs__b'], false]);
  });

  // Review 2 F2: a tool Pi refuses to turn on stays off in the overlay.
  it('keeps a tool that Pi refused off', async () => {
    const calls: [readonly string[], boolean][] = [];
    const overlay = await measuredDocs(calls, ['mcp__docs__b']);
    overlay.handleInput(' ');

    const text = renderText(overlay);
    expect(text).toMatch(/docs \(2\) \(1 pending\)/);
    expect(text).toContain('space enable all');
  });

  // Review 2 closure F2: a tool Pi withdrew while the overlay was open is not counted as on.
  it('follows Pi when a tool was withdrawn while the overlay was open', async () => {
    const calls: [readonly string[], boolean][] = [];
    const live = new Set(['mcp__docs__a']);
    const overlay = await measuredDocs(calls, ['mcp__docs__a'], live);
    live.delete('mcp__docs__a'); // the server withdrew a; Pi keeps it hidden
    overlay.handleInput(' ');

    const text = renderText(overlay);
    expect(text).toMatch(/docs \(2\) \(1 pending\)/);
    expect(text).toContain('space enable all');
    overlay.handleInput(' ');
    expect(calls.at(-1)?.[1]).toBe(true);
  });

  // Reported bug: on a short terminal Pi cut the overlay's bottom, footer included. The overlay
  // shows fewer list rows instead, keeps the selection on screen, and follows a resize.
  it('fits a short terminal by showing fewer list rows', async () => {
    const terminal = { rows: 200 };
    const many = Array.from({ length: 12 }, (_, i) => tool(`mcp__docs__t${String(i)}`, 10 + i));
    const overlay = await mountWithOptions(parsedWith([tool('read', 10)], many), {}, terminal);
    overlay.handleInput('\r'); // Tools view
    overlay.handleInput(DOWN); // Inactive
    overlay.handleInput('\r'); // expand
    overlay.handleInput(DOWN); // MCP tools
    overlay.handleInput('\r'); // expand
    overlay.handleInput(DOWN); // docs
    overlay.handleInput('\r'); // expand
    for (let i = 0; i < 8; i++) {
      overlay.handleInput(DOWN); // down into the docs tools
    }
    const fullHeight = overlay.render(120).length;
    const listRows = (lines: string[]) => lines.filter((line) => /tok if enabled/.test(line));
    expect(listRows(overlay.render(120))).toHaveLength(8);

    terminal.rows = fullHeight - 4;
    const short = overlay.render(120);
    expect(short.length).toBeLessThanOrEqual(terminal.rows);
    expect(short.join('\n')).toContain('navigate');
    expect(short.filter((line) => line.includes('▸'))).toHaveLength(1);
    expect(listRows(short)).toHaveLength(4);

    terminal.rows = 200;
    expect(listRows(overlay.render(120))).toHaveLength(8);
  });

  // Review 2 F5: a narrow footer still shows the server action.
  it('shows the server action in a 40-column footer', async () => {
    const overlay = await measuredDocs([]);
    const text = stripTerminalSequences(overlay.render(40).join('\n'));
    expect(text).toContain('space enable all');
  });

  // Review F1: turning off the last active MCP tool removes its group; a row stays selected.
  it('keeps a row selected when a toggle removes the MCP group', async () => {
    const read = tool('read', 10);
    const search = tool('mcp__docs__search', 20);
    const overlay = await mountOverlay(parsedWith([read, search], []), [], undefined, () => {
      const section = parsedWith([read], [search]).sections[0];
      if (!section) {
        throw new Error('missing Tools section');
      }
      return section;
    });
    overlay.handleInput('\r'); // Tools view
    overlay.handleInput(DOWN); // MCP tools group
    overlay.handleInput('\r'); // expand
    overlay.handleInput(DOWN); // docs
    overlay.handleInput('\r'); // expand
    overlay.handleInput(DOWN); // search
    overlay.handleInput('\r'); // turn it off

    const selected = overlay.render(120).filter((line) => line.includes('▸'));
    expect(selected).toHaveLength(1);
  });

  async function mountLive(width: number): Promise<string> {
    // Pi has the MCP tool live although the measured row lists it inactive, and the
    // user's settings have it off: another extension turned it back on.
    const component = await mountWithOptions(
      parsedWith([tool('read', 10)], [tool('mcp__docs__search', 10)]),
      {
        activeTools: ['read', 'mcp__docs__search'],
        persistedDisabledTools: ['mcp__docs__search'],
      },
    );
    component.handleInput('\r'); // Tools view
    component.handleInput(DOWN); // Inactive header
    component.handleInput('\r'); // expand
    return stripTerminalSequences(component.render(width).join('\n'));
  }

  // Review F2: a collapsed group still shows that another extension re-enabled a tool in it.
  it('marks a collapsed inactive MCP group whose tool another extension re-enabled', async () => {
    const text = await mountLive(120);
    expect(text).toMatch(/MCP tools \(1\) ↻ \(1 pending\)/);
    expect(text).toContain('re-enabled by another extension');
  });

  // Review F3: the group's status stays readable on a narrow terminal; the label is cut instead.
  it('keeps the pending count of a collapsed group at 40 columns', async () => {
    const text = await mountLive(40);
    expect(text).toMatch(/MCP tools \(1\) ↻ \(1 pend\.\)/);
  });

  // Review F6: at 40 columns every selectable MCP tool still shows its whole name and status.
  it('keeps the names of pending MCP tools apart at 40 columns', async () => {
    const component = await mountWithOptions(
      parsedWith([], [tool('mcp__x__find_a', 10), tool('mcp__x__find_b', 10)]),
      { activeTools: ['mcp__x__find_a', 'mcp__x__find_b'] },
    );
    component.handleInput('\r'); // Tools view
    component.handleInput('\r'); // expand Inactive
    component.handleInput(DOWN); // MCP tools group
    component.handleInput('\r'); // expand
    component.handleInput(DOWN); // server x
    component.handleInput('\r'); // expand

    const text = stripTerminalSequences(component.render(40).join('\n'));
    expect(text).toMatch(/MCP tools \(2\) \(2 pending\)\s+\+20 tok/);
    expect(text).toMatch(/x \(2\) \(2 pending\)\s+\+20 tok/);
    expect(text).toMatch(/find_a \(on next msg\)\s+\+10 tok/);
    expect(text).toMatch(/find_b \(on next msg\)\s+\+10 tok/);
  });
});

describe('mcpServersOf', () => {
  // Requirement: server rows use the server's own name, which Pi gives as the namespace alias.
  it("maps each MCP tool to its namespace and the server's own name", () => {
    const servers = mcpServersOf([
      {
        name: 'mcp__chrome_devtools__click',
        namespace: { name: 'mcp__chrome_devtools', aliases: ['chrome-devtools'] },
      },
      { name: 'mcp__docs__get', namespace: { name: 'mcp__docs' } },
      { name: 'read' },
    ]);

    expect([...servers]).toEqual([
      ['mcp__chrome_devtools__click', { key: 'mcp__chrome_devtools', label: 'chrome-devtools' }],
      ['mcp__docs__get', { key: 'mcp__docs', label: 'docs' }],
    ]);
  });
});

describe('showReport — MCP tools group invariants', () => {
  interface ToolSpec {
    name: string;
    tokens: number;
    active: boolean;
  }

  const SERVERS = ['s0', 's1', 's2'];

  const toolSpecs = fc
    .uniqueArray(
      fc.record({
        server: fc.option(fc.constantFrom(...SERVERS), { nil: undefined }),
        id: fc.integer({ min: 0, max: 30 }),
        tokens: fc.integer({ min: 1, max: 100 }),
        active: fc.boolean(),
      }),
      { minLength: 1, maxLength: 8, selector: (spec) => spec.id },
    )
    .map((specs) =>
      specs.map((spec): ToolSpec => ({
        name: spec.server ? `mcp__${spec.server}__t${String(spec.id)}` : `tool${String(spec.id)}`,
        tokens: spec.tokens,
        active: spec.active,
      })),
    );

  function sectionFor(model: readonly ToolSpec[]): PromptSection {
    const entry = (spec: ToolSpec) => ({
      name: spec.name,
      chars: spec.tokens * 4,
      tokens: spec.tokens,
      content: JSON.stringify({ name: spec.name }),
    });
    const active = model.filter((spec) => spec.active);
    const tokens = active.reduce((sum, spec) => sum + spec.tokens, 0);
    return {
      label: `Tools [${String(model.length)} total, ${String(active.length)} active]`,
      chars: tokens * 4,
      tokens,
      children: [],
      tools: {
        active: active.map(entry),
        inactive: model.filter((spec) => !spec.active).map(entry),
      },
    };
  }

  /** Count and token sum of the tools in one section whose names start with `prefix`. */
  function summary(model: readonly ToolSpec[], active: boolean, prefix: string): number[] {
    const tools = model.filter((spec) => spec.active === active && spec.name.startsWith(prefix));
    return [tools.length, tools.reduce((sum, spec) => sum + spec.tokens, 0)];
  }

  // Requirement: after any sequence of moves, expands, collapses, tool toggles and server
  // toggles, exactly one row is selected and every visible group row (the MCP row, each server
  // row and the Inactive header) shows the count and token sum of its tools.
  it('keeps group totals and the selection consistent', async () => {
    await fc.assert(
      fc.asyncProperty(
        toolSpecs,
        fc.array(fc.constantFrom('\u001B[B', '\u001B[A', '\r', ' '), { maxLength: 40 }),
        async (initial, keys) => {
          const model = initial.map((spec) => ({ ...spec }));
          const section = sectionFor(model);
          const overlay = await mountOverlay(
            {
              sections: [section],
              totalChars: section.chars,
              totalTokens: section.tokens,
              skills: [],
            },
            [],
            undefined,
            (name, active) => {
              const spec = model.find((candidate) => candidate.name === name);
              if (!spec) {
                throw new Error(`toggle of unknown tool ${name}`);
              }
              spec.active = active;
              return sectionFor(model);
            },
          );
          overlay.handleInput('\r'); // Tools view

          for (const key of keys) {
            overlay.handleInput(key);
            const lines = overlay.render(120).map((line) => stripTerminalSequences(line));
            expect(lines.filter((line) => line.includes('▸'))).toHaveLength(1);

            for (const line of lines) {
              const mcp = /MCP tools \((\d+)\)\s+(\+?)(\d+) tok/.exec(line);
              if (mcp) {
                const shown = [Number(mcp[1]), Number(mcp[3])];
                expect(shown).toEqual(summary(model, mcp[2] !== '+', 'mcp__'));
              }
              const server = /[·▸] (s\d) \((\d+)\)\s+(\+?)(\d+) tok/.exec(line);
              if (server) {
                const shown = [Number(server[2]), Number(server[4])];
                const prefix = `mcp__${String(server[1])}__`;
                expect(shown).toEqual(summary(model, server[3] !== '+', prefix));
              }
              const header = /Inactive \((\d+), \+(\d+) tok if enabled\)/.exec(line);
              if (header) {
                const shown = [Number(header[1]), Number(header[2])];
                expect(shown).toEqual(summary(model, false, ''));
              }
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('showReport — re-enabled marker', () => {
  // F11 (closure review): a persisted-disabled tool the user turns back on in this
  // overlay was not re-enabled by another extension.
  it('does not mark a persisted-disabled tool the user re-enables in the overlay', async () => {
    const read = { name: 'read', chars: 40, tokens: 10, content: '{"name":"read"}' };
    const bash = { name: 'bash', chars: 50, tokens: 12, content: '{"name":"bash"}' };
    const section = (active: (typeof read)[], inactive: (typeof read)[]): PromptSection => ({
      label: `Tools [2 total, ${String(active.length)} active]`,
      chars: 90,
      tokens: active.reduce((sum, tool) => sum + tool.tokens, 0),
      children: [],
      tools: { active, inactive },
    });
    const overlay = await mountOverlay(
      {
        sections: [section([read], [bash])],
        totalChars: 90,
        totalTokens: 10,
        skills: [],
      },
      [],
      undefined,
      () => section([read, bash], []),
      ['bash'],
    );
    overlay.handleInput('\r'); // Tools view
    overlay.handleInput('\u001B[B'); // Inactive header
    overlay.handleInput('\r'); // expand
    overlay.handleInput('\u001B[B'); // bash
    overlay.handleInput('\r'); // turn bash on

    const text = stripTerminalSequences(overlay.render(120).join('\n'));
    expect(text).toContain('Active (2)');
    expect(text).not.toContain('↻');
    expect(text).not.toContain('re-enabled by another extension');
  });
});

describe('getEditor — editor resolution', () => {
  function withEnv(env: { VISUAL?: string; EDITOR?: string }, fn: () => void): void {
    const savedVisual = process.env.VISUAL;
    const savedEditor = process.env.EDITOR;
    try {
      if ('VISUAL' in env) {
        process.env.VISUAL = env.VISUAL;
      } else {
        delete process.env.VISUAL;
      }
      if ('EDITOR' in env) {
        process.env.EDITOR = env.EDITOR;
      } else {
        delete process.env.EDITOR;
      }
      fn();
    } finally {
      process.env.VISUAL = savedVisual;
      process.env.EDITOR = savedEditor;
    }
  }

  it('should prefer $VISUAL over $EDITOR', () => {
    withEnv({ VISUAL: 'code', EDITOR: 'vim' }, () => {
      expect(getEditor()).toBe('code');
    });
  });

  it('should fall back to $EDITOR when $VISUAL is unset', () => {
    withEnv({ EDITOR: 'nano' }, () => {
      expect(getEditor()).toBe('nano');
    });
  });

  it('should fall back to vi when both are unset', () => {
    withEnv({}, () => {
      expect(getEditor()).toBe('vi');
    });
  });

  it('should skip empty string $VISUAL', () => {
    withEnv({ VISUAL: '', EDITOR: 'nano' }, () => {
      expect(getEditor()).toBe('nano');
    });
  });
});

describe('isReadOnlySection — read-only detection', () => {
  it('returns true for generated sections', () => {
    expect(isReadOnlySection('System prompt [SYSTEM.md]')).toBeTruthy();
    expect(isReadOnlySection('Metadata [cwd]')).toBeTruthy();
    expect(isReadOnlySection('Extra system prompt [APPEND_SYSTEM.md]')).toBeTruthy();
  });

  it('returns false for file-backed sections', () => {
    expect(isReadOnlySection('Context files [AGENTS.md]')).toBeFalsy();
    expect(isReadOnlySection('Skills (3)')).toBeFalsy();
  });
});

// Review finding Fable F1: with six rows the one-line legend cut Tools off, and
// colours went by row position, so Metadata and Tools shared one dim colour.
describe('showReport — stacked bar legend', () => {
  function parsedWith(labels: [string, number][]): ParsedPrompt {
    const sections = labels.map(([label, tokens]) => ({ label, chars: tokens * 4, tokens }));
    return {
      sections,
      totalChars: sections.reduce((sum, section) => sum + section.chars, 0),
      totalTokens: sections.reduce((sum, section) => sum + section.tokens, 0),
      skills: [],
    };
  }

  const sixRows: [string, number][] = [
    ['System prompt [built-in SYSTEM.md]', 1128],
    ['Extra system prompt [APPEND_SYSTEM.md]', 834],
    ['Context files [AGENTS.md]', 1638],
    ['Agent skills [8 total, 8 model-visible]', 403],
    ['Metadata [cwd]', 20],
    ['Tools [12 total, 8 active]', 4300],
  ];

  /** SGR code of the legend square drawn before `name`. */
  function legendColor(text: string, name: string): string | undefined {
    const pattern = new RegExp(String.raw`\u001B\[([\d;]+)m■\u001B\[0m ${name} `);
    return pattern.exec(text)?.[1];
  }

  it('shows every row in the legend, wrapping onto more lines', async () => {
    const parsed = parsedWith(sixRows);
    const overlay = await mountOverlay(parsed, [], 200_000);
    const text = overlay.render(80).join('\n');

    expect(text).toContain('Tools 51.7%');
    expect(text).toContain('Meta 0.2%');
  });

  it('colours rows by kind, not by position', async () => {
    const six = (await mountOverlay(parsedWith(sixRows), [], 200_000)).render(80).join('\n');
    const four = (
      await mountOverlay(
        parsedWith(
          [sixRows[0], sixRows[2], sixRows[4], sixRows[5]].flatMap((row) => (row ? [row] : [])),
        ),
        [],
        200_000,
      )
    )
      .render(80)
      .join('\n');

    expect(legendColor(six, 'Tools')).toBeDefined();
    expect(legendColor(six, 'Tools')).not.toBe(legendColor(six, 'Meta'));
    expect(legendColor(four, 'Tools')).toBe(legendColor(six, 'Tools'));
    expect(legendColor(four, 'Context')).toBe(legendColor(six, 'Context'));
  });
});

describe('showReport — narrow terminals', () => {
  // Pi's TUI rejects a rendered line wider than the terminal, so no line may pass the width given.
  it('keeps every line within the given width', async () => {
    const skill: SkillInfo = {
      name: 'tdd',
      description: 'Test first',
      filePath: '/skills/tdd/SKILL.md',
      locations: [
        {
          filePath: '/skills/tdd/SKILL.md',
          enabled: true,
          enabledWithoutExclusions: true,
          exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: '/' },
        },
      ],
      mode: DisableMode.ENABLED,
      tokens: 10,
      hasDuplicates: false,
    };
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 100, tokens: 25 },
        { label: 'Agent skills [1 total, 1 model-visible]', chars: 40, tokens: 10 },
      ],
      totalChars: 140,
      totalTokens: 35,
      skills: [],
    };
    const overlay = await mountOverlay(parsed, [skill]);

    // First the section table, then the skills view, whose key hints are the longest.
    for (const keys of [[], ['\u001B[B', '\r']]) {
      for (const key of keys) {
        overlay.handleInput(key);
      }
      for (const width of [40, 60]) {
        overlay.invalidate();
        const widths = overlay.render(width).map((line) => visibleWidth(line));
        expect(Math.max(...widths)).toBeLessThanOrEqual(width);
      }
    }
  });
});
