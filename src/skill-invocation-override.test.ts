import {
  applySkillInvocation,
  applySkillInvocationToForcedPrompt,
  applySkillInvocationToPrompt,
  effectiveSkillInvocation,
  reportSkillInvocation,
  subagentSkillAnnotations,
  withSkillInvocation,
} from './skill-invocation-override.js';

// Catalog text as Pi 1.6 renders it (formatSkillsForPrompt inside a <skills> section).
const INTRO = [
  'The following skills provide specialized instructions for specific tasks.',
  "Use the read tool to load a skill's file when the task matches its description.",
  "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
  '',
  '<available_skills>',
].join('\n');

function entry(name: string): string {
  return [
    '  <skill>',
    `    <name>${name}</name>`,
    `    <description>${name} help</description>`,
    `    <location>/skills/${name}/SKILL.md</location>`,
    '  </skill>',
  ].join('\n');
}

function prompt(...visible: string[]): string {
  const parts = ['Preamble', '<project_context>\nctx\n</project_context>'];
  if (visible.length > 0) {
    parts.push(
      `<skills>\n${INTRO}\n${visible.map(entry).join('\n')}\n</available_skills>\n</skills>`,
    );
  }
  parts.push('<cwd>\n/repo\n</cwd>');
  return parts.join('\n\n');
}

function skill(name: string, disableModelInvocation = false) {
  return {
    name,
    description: `${name} help`,
    filePath: `/skills/${name}/SKILL.md`,
    disableModelInvocation,
  };
}

const TOOLS = { selectedTools: ['read', 'bash'], hiddenTools: [], cwd: '/repo' };

describe('pi-subagents annotations', () => {
  it('reads =manual as true and =auto as false; plain names carry no annotation', () => {
    expect(
      subagentSkillAnnotations(' context7=auto, torpathy = manual ,plain,odd=maybe,'),
    ).toStrictEqual(
      new Map([
        ['context7', false],
        ['torpathy', true],
      ]),
    );
    expect(subagentSkillAnnotations(undefined)).toStrictEqual(new Map());
    expect(subagentSkillAnnotations('')).toStrictEqual(new Map());
  });

  // F8: the report shows what the helper's run gets: its annotation wins, the map applies elsewhere.
  it('gives the report the helper annotation values over the settings map', () => {
    const settings = new Map([
      ['a', false],
      ['plain', true],
    ]);
    const env = { PI_SUBAGENT_SKILL_VISIBILITY: 'a=manual, b=auto, plain' };
    expect(reportSkillInvocation(settings, env)).toStrictEqual(
      new Map([
        ['plain', true],
        ['a', true],
        ['b', false],
      ]),
    );
  });

  // Requirement: a helper agent's annotation wins for the names it annotates only.
  it('drops annotated names from the settings map and keeps the rest', () => {
    const settings = new Map([
      ['pen-design', true],
      ['plain', true],
      ['other', false],
    ]);
    const env = { PI_SUBAGENT_SKILL_VISIBILITY: 'pen-design=auto,plain' };
    expect(effectiveSkillInvocation(settings, env)).toStrictEqual(
      new Map([
        ['plain', true],
        ['other', false],
      ]),
    );
    expect(effectiveSkillInvocation(settings, {})).toStrictEqual(settings);
  });
});

describe('skill invocation override', () => {
  it('sets the flag in place for named skills only', () => {
    const skills = [skill('a'), skill('b', true), skill('c', true)];
    applySkillInvocation(
      skills,
      new Map([
        ['a', true],
        ['b', false],
      ]),
    );
    expect(skills.map((s) => s.disableModelInvocation)).toStrictEqual([true, false, true]);
  });

  it('copies without changing the input', () => {
    const skills = [skill('a')];
    const copies = withSkillInvocation(skills, new Map([['a', true]]));
    expect(copies[0]?.disableModelInvocation).toBeTruthy();
    expect(skills[0]?.disableModelInvocation).toBeFalsy();
  });
});

