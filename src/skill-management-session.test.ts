import * as path from 'node:path';

import { createSyntheticSourceInfo, formatSkillsForPrompt } from '@earendil-works/pi-coding-agent';

import { DisableMode } from './enums.js';
import { estimateTokens } from './parser.js';
import {
  ensureSkillsSectionForManagement,
  applySkillManagementToParsed,
  isSkillsBudgetSectionLabel,
  reconcileSkillsWithPrompt,
  SkillManagementSession,
} from './skill-management-session.js';
import type { ParsedPrompt, PromptSection, SkillInfo } from './types.js';

function skill(overrides: Partial<SkillInfo> & Pick<SkillInfo, 'name'>): SkillInfo {
  return {
    name: overrides.name,
    description: overrides.description ?? `${overrides.name} description`,
    filePath: overrides.filePath ?? `/skills/${overrides.name}/SKILL.md`,
    allPaths: overrides.allPaths ?? [overrides.filePath ?? `/skills/${overrides.name}/SKILL.md`],
    mode: overrides.mode ?? DisableMode.ENABLED,
    tokens: overrides.tokens ?? 10,
    hasDuplicates: overrides.hasDuplicates ?? false,
  };
}

/** Oracle: the skills row Pi sends, from Pi's own formatSkillsForPrompt and <skills> wrapper. */
function piSkillsRow(skills: SkillInfo[], tool: 'read' | 'bash' = 'read'): string {
  const catalog = formatSkillsForPrompt(
    skills
      .filter((entry) => entry.mode === DisableMode.ENABLED)
      .map((entry) => ({
        name: entry.name,
        description: entry.description,
        filePath: entry.filePath,
        baseDir: path.dirname(entry.filePath),
        sourceInfo: createSyntheticSourceInfo(entry.filePath, { source: 'test' }),
        disableModelInvocation: false,
      })),
    tool,
  ).trim();
  return catalog ? `\n\n<skills>\n${catalog}\n</skills>` : '';
}

/**
 * A parsed prompt whose skills row was measured from Pi's text. Measured
 * tokens come from prefix differences in the real prompt, so they need not
 * equal a standalone count; `boundary` models that difference.
 */
function measuredParsed(skills: SkillInfo[], boundary = 0): ParsedPrompt {
  const row = piSkillsRow(skills);
  const sections: PromptSection[] = [
    { label: 'System prompt [SYSTEM.md]', chars: 20, tokens: 100 },
    {
      label: `Agent skills [${String(skills.length)} total, 1 model-visible]`,
      chars: row.length,
      tokens: estimateTokens(row) + boundary,
      content: row,
    },
    { label: 'Metadata [cwd]', chars: 5, tokens: 1 },
  ];
  return {
    sections,
    totalChars: sections.reduce((sum, section) => sum + section.chars, 0),
    totalTokens: sections.reduce((sum, section) => sum + section.tokens, 0),
    skills: [],
  };
}

function skillsRow(parsed: ParsedPrompt): PromptSection | undefined {
  return parsed.sections.find((section) => isSkillsBudgetSectionLabel(section.label));
}

