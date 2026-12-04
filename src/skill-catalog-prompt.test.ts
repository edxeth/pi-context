import { createSyntheticSourceInfo, formatSkillsForPrompt } from '@earendil-works/pi-coding-agent';

import { renderSkillsSection, skillFileReadTool } from './skill-catalog-prompt.js';

const skill = {
  name: 'tdd',
  description: 'Test first <always>',
  filePath: '/skills/tdd/SKILL.md',
  disableModelInvocation: false,
};

// Requirement: the rendered section is Pi's own text, so the parser and the
// toggle predictions match what Pi sends.
describe('renderSkillsSection()', () => {
  it("wraps Pi's catalog text for the tool Pi names in the hint", () => {
    const piCatalog = formatSkillsForPrompt(
      [
        {
          ...skill,
          baseDir: '/skills/tdd',
          sourceInfo: createSyntheticSourceInfo(skill.filePath, { source: 'test' }),
        },
      ],
      'bash',
    ).trim();

    expect(renderSkillsSection([skill], { selectedTools: ['bash', 'edit'] })).toBe(
      `<skills>\n${piCatalog}\n</skills>`,
    );
  });

  it('renders nothing when Pi renders no catalog', () => {
    expect(renderSkillsSection([skill], { selectedTools: ['edit', 'write'] })).toBe('');
    expect(renderSkillsSection([{ ...skill, disableModelInvocation: true }], {})).toBe('');
  });
});

describe('skillFileReadTool()', () => {
  it("follows Pi's choice of reader, including a hidden one", () => {
    expect(skillFileReadTool({})).toBe('read');
    expect(skillFileReadTool({ selectedTools: ['bash'] })).toBe('bash');
    expect(skillFileReadTool({ selectedTools: ['read'], hiddenTools: ['read'] })).toBe('indirect');
    expect(skillFileReadTool({ selectedTools: ['edit'] })).toBeUndefined();
  });
});