describe('rendered prompt override', () => {
  it('removes a Manual skill from the catalog', () => {
    const result = applySkillInvocationToPrompt(
      prompt('a', 'b'),
      [skill('a'), skill('b')],
      new Map([['a', true]]),
      TOOLS,
    );
    expect(result).toStrictEqual({ kind: 'rewritten', prompt: prompt('b') });
  });

  it('removes the whole skills section when no skill stays visible', () => {
    const result = applySkillInvocationToPrompt(
      prompt('a'),
      [skill('a')],
      new Map([['a', true]]),
      TOOLS,
    );
    expect(result).toStrictEqual({ kind: 'rewritten', prompt: prompt() });
  });

  it('shows an author-Manual skill the map sets to false', () => {
    expect(
      applySkillInvocationToPrompt(
        prompt('b'),
        [skill('a', true), skill('b')],
        new Map([['a', false]]),
        TOOLS,
      ),
    ).toStrictEqual({ kind: 'rewritten', prompt: prompt('a', 'b') });
    // With no catalog before, Pi puts the section ahead of cwd.
    expect(
      applySkillInvocationToPrompt(prompt(), [skill('a', true)], new Map([['a', false]]), TOOLS),
    ).toStrictEqual({ kind: 'rewritten', prompt: prompt('a') });
  });

  it('leaves a prompt whose catalog it cannot find exactly', () => {
    const replaced = 'An extension replaced the whole prompt.';
    expect(
      applySkillInvocationToPrompt(replaced, [skill('a')], new Map([['a', true]]), TOOLS),
    ).toStrictEqual({ kind: 'catalog-not-found' });
    // F5: a catalog that differs from Pi's rendering only in wording is not guessed at.
    const reworded = prompt('a').replace('specialized instructions', 'special instructions');
    expect(
      applySkillInvocationToPrompt(reworded, [skill('a')], new Map([['a', true]]), TOOLS),
    ).toStrictEqual({ kind: 'catalog-not-found' });
  });

  it('leaves the prompt when Pi renders no catalog because no reader tool is selected', () => {
    const text = prompt('a');
    expect(
      applySkillInvocationToPrompt(text, [skill('a')], new Map([['a', true]]), {
        ...TOOLS,
        selectedTools: ['edit'],
      }),
    ).toStrictEqual({ kind: 'same' });
  });
});

describe('forced prompt override', () => {
  it("replaces the catalog when the forced prompt holds Pi's exact rendering", () => {
    expect(
      applySkillInvocationToForcedPrompt(
        prompt('a', 'b'),
        [skill('a'), skill('b')],
        new Map([['a', true]]),
        TOOLS,
      ),
    ).toStrictEqual({ kind: 'rewritten', prompt: prompt('b') });
  });

  // F5 (owner decision): a forced prompt never gets a catalog inserted; Pi rendered
  // none, so the custom catalog stays as it is.
  it('leaves a forced prompt with its own catalog when Pi rendered none', () => {
    const forced = 'Custom prompt\n\n<skills>custom catalog</skills>\n\n<cwd>\n/repo\n</cwd>';
    expect(
      applySkillInvocationToForcedPrompt(
        forced,
        [skill('a', true)],
        new Map([['a', false]]),
        TOOLS,
      ),
    ).toStrictEqual({ kind: 'unchanged', listedManual: [] });
  });

  // F5: the flags already match the map, yet the forced prompt lists a Manual skill.
  it('names Manual skills a forced prompt lists by name element or by file path', () => {
    const byName =
      'Custom\n<skills><available_skills><skill><name>a</name></skill></available_skills></skills>';
    expect(
      applySkillInvocationToForcedPrompt(byName, [skill('a', true)], new Map([['a', true]]), TOOLS),
    ).toStrictEqual({ kind: 'unchanged', listedManual: ['a'] });
    const byPath = 'Custom: read /skills/b/SKILL.md when asked about b.';
    expect(
      applySkillInvocationToForcedPrompt(
        byPath,
        [skill('a'), skill('b')],
        new Map([
          ['a', true],
          ['b', true],
        ]),
        TOOLS,
      ),
    ).toStrictEqual({ kind: 'unchanged', listedManual: ['b'] });
  });
});