function expectRowsSumToTotal(parsed: ParsedPrompt): void {
  expect(parsed.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(
    parsed.totalTokens,
  );
}

describe('skill management session', () => {
  it('cycles a skill through visibility states while tracking pending token impact', () => {
    const tddSkill = skill({ name: 'tdd', mode: DisableMode.ENABLED, tokens: 25 });
    const original = measuredParsed([tddSkill]);
    const measuredTokens = skillsRow(original)?.tokens ?? 0;
    const session = new SkillManagementSession([tddSkill]);
    const states: [DisableMode | undefined, number][] = [];
    const record = (): void => {
      states.push([
        session.effectiveMode('tdd'),
        applySkillManagementToParsed(original, session).totalTokens,
      ]);
    };

    record();
    for (let step = 0; step < 3; step++) {
      session.cycle('tdd');
      record();
    }

    expect(states).toStrictEqual([
      [DisableMode.ENABLED, original.totalTokens],
      [DisableMode.MANUAL, original.totalTokens - measuredTokens],
      [DisableMode.DISABLED, original.totalTokens - measuredTokens],
      [DisableMode.ENABLED, original.totalTokens],
    ]);
    expect(session.pendingCount).toBe(0);
  });

  it('can discard pending edits or rebase them after save', () => {
    const browserSkill = skill({ name: 'browser-use', mode: DisableMode.ENABLED, tokens: 40 });
    const original = measuredParsed([browserSkill]);
    const session = new SkillManagementSession([browserSkill]);

    session.cycle('browser-use');
    const hidden = applySkillManagementToParsed(original, session);
    session.discardPending();
    const discarded = applySkillManagementToParsed(original, session);
    session.cycle('browser-use');
    const saved = applySkillManagementToParsed(original, session);
    session.commitPending();
    const rebased = applySkillManagementToParsed(saved, session);
    session.cycle('browser-use');
    const disabledAfterSave = applySkillManagementToParsed(saved, session);

    expect(hidden.totalTokens).toBe(original.totalTokens - (skillsRow(original)?.tokens ?? 0));
    expect(discarded).toStrictEqual({ ...original, sections: original.sections });
    expect(session.effectiveMode('browser-use')).toBe(DisableMode.DISABLED);
    expect(rebased.totalTokens).toBe(saved.totalTokens);
    expect(disabledAfterSave.totalTokens).toBe(saved.totalTokens);
  });

  it('records duplicate-skill edits once by skill name for persistence', () => {
    const session = new SkillManagementSession([
      skill({
        name: 'github',
        mode: DisableMode.ENABLED,
        tokens: 30,
        filePath: '/first/github/SKILL.md',
        allPaths: ['/first/github/SKILL.md', '/second/github/SKILL.md'],
        hasDuplicates: true,
      }),
    ]);

    session.cycle('github');
    const changes = session.changes();

    expect(changes).toStrictEqual(new Map([['github', DisableMode.MANUAL]]));

    changes.set('github', DisableMode.DISABLED);
    expect(session.effectiveMode('github')).toBe(DisableMode.MANUAL);
  });

  it('counts the full skills row when toggles cross zero visible skills', () => {
    const onlySkill = skill({ name: 'only-skill', description: 'Do the thing' });
    const manualSkill = skill({
      name: 'manual-skill',
      description: 'Use manual skill',
      mode: DisableMode.MANUAL,
    });

    const removeLast = new SkillManagementSession([onlySkill]);
    removeLast.cycle('only-skill');

    const addFirst = new SkillManagementSession([manualSkill]);
    addFirst.cycle('manual-skill');
    addFirst.cycle('manual-skill');

    expect(removeLast.tokenDelta).toBe(-estimateTokens(piSkillsRow([onlySkill])));
    expect(addFirst.tokenDelta).toBe(
      estimateTokens(piSkillsRow([{ ...manualSkill, mode: DisableMode.ENABLED }])),
    );
  });

  it('reconciles discovered enabled skills against the active prompt skills', () => {
    const activePromptSkill = {
      name: 'tdd',
      description: 'Prompt description',
      location: '/prompt/tdd/SKILL.md',
      chars: 120,
      tokens: 30,
    };
    const discovered = [
      skill({
        name: 'extra',
        mode: DisableMode.ENABLED,
        tokens: 50,
      }),
      skill({
        name: 'tdd',
        description: 'Filesystem description',
        filePath: '/filesystem/tdd/SKILL.md',
        mode: DisableMode.MANUAL,
        tokens: 10,
      }),
    ];

    const reconciled = reconcileSkillsWithPrompt(discovered, [activePromptSkill]);
    const session = new SkillManagementSession(reconciled);

    expect(
      reconciled.map(({ name, mode, description, filePath, tokens }) => ({
        name,
        mode,
        description,
        filePath,
        tokens,
      })),
    ).toStrictEqual([
      {
        name: 'extra',
        mode: DisableMode.MANUAL,
        description: 'extra description',
        filePath: '/skills/extra/SKILL.md',
        tokens: 50,
      },
      {
        name: 'tdd',
        mode: DisableMode.ENABLED,
        description: 'Prompt description',
        filePath: '/prompt/tdd/SKILL.md',
        tokens: 30,
      },
    ]);
    expect(session.tokenDelta).toBe(0);
  });

  it('uses decoded prompt skill fields when estimating toggle deltas', () => {
    const promptSkill = {
      name: 'api-helper',
      description: 'Use A&amp;B &lt; C',
      location: '/skills/A&amp;B/SKILL.md',
      chars: 120,
      tokens: 30,
    };
    const discovered = [
      skill({
        name: 'api-helper',
        description: 'Filesystem description',
        filePath: '/filesystem/api-helper/SKILL.md',
        mode: DisableMode.ENABLED,
        tokens: 10,
      }),
    ];

    const reconciled = reconcileSkillsWithPrompt(discovered, [promptSkill]);
    const session = new SkillManagementSession(reconciled);

    expect(reconciled[0]).toMatchObject({
      description: 'Use A&B < C',
      filePath: '/skills/A&B/SKILL.md',
    });
    expect(session.committedCatalog()).toBe(piSkillsRow(reconciled));
  });

  // Review finding Fable F3: predictions use Pi's own catalog text, so a skill
  // toggled and toggled back shows the measured row again, to the token.
  it("predicts the skills row with Pi's catalog text", () => {
    const tddSkill = skill({ name: 'tdd', description: 'Test first' });
    const manualSkill = skill({
      name: 'manual-helper',
      description: 'Loaded on demand',
      mode: DisableMode.MANUAL,
    });
    const original = measuredParsed([tddSkill, manualSkill], 2);
    const session = new SkillManagementSession([tddSkill, manualSkill]);

    session.cycle('manual-helper');
    session.cycle('manual-helper');
    const adjusted = applySkillManagementToParsed(original, session);
    const effective = [tddSkill, { ...manualSkill, mode: DisableMode.ENABLED }];
    const delta = estimateTokens(piSkillsRow(effective)) - estimateTokens(piSkillsRow([tddSkill]));

    expect(skillsRow(adjusted)).toMatchObject({
      label: 'Agent skills [2 total, 2 model-visible]',
      content: piSkillsRow(effective),
      tokens: (skillsRow(original)?.tokens ?? 0) + delta,
    });
    expect(skillsRow(adjusted)?.children?.map((child) => child.label)).toStrictEqual([
      'tdd',
      'manual-helper',
    ]);
    expectRowsSumToTotal(adjusted);
  });

  it('returns the measured skills row exactly after a skill is toggled and back', () => {
    const tddSkill = skill({ name: 'tdd', description: 'Test first' });
    const original = measuredParsed([tddSkill], 3);
    const session = new SkillManagementSession([tddSkill]);

    for (let step = 0; step < 3; step++) {
      session.cycle('tdd');
    }

    expect(applySkillManagementToParsed(original, session)).toStrictEqual(original);
  });

  // User decision: Pi renders no catalog without read or bash, so the predicted
  // skills cost is 0 and the row goes; a reader brings Pi's catalog back.
  it('follows tool toggles that change whether and how Pi renders the catalog', () => {
    const tddSkill = skill({ name: 'tdd', description: 'Test first' });
    const original = measuredParsed([tddSkill]);
    const measured = skillsRow(original);
    const session = new SkillManagementSession([tddSkill], {
      selectedTools: ['read', 'edit'],
      hiddenTools: [],
    });

    session.setSelectedTools(['edit']);
    const withoutReader = applySkillManagementToParsed(original, session);
    session.setSelectedTools(['bash', 'edit']);
    const withBash = applySkillManagementToParsed(original, session);

    expect(skillsRow(withoutReader)).toBeUndefined();
    expect(withoutReader.totalTokens).toBe(original.totalTokens - (measured?.tokens ?? 0));
    expect(skillsRow(withBash)?.content).toBe(piSkillsRow([tddSkill], 'bash'));
    expect(skillsRow(withBash)?.tokens).toBe(
      (measured?.tokens ?? 0) +
        estimateTokens(piSkillsRow([tddSkill], 'bash')) -
        estimateTokens(piSkillsRow([tddSkill])),
    );
    expectRowsSumToTotal(withoutReader);
    expectRowsSumToTotal(withBash);
  });

  it('leaves the skills row alone on tool toggles when Pi reported no tool selection', () => {
    const tddSkill = skill({ name: 'tdd' });
    const original = measuredParsed([tddSkill]);
    const session = new SkillManagementSession([tddSkill]);

    session.setSelectedTools(['edit']);

    expect(applySkillManagementToParsed(original, session)).toStrictEqual(original);
  });

  it('recognizes Skills Budget Section labels through a shared predicate', () => {
    expect(isSkillsBudgetSectionLabel('Skills (2)')).toBeTruthy();
    expect(isSkillsBudgetSectionLabel('Agent skills [2 total, 1 model-visible]')).toBeTruthy();
    expect(isSkillsBudgetSectionLabel('Skills')).toBeTruthy();
    expect(isSkillsBudgetSectionLabel('System prompt [SYSTEM.md]')).toBeFalsy();
    expect(isSkillsBudgetSectionLabel('Skill Visibility Store')).toBeFalsy();
  });

  it('owns Skill Management Session section-route eligibility', () => {
    const session = new SkillManagementSession([skill({ name: 'tdd', mode: DisableMode.ENABLED })]);
    const emptySession = new SkillManagementSession([]);

    expect(session.canManageSection('Skills (1)')).toBeTruthy();
    expect(session.canManageSection('System prompt [SYSTEM.md]')).toBeFalsy();
    expect(emptySession.canManageSection('Skills (0)')).toBeFalsy();
  });

  it('returns render-ready skill rows with search and pending-change state', () => {
    const tddSkill = skill({
      name: 'tdd',
      mode: DisableMode.ENABLED,
      tokens: 12,
      hasDuplicates: true,
    });
    const browserSkill = skill({
      name: 'browser-use',
      mode: DisableMode.MANUAL,
      tokens: 30,
    });
    const session = new SkillManagementSession([tddSkill, browserSkill]);

    session.cycle('browser-use');

    expect(session.skillRows('td')).toStrictEqual([
      {
        skill: tddSkill,
        label: 'tdd',
        mode: DisableMode.ENABLED,
        hasChanged: false,
        hasDuplicates: true,
        tokens: 12,
      },
    ]);
    expect(session.skillRows()).toStrictEqual([
      {
        skill: tddSkill,
        label: 'tdd',
        mode: DisableMode.ENABLED,
        hasChanged: false,
        hasDuplicates: true,
        tokens: 12,
      },
      {
        skill: browserSkill,
        label: 'browser-use',
        mode: DisableMode.DISABLED,
        hasChanged: true,
        hasDuplicates: false,
        tokens: 30,
      },
    ]);
  });
});

// F6: with every skill Manual the prompt has no catalog; a zero-token row keeps them manageable.
describe('skills management row without a measured catalog', () => {
  it('adds a zero-token Agent skills row before Metadata and keeps the totals', () => {
    const parsed: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 10, tokens: 3 },
        { label: 'Metadata [date/time, cwd]', chars: 5, tokens: 1 },
      ],
      totalChars: 15,
      totalTokens: 4,
      skills: [],
    };
    const result = ensureSkillsSectionForManagement(parsed, [
      skill({ name: 'pen-design', mode: DisableMode.MANUAL }),
    ]);
    expect(result.sections.map((section) => [section.label, section.tokens])).toStrictEqual([
      ['System prompt [SYSTEM.md]', 3],
      ['Agent skills [1 total, 0 model-visible]', 0],
      ['Metadata [date/time, cwd]', 1],
    ]);
    expect(result.totalTokens).toBe(4);
    expect(result.totalChars).toBe(15);
    expect(ensureSkillsSectionForManagement(parsed, [])).toBe(parsed);
  });

  // User decision: without read or bash Pi renders no catalog, so there is no skills row.
  it('adds no skills row when Pi renders no catalog for the selected tools', () => {
    const parsed: ParsedPrompt = {
      sections: [{ label: 'System prompt [built-in]', chars: 10, tokens: 3 }],
      totalChars: 10,
      totalTokens: 3,
      skills: [],
    };

    expect(
      ensureSkillsSectionForManagement(parsed, [skill({ name: 'tdd' })], {
        selectedTools: ['edit', 'write'],
      }),
    ).toBe(parsed);
  });
});
