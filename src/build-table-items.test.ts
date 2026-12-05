import { buildTableItems } from './build-table-items.js';
import type { ParsedPrompt } from './types.js';

function summarizeItems(
  items: {
    label: string;
    tokens: number;
    drillable: boolean;
    children?: unknown[];
  }[],
) {
  return items.map((i) => ({
    label: i.label,
    tokens: i.tokens,
    drillable: i.drillable,
    childCount: i.children?.length ?? 0,
  }));
}

describe('budget section table rows', () => {
  it('marks Skills Budget Sections as drillable through the shared section predicate', () => {
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 100, tokens: 25 },
        { label: 'Skills (0)', chars: 0, tokens: 0 },
      ],
      totalChars: 100,
      totalTokens: 25,
      skills: [],
    };

    const skillsItem = buildTableItems(parsed).find((item) => item.label === 'Skills (0)');

    expect(skillsItem?.drillable).toBeTruthy();
  });

  it('preserves prompt injection order, percentages, content, and child rows', () => {
    const parsed: ParsedPrompt = {
      sections: [
        {
          label: 'System prompt [SYSTEM.md]',
          chars: 5000,
          tokens: 200,
          content: 'base instructions',
        },
        {
          label: 'Context files [AGENTS.md]',
          chars: 3000,
          tokens: 700,
          children: [
            {
              label: '/home/user/.pi/agent/AGENTS.md',
              chars: 1500,
              tokens: 150,
              content: 'user agents',
            },
            {
              label: '/home/user/project/AGENTS.md',
              chars: 1500,
              tokens: 550,
            },
          ],
        },
        {
          label: 'Skills (3)',
          chars: 2000,
          tokens: 500,
          children: [
            { label: 'brainstorming', chars: 800, tokens: 200 },
            { label: 'tdd', chars: 700, tokens: 175 },
            { label: 'debugging', chars: 500, tokens: 125 },
          ],
        },
        { label: 'Metadata [date/time, cwd]', chars: 200, tokens: 50 },
      ],
      totalChars: 10_200,
      totalTokens: 1450,
      skills: [],
    };

    const items = buildTableItems(parsed);

    expect(summarizeItems(items)).toMatchInlineSnapshot(`
      [
        {
          "childCount": 0,
          "drillable": false,
          "label": "System prompt [SYSTEM.md]",
          "tokens": 200,
        },
        {
          "childCount": 2,
          "drillable": true,
          "label": "Context files [AGENTS.md]",
          "tokens": 700,
        },
        {
          "childCount": 3,
          "drillable": true,
          "label": "Skills (3)",
          "tokens": 500,
        },
        {
          "childCount": 0,
          "drillable": false,
          "label": "Metadata [date/time, cwd]",
          "tokens": 50,
        },
      ]
    `);
    expect(items.find((item) => item.label === 'System prompt [SYSTEM.md]')?.content).toBe(
      'base instructions',
    );
    expect(
      items.find((item) => item.label === 'Context files [AGENTS.md]')?.children?.[0]?.content,
    ).toBe('user agents');
    expect(items.find((item) => item.label === 'System prompt [SYSTEM.md]')?.pct).toBeCloseTo(
      (200 / 1450) * 100,
    );
    expect(
      items
        .find((item) => item.label === 'Context files [AGENTS.md]')
        ?.children?.map((child) => child.label),
    ).toStrictEqual(['/home/user/.pi/agent/AGENTS.md', '/home/user/project/AGENTS.md']);
  });
});
