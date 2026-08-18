import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fromPartial } from '@total-typescript/shoehorn';

import { DisableMode } from './enums.js';
import { getEditor, isReadOnlySection, showReport } from './report-view.js';
import type { ParsedPrompt, SkillInfo } from './types.js';

describe('report-view', () => {
  it('exports showReport function', () => {
    expectTypeOf(showReport).toBeFunction();
  });
});

interface OverlayComponent {
  render(width: number): string[];
  invalidate(): void;
  handleInput(data: string): void;
}

interface MockTui {
  requestRender: ReturnType<typeof vi.fn>;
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

async function mountOverlayWithTui(
  parsed: ParsedPrompt,
  discoveredSkills: SkillInfo[] = [],
  contextWindow?: number,
): Promise<MountedOverlay> {
  let component: OverlayComponent | undefined;
  let tui: MockTui | undefined;

  const ctx = {
    ui: {
      custom: vi.fn(async (factory: OverlayFactory) => {
        tui = {
          requestRender: vi.fn(),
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
): Promise<OverlayComponent> {
  const { overlay } = await mountOverlayWithTui(parsed, discoveredSkills, contextWindow);
  return overlay;
}

describe('showReport — rendering', () => {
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
        { label: 'Metadata [date/time, cwd]', chars: 30, tokens: 5 },
      ],
      totalChars: 130,
      totalTokens: 30,
      skills: [],
    };
    const hiddenSkill: SkillInfo = {
      name: 'hidden-skill',
      description: 'Hidden skill',
      filePath: '/skills/hidden-skill/SKILL.md',
      allPaths: ['/skills/hidden-skill/SKILL.md'],
      mode: DisableMode.HIDDEN,
      tokens: 10,
      hasDuplicates: false,
    };

    const overlay = await mountOverlay(parsed, [hiddenSkill]);
    const text = overlay.render(120).join('\n');

    expect(text).not.toContain('Skills (');
  });

  it('notes the uncounted estimate inside the skill management view', async () => {
    const skill: SkillInfo = {
      name: 'tdd',
      description: 'Test first',
      filePath: '/skills/tdd/SKILL.md',
      allPaths: ['/skills/tdd/SKILL.md'],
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
          counted: false,
        },
      ],
      totalChars: 100,
      totalTokens: 25,
      skills: [],
    };

    const overlay = await mountOverlay(parsed, [skill]);
    overlay.handleInput('\u001B[B');
    overlay.handleInput('\r');

    const text = overlay.render(120).join('\n');

    expect(text).toContain('Estimate — not counted');
  });

  it('renders a counterfactual skills estimate without counting it in the total', async () => {
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 100, tokens: 25 },
        {
          label: 'Agent skills [2 total, 1 model-visible]',
          chars: 40,
          tokens: 10,
          counted: false,
        },
      ],
      totalChars: 100,
      totalTokens: 25,
      skills: [],
    };

    const overlay = await mountOverlay(parsed, [], 100);
    const text = overlay.render(120).join('\n');

    expect(text).toContain('10 tokens');
    expect(text).toContain('28.6%');
    expect(text).not.toMatch(/■ Skills.*%/);
    expect(text).toContain('25 /');
  });
});

describe('showReport — editor targets', () => {
  function withRecordingEditor(run: (openedPathFile: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-editor-'));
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
      allPaths: [sourcePath],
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
    expect(isReadOnlySection('Metadata [date/time, cwd]')).toBeTruthy();
    expect(isReadOnlySection('Extra system prompt [APPEND_SYSTEM.md]')).toBeTruthy();
  });

  it('returns false for file-backed sections', () => {
    expect(isReadOnlySection('Context files [AGENTS.md]')).toBeFalsy();
    expect(isReadOnlySection('Skills (3)')).toBeFalsy();
  });
});
