import * as path from 'node:path';

import { createSyntheticSourceInfo, formatSkillsForPrompt } from '@earendil-works/pi-coding-agent';
import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';
import fc from 'fast-check';

// Pi's own prompt renderer is the oracle for fresh measurements. It is not
// exported from the package root, so this imports Pi's internal dist path,
// as parser-tagged.test.ts does; a Pi bump that moves it fails loudly here.
import { buildSystemPrompt } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { DisableMode, SettingsScope } from './enums.js';
import { estimateTokens, parseSystemPrompt } from './parser.js';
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
    locations: overrides.locations ?? [
      {
        filePath: overrides.filePath ?? `/skills/${overrides.name}/SKILL.md`,
        enabled: true,
        enabledWithoutExclusions: true,
        exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: '/' },
      },
    ],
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
        sourceInfo: createSyntheticSourceInfo(entry.filePath, {
          source: 'test',
        }),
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
    const tddSkill = skill({
      name: 'tdd',
      mode: DisableMode.ENABLED,
      tokens: 25,
    });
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
    const browserSkill = skill({
      name: 'browser-use',
      mode: DisableMode.ENABLED,
      tokens: 40,
    });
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
    expect(discarded).toStrictEqual({
      ...original,
      sections: original.sections,
    });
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
        locations: ['/first/github/SKILL.md', '/second/github/SKILL.md'].map((filePath) => ({
          filePath,
          enabled: true,
          enabledWithoutExclusions: true,
          exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: '/' },
        })),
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
    const onlySkill = skill({
      name: 'only-skill',
      description: 'Do the thing',
    });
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
        afterReload: false,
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
        afterReload: false,
      },
      {
        skill: browserSkill,
        label: 'browser-use',
        mode: DisableMode.DISABLED,
        hasChanged: true,
        hasDuplicates: false,
        tokens: 30,
        afterReload: false,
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
      sections: [{ label: 'System prompt [built-in SYSTEM.md]', chars: 10, tokens: 3 }],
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

// Closure review of 4b265a3, findings F13 and F14. Inputs are Pi's own
// renderings; a fresh measurement is parseSystemPrompt on Pi's prompt for
// the new state, the same path the report takes when reopened.
describe('skill predictions against fresh measurements', () => {
  interface Fixture {
    name: string;
    description: string;
  }

  const options = (
    skills: SkillInfo[],
    selectedTools: string[],
    hiddenTools: string[] = [],
  ): BuildSystemPromptOptions & { cwd: string } => ({
    customPrompt: 'P',
    cwd: '/r',
    selectedTools,
    hiddenTools,
    contextFiles: [{ path: '/r/AGENTS.md', content: 'Rules.' }],
    // Pi loads Enabled and Manual skills; Disabled skills are not loaded.
    skills: skills
      .filter((entry) => entry.mode !== DisableMode.DISABLED)
      .map((entry) => ({
        name: entry.name,
        description: entry.description,
        filePath: entry.filePath,
        baseDir: path.dirname(entry.filePath),
        sourceInfo: createSyntheticSourceInfo(entry.filePath, {
          source: 'test',
        }),
        disableModelInvocation: entry.mode !== DisableMode.ENABLED,
      })),
  });

  /** What the report shows when opened on Pi's prompt for these skills and tools. */
  function freshReport(
    skills: SkillInfo[],
    selectedTools: string[],
    hiddenTools: string[] = [],
    appended = '',
  ): { parsed: ParsedPrompt; reconciled: SkillInfo[] } {
    const input = options(skills, selectedTools, hiddenTools);
    const parsed = parseSystemPrompt(buildSystemPrompt(input) + appended, input);
    const reconciled = reconcileSkillsWithPrompt(
      skills.map((entry) => ({ ...entry })),
      parsed.skills,
      parsed.skillsCatalogPresent ?? true,
    );
    return {
      parsed: ensureSkillsSectionForManagement(parsed, reconciled, {
        selectedTools,
        hiddenTools,
      }),
      reconciled,
    };
  }

  function rowKinds(parsed: ParsedPrompt): [string, number, number][] {
    return parsed.sections.map((section) => [
      section.label.replace(/ \[.*$/, ''),
      section.chars,
      section.tokens,
    ]);
  }

  function expectNoNegativeCounts(parsed: ParsedPrompt): void {
    expect(parsed.totalTokens).toBeGreaterThanOrEqual(0);
    expect(parsed.totalChars).toBeGreaterThanOrEqual(0);
    for (const section of parsed.sections) {
      expect(section.tokens, section.label).toBeGreaterThanOrEqual(0);
      expect(section.chars, section.label).toBeGreaterThanOrEqual(0);
    }
    expectRowsSumToTotal(parsed);
  }

  const fixtures: Fixture[] = [
    { name: 's0', description: 'Lorem ipsum '.repeat(100).trim() },
    { name: 's1', description: 'short' },
  ];
  const infos = (mode: DisableMode): SkillInfo[] =>
    fixtures.map((entry) => skill({ ...entry, filePath: `/s/${entry.name}/SKILL.md`, mode }));

  // F13: a catalog another extension injected is measured, not Pi's native
  // catalog; a native delta must not be subtracted from it.
  it('keeps an injected catalog as measured and says its change is not predicted', () => {
    const skills = infos(DisableMode.ENABLED);
    const input = { ...options(skills, ['read']), skills: [] };
    const injected = '\n\n<agent_skills>\n- /s/s0/SKILL.md\n- /s/s1/SKILL.md\n</agent_skills>';
    const parsed = parseSystemPrompt(
      buildSystemPrompt(input) + injected,
      options(skills, ['read']),
    );
    const reconciled = reconcileSkillsWithPrompt(
      skills,
      parsed.skills,
      parsed.skillsCatalogPresent,
    );
    const session = new SkillManagementSession(reconciled, {
      selectedTools: ['read'],
    });

    session.cycle('s0');
    const adjusted = applySkillManagementToParsed(parsed, session);

    expect(skillsRow(adjusted)).toMatchObject({
      chars: skillsRow(parsed)?.chars,
      tokens: skillsRow(parsed)?.tokens,
    });
    expect(skillsRow(adjusted)?.label).toContain('not predicted');
    expect(adjusted.totalTokens).toBe(parsed.totalTokens);
    expectNoNegativeCounts(adjusted);
  });

  // F13: with a native catalog and an injected one, only the native part moves.
  it('predicts the native catalog exactly and keeps the injected catalog', () => {
    const skills = infos(DisableMode.ENABLED);
    const injected = '\n\n<agent_skills>\n- s1: short (file: /s/s1/SKILL.md)\n</agent_skills>';
    const { parsed, reconciled } = freshReport(skills, ['read'], [], injected);
    const session = new SkillManagementSession(reconciled, {
      selectedTools: ['read'],
    });

    session.cycle('s0');
    const adjusted = applySkillManagementToParsed(parsed, session);
    const fresh = freshReport(
      skills.map((entry) => (entry.name === 's0' ? { ...entry, mode: DisableMode.MANUAL } : entry)),
      ['read'],
      [],
      injected,
    ).parsed;

    expect(adjusted.totalTokens).toBe(fresh.totalTokens);
    expect(adjusted.totalChars).toBe(fresh.totalChars);
    expect(skillsRow(adjusted)?.tokens).toBe(skillsRow(fresh)?.tokens);
    expect(skillsRow(adjusted)?.label).toContain('injected list not predicted');
    expectNoNegativeCounts(adjusted);
  });

  // Live check of this fix: Pi's catalog lists skills in its own order and
  // includes skills discovery here does not list (Pi's built-in pi-docs); the
  // prediction re-renders Pi's list, so it still equals a fresh measurement.
  it("predicts from Pi's own skill list when discovery order and contents differ", () => {
    const piDocs = skill({ name: 'pi-docs', filePath: '/pi/skills/pi-docs/SKILL.md' });
    const [s0, s1] = infos(DisableMode.ENABLED);
    if (!s0 || !s1) {
      throw new Error('fixtures missing');
    }
    const loaded = [s1, piDocs, s0];
    const input = options(loaded, ['read']);
    const parsed = parseSystemPrompt(buildSystemPrompt(input), input);
    const reconciled = reconcileSkillsWithPrompt([s0, s1], parsed.skills, true);
    const session = new SkillManagementSession(
      reconciled,
      { selectedTools: ['read'] },
      input.skills,
    );

    session.cycle('s1');
    const adjusted = applySkillManagementToParsed(parsed, session);
    const freshInput = options([{ ...s1, mode: DisableMode.MANUAL }, piDocs, s0], ['read']);
    const fresh = parseSystemPrompt(buildSystemPrompt(freshInput), freshInput);

    expect(skillsRow(adjusted)?.label).not.toContain('not predicted');
    expect(rowKinds(adjusted)).toStrictEqual(rowKinds(fresh));
    expect(adjusted.totalTokens).toBe(fresh.totalTokens);
  });

  // F14: whether the skills row shows follows the reader selection, also when
  // the catalog text stays empty (every skill Manual).
  it.each([
    ['the last reader goes', ['read'], ['edit'], false],
    ['a reader comes back', ['edit'], ['read'], true],
  ])(
    'shows the skills row by the reader selection when every skill is Manual and %s',
    (_kind, initialTools, nextTools, shown) => {
      const { parsed, reconciled } = freshReport(infos(DisableMode.MANUAL), initialTools);
      const session = new SkillManagementSession(reconciled, {
        selectedTools: initialTools,
      });

      session.setSelectedTools(nextTools);
      const adjusted = applySkillManagementToParsed(parsed, session);

      expect(skillsRow(adjusted) !== undefined).toBe(shown);
      expect(
        skillsRow(freshReport(infos(DisableMode.MANUAL), nextTools).parsed) !== undefined,
      ).toBe(shown);
      expectNoNegativeCounts(adjusted);
    },
  );

  // F14 and F13, as a state machine: after any sequence of skill cycles, tool
  // selections, saves and discards, the prediction equals a fresh measurement
  // of Pi's prompt for the effective state, row by row, and no count is
  // negative. The model tracks modes and tools itself; the session is the
  // system under test.
  describe('state machine', () => {
    interface Model {
      committed: Map<string, DisableMode>;
      pending: Map<string, DisableMode>;
      tools: string[];
      hidden: string[];
    }
    interface Real {
      session: SkillManagementSession;
      base: ParsedPrompt;
      catalogSkills: SkillInfo[];
      /** Names Pi loaded at the start; a skill Pi loads later is listed after them. */
      loaded: string[];
    }

    const next = (mode: DisableMode): DisableMode =>
      mode === DisableMode.ENABLED
        ? DisableMode.MANUAL
        : mode === DisableMode.MANUAL
          ? DisableMode.DISABLED
          : DisableMode.ENABLED;
    const modeOf = (model: Model, name: string): DisableMode =>
      model.pending.get(name) ?? model.committed.get(name) ?? DisableMode.ENABLED;

    function check(model: Model, real: Real): void {
      const predicted = applySkillManagementToParsed(real.base, real.session);
      const rank = (name: string): number =>
        real.loaded.includes(name) ? real.loaded.indexOf(name) : real.loaded.length;
      const effective = real.catalogSkills
        .map((entry) => ({ ...entry, mode: modeOf(model, entry.name) }))
        .toSorted((a, b) => rank(a.name) - rank(b.name));
      const fresh = freshReport(effective, model.tools, model.hidden).parsed;

      expect(rowKinds(predicted)).toStrictEqual(rowKinds(fresh));
      expect(predicted.totalTokens).toBe(fresh.totalTokens);
      expect(predicted.totalChars).toBe(fresh.totalChars);
      expectNoNegativeCounts(predicted);
    }

    class Cycle implements fc.Command<Model, Real> {
      constructor(readonly name: string) {}
      check(): boolean {
        return true;
      }
      run(model: Model, real: Real): void {
        const mode = next(modeOf(model, this.name));
        if (mode === model.committed.get(this.name)) {
          model.pending.delete(this.name);
        } else {
          model.pending.set(this.name, mode);
        }
        real.session.cycle(this.name);
        check(model, real);
      }
      toString(): string {
        return `cycle(${this.name})`;
      }
    }

    class SelectTools implements fc.Command<Model, Real> {
      constructor(readonly tools: string[]) {}
      check(): boolean {
        return true;
      }
      run(model: Model, real: Real): void {
        model.tools = this.tools;
        real.session.setSelectedTools(this.tools);
        check(model, real);
      }
      toString(): string {
        return `tools(${this.tools.join(',')})`;
      }
    }

    class Save implements fc.Command<Model, Real> {
      check(model: Readonly<Model>): boolean {
        return model.pending.size > 0;
      }
      run(model: Model, real: Real): void {
        // The overlay rebases on the prediction it showed when the save succeeds.
        real.base = applySkillManagementToParsed(real.base, real.session);
        real.session.commitPending();
        for (const [name, mode] of model.pending) {
          model.committed.set(name, mode);
        }
        model.pending.clear();
        check(model, real);
      }
      toString(): string {
        return 'save';
      }
    }

    class Discard implements fc.Command<Model, Real> {
      check(model: Readonly<Model>): boolean {
        return model.pending.size > 0;
      }
      run(model: Model, real: Real): void {
        real.session.discardPending();
        model.pending.clear();
        check(model, real);
      }
      toString(): string {
        return 'discard';
      }
    }

    const names = ['alpha', 'beta', 'gamma'];
    const toolsArb = fc.subarray(['read', 'bash', 'edit', 'write']);

    it('predicts what a fresh measurement shows after every step', () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              mode: fc.constantFrom(DisableMode.ENABLED, DisableMode.MANUAL, DisableMode.DISABLED),
              // Pi's skill loader hands over trimmed descriptions.
              description: fc.constantFrom(
                'Short.',
                'Use it for <tags> & more.',
                'Lorem ipsum '.repeat(20).trim(),
              ),
            }),
            { minLength: 1, maxLength: 3 },
          ),
          toolsArb,
          fc.subarray(['read', 'bash']),
          fc.commands(
            [
              fc.constantFrom(...names).map((name) => new Cycle(name)),
              toolsArb.map((tools) => new SelectTools(tools)),
              fc.constant(new Save()),
              fc.constant(new Discard()),
            ],
            { maxCommands: 12 },
          ),
          (initial, tools, hidden, commands) => {
            const catalogSkills = initial.map((entry, index) =>
              skill({
                name: names[index] ?? 'alpha',
                description: entry.description,
                filePath: `/skills/${names[index] ?? 'alpha'}/SKILL.md`,
                mode: entry.mode,
              }),
            );
            const { parsed, reconciled } = freshReport(catalogSkills, tools, hidden);
            const model: Model = {
              committed: new Map(reconciled.map((entry) => [entry.name, entry.mode])),
              pending: new Map(),
              tools,
              hidden,
            };
            const loaded = options(catalogSkills, tools, hidden).skills ?? [];
            const real: Real = {
              session: new SkillManagementSession(
                reconciled,
                { selectedTools: tools, hiddenTools: hidden },
                loaded,
              ),
              base: parsed,
              catalogSkills,
              loaded: loaded.map((entry) => entry.name),
            };
            const known = new Set(catalogSkills.map((entry) => entry.name));
            fc.modelRun(
              () => ({ model, real }),
              [...commands].filter(
                (command) => !(command instanceof Cycle) || known.has(command.name),
              ),
            );
          },
        ),
        { numRuns: 200 },
      );
    });
  });
});
