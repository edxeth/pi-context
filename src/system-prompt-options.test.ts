import { isSystemPromptOptions } from './system-prompt-options.js';

describe('isSystemPromptOptions', () => {
  it('accepts the options Pi passes to extensions', () => {
    expect(
      isSystemPromptOptions({
        cwd: '/repo',
        selectedTools: ['read'],
        hiddenTools: [],
        contextFiles: [{ path: '/repo/AGENTS.md', content: 'x' }],
        skills: [
          { name: 'a', description: 'd', filePath: '/a/SKILL.md', disableModelInvocation: false },
        ],
      }),
    ).toBe(true);
  });

  it.each([
    ['no cwd', { selectedTools: [] }],
    ['a non-string tool name', { cwd: '/repo', selectedTools: [1] }],
    [
      'a skill without its flag',
      { cwd: '/repo', skills: [{ name: 'a', description: 'd', filePath: 'f' }] },
    ],
    ['a non-object', 'options'],
  ])('rejects options with %s', (_case, value) => {
    expect(isSystemPromptOptions(value)).toBe(false);
  });
});
