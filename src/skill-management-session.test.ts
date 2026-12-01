import { DisableMode } from './enums.js';
import { estimateTokens } from './parser.js';
import {
  ensureSkillsSectionForManagement,
  applySkillManagementToParsed,
  buildSkillsBudgetSection,
  buildEstimatedSkillsBudgetSection,
  isSkillsBudgetSectionLabel,
  reconcileSkillsWithPrompt,
  SkillManagementSession,
} from './skill-management-session.js';
import { formatSkillsPromptSection } from './skills.js';
import type { ParsedPrompt, SkillInfo } from './types.js';

interface SessionSnapshot {
  pendingCount: number;
  mode: DisableMode;
  totalTokens: number;
}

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

function snapshot(
  session: SkillManagementSession,
  skillName: string,
  originalTotalTokens: number,
): SessionSnapshot {
  const mode = session.effectiveMode(skillName);
  if (mode === undefined) {
    throw new Error('Expected the session to contain the requested skill');
  }
  return {
    pendingCount: session.pendingCount,
    mode,
    totalTokens: session.adjustedTotalTokens(originalTotalTokens),
  };
}

describe('skill management session', () => {
  it('cycles a skill through visibility states while tracking pending token impact', () => {
    const tddSkill = skill({
      name: 'tdd',
      mode: DisableMode.ENABLED,
      tokens: 25,
    });
    const session = new SkillManagementSession([tddSkill]);
    const baseTokens = 100;
    const originalTotal = baseTokens + estimateTokens(formatSkillsPromptSection([tddSkill]));
    const states = [snapshot(session, 'tdd', originalTotal)];

    session.cycle('tdd');
    states.push(snapshot(session, 'tdd', originalTotal));

    session.cycle('tdd');
    states.push(snapshot(session, 'tdd', originalTotal));

    session.cycle('tdd');
    states.push(snapshot(session, 'tdd', originalTotal));

    expect(states).toStrictEqual([
      {
        pendingCount: 0,
        mode: DisableMode.ENABLED,
        totalTokens: originalTotal,
      },
      { pendingCount: 1, mode: DisableMode.MANUAL, totalTokens: baseTokens },
      { pendingCount: 1, mode: DisableMode.DISABLED, totalTokens: baseTokens },
      {
        pendingCount: 0,
        mode: DisableMode.ENABLED,
        totalTokens: originalTotal,
      },
    ]);
  });

  it('can discard pending edits or rebase them after save', () => {
    const browserSkill = skill({
      name: 'browser-use',
      mode: DisableMode.ENABLED,
      tokens: 40,
    });
    const session = new SkillManagementSession([browserSkill]);
    const baseTokens = 160;
    const originalTotal = baseTokens + estimateTokens(formatSkillsPromptSection([browserSkill]));
    const states: SessionSnapshot[] = [];

    session.cycle('browser-use');
    states.push(snapshot(session, 'browser-use', originalTotal));

    session.discardPending();
    states.push(snapshot(session, 'browser-use', originalTotal));

    session.cycle('browser-use');
    session.commitPending();
    states.push(snapshot(session, 'browser-use', baseTokens));

    session.cycle('browser-use');
    states.push(snapshot(session, 'browser-use', baseTokens));

    expect(states).toStrictEqual([
      { pendingCount: 1, mode: DisableMode.MANUAL, totalTokens: baseTokens },
      {
        pendingCount: 0,
        mode: DisableMode.ENABLED,
        totalTokens: originalTotal,
      },
      { pendingCount: 0, mode: DisableMode.MANUAL, totalTokens: baseTokens },
      { pendingCount: 1, mode: DisableMode.DISABLED, totalTokens: baseTokens },
    ]);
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

  it('counts the full skills section when toggles cross zero visible skills', () => {
    const onlySkill = skill({
      name: 'only-skill',
      description: 'Do the thing',
      filePath: '/skills/only-skill/SKILL.md',
      mode: DisableMode.ENABLED,
      tokens: 10,
    });
    const manualSkill = skill({
      name: 'manual-skill',
      description: 'Use manual skill',
      filePath: '/skills/manual-skill/SKILL.md',
      mode: DisableMode.MANUAL,
      tokens: 10,
    });
    const originalSectionTokens = estimateTokens(formatSkillsPromptSection([onlySkill]));
    const manualSectionTokens = estimateTokens(
      formatSkillsPromptSection([{ ...manualSkill, mode: DisableMode.ENABLED }]),
    );

    const removeLast = new SkillManagementSession([onlySkill]);
    removeLast.cycle('only-skill');

    const addFirst = new SkillManagementSession([manualSkill]);
    addFirst.cycle('manual-skill');
    addFirst.cycle('manual-skill');

    expect(removeLast.tokenDelta).toBe(-originalSectionTokens);
    expect(addFirst.tokenDelta).toBe(manualSectionTokens);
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
    const baseTokens = 200;
    const originalTotal = baseTokens + estimateTokens(formatSkillsPromptSection(reconciled));

    session.cycle('api-helper');

    expect(reconciled[0]).toMatchObject({
      description: 'Use A&B < C',
      filePath: '/skills/A&B/SKILL.md',
    });
    expect(session.adjustedTotalTokens(originalTotal)).toBe(baseTokens);
  });

  it('builds the Skills Budget Section from effective Skill Visibility State', () => {
    const enabledSkill = skill({
      name: 'tdd',
      description: 'Test first',
      filePath: '/skills/tdd/SKILL.md',
      mode: DisableMode.ENABLED,
    });
    const manualSkill = skill({
      name: 'manual-helper',
      description: 'Loaded on demand',
      filePath: '/skills/manual-helper/SKILL.md',
      mode: DisableMode.MANUAL,
    });

    const section = buildSkillsBudgetSection([enabledSkill, manualSkill]);
    const expectedContent = formatSkillsPromptSection([enabledSkill, manualSkill]);

    expect(section).toMatchObject({
      label: 'Agent skills [2 total, 1 model-visible]',
      chars: expectedContent.length,
      tokens: estimateTokens(expectedContent),
      content: expectedContent,
    });
    expect(section.children?.map((child) => child.label)).toStrictEqual(['tdd']);
  });

  it('estimates only skills eligible for model invocation', () => {
    const section = buildEstimatedSkillsBudgetSection([
      {
        name: 'visible',
        description: 'Visible skill',
        filePath: '/skills/visible/SKILL.md',
        disableModelInvocation: false,
      },
      {
        name: 'manual-only',
        description: 'Manual-only skill',
        filePath: '/skills/manual-only/SKILL.md',
        disableModelInvocation: true,
      },
    ]);

    expect(section?.label).toBe('Agent skills [2 total, 1 model-visible]');
    expect(section?.tokens).toBeGreaterThan(0);
    expect(section?.children?.map((child) => child.label)).toStrictEqual(['visible']);
    expect(section?.content).not.toContain('manual-only');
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

  it('applies pending Skill Management Session state to ParsedPrompt without overlay logic', () => {
    const tddSkill = skill({
      name: 'tdd',
      description: 'Test first',
      filePath: '/skills/tdd/SKILL.md',
      mode: DisableMode.ENABLED,
    });
    const manualSkill = skill({
      name: 'manual-helper',
      description: 'Loaded on demand',
      filePath: '/skills/manual-helper/SKILL.md',
      mode: DisableMode.MANUAL,
    });
    const originalSkillsSection = buildSkillsBudgetSection([tddSkill]);
    const original: ParsedPrompt = {
      sections: [
        { label: 'System prompt [SYSTEM.md]', chars: 20, tokens: 5 },
        originalSkillsSection,
      ],
      totalChars: 20 + originalSkillsSection.chars,
      totalTokens: 5 + originalSkillsSection.tokens,
      skills: [],
    };
    const session = new SkillManagementSession([tddSkill, manualSkill]);

    session.cycle('manual-helper');
    session.cycle('manual-helper');
    const adjusted = applySkillManagementToParsed(original, session);

    expect(adjusted.totalTokens).toBe(session.adjustedTotalTokens(original.totalTokens));
    expect(adjusted.totalChars).toBe(original.totalChars);
    expect(adjusted.sections.map((section) => section.label)).toStrictEqual([
      'System prompt [SYSTEM.md]',
      'Agent skills [2 total, 2 model-visible]',
    ]);
    expect(
      adjusted.sections
        .find((section) => isSkillsBudgetSectionLabel(section.label))
        ?.children?.map((child) => child.label),
    ).toStrictEqual(['tdd', 'manual-helper']);
  });

  it('projects pending edits against totals that include the skills section', () => {
    const tddSkill = skill({ name: 'tdd', mode: DisableMode.ENABLED });
    const estimatedSkills = buildEstimatedSkillsBudgetSection([
      {
        name: 'tdd',
        description: 'Test first',
        filePath: '/skills/tdd/SKILL.md',
        disableModelInvocation: false,
      },
    ]);
    if (!estimatedSkills) {
      throw new Error('expected an estimated skills section');
    }
    const estimated: ParsedPrompt = {
      sections: [{ label: 'System prompt [SYSTEM.md]', chars: 20, tokens: 5 }, estimatedSkills],
      totalChars: 20 + estimatedSkills.chars,
      totalTokens: 5 + estimatedSkills.tokens,
      skills: [],
    };
    const session = new SkillManagementSession([tddSkill]);

    session.cycle('tdd');
    const adjusted = applySkillManagementToParsed(estimated, session);

    const skillsSection = adjusted.sections.find((section) =>
      isSkillsBudgetSectionLabel(section.label),
    );
    expect(skillsSection).toBeDefined();
    // hiding the only model-visible skill removes its catalog cost from the
    // projected total (within a +/-1 BPE boundary artifact between the two
    // measurement passes)
    const projected = estimated.totalTokens - estimatedSkills.tokens;
    expect(adjusted.totalTokens).toBeGreaterThanOrEqual(projected - 1);
    expect(adjusted.totalTokens).toBeLessThanOrEqual(projected + 1);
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
});
