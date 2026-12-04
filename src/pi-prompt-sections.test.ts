// Pi's own prompt sections, rendered by pi-token-burden for the report's baseline.
// Oracle: Pi's real buildSystemPromptSections (Pi's internal dist path, as
// parser-tagged.test.ts imports it).
import type { Skill } from '@earendil-works/pi-coding-agent';
import fc from 'fast-check';

import { buildSystemPromptSections } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { renderPiSections } from './pi-prompt-sections.js';

function skill(name: string, disableModelInvocation: boolean): Skill {
  return {
    name,
    description: `Use ${name} for tasks.`,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: {
      path: `/skills/${name}/SKILL.md`,
      source: 'local',
      scope: 'user',
      origin: 'top-level',
    },
    disableModelInvocation,
  };
}

const text = fc
  .array(fc.constantFrom('a', 'Rule.', ' ', '\n', '- item', 'ünï', '<x>', ''), { maxLength: 5 })
  .map((pieces) => pieces.join(''));
const toolName = fc.constantFrom('read', 'bash', 'edit', 'grep', 'powershell', 'ls', 'codemode');

describe('renderPiSections', () => {
  // Requirement: the report's baseline is exactly what Pi renders for the same options.
  it("renders Pi's sections for any prompt options", () => {
    fc.assert(
      fc.property(
        fc.record(
          {
            customPrompt: text,
            appendSystemPrompt: text,
            selectedTools: fc.uniqueArray(toolName, { maxLength: 5 }),
            hiddenTools: fc.subarray(['read', 'bash', 'codemode']),
            toolSnippets: fc.dictionary(toolName, text, { maxKeys: 4 }),
            toolGuidelines: fc.dictionary(toolName, fc.array(text, { maxLength: 2 }), {
              maxKeys: 3,
            }),
            promptGuidelines: fc.array(text, { maxLength: 3 }),
            sections: fc.dictionary(
              fc.constantFrom('docs', 'rules', 'reply_style', 'cwd', 'agent_skills'),
              text,
              { maxKeys: 3 },
            ),
            cwd: fc.constantFrom('/repo', 'C:\\work\\repo', '/a b'),
            contextFiles: fc.array(
              fc.record({
                path: fc.constantFrom('/repo/AGENTS.md', '/x/CLAUDE.md'),
                content: text,
              }),
              { maxLength: 2 },
            ),
            skills: fc.subarray([
              skill('alpha', false),
              skill('beta', true),
              skill('gamma', false),
            ]),
          },
          { requiredKeys: ['cwd'] },
        ),
        (options) => {
          expect(renderPiSections(options)).toStrictEqual(buildSystemPromptSections(options));
        },
      ),
      { numRuns: 500 },
    );
  });
});
