/**
 * Pi's skill catalog as the model sees it: the `<skills>` section that Pi's
 * system prompt renders with `formatSkillsForPrompt`. One renderer for the
 * parser's expected sections, the Skill Invocation Override and the Skill
 * Management Session's predictions, so all three agree with Pi to the byte.
 */

import * as path from 'node:path';

import { createSyntheticSourceInfo, formatSkillsForPrompt } from '@earendil-works/pi-coding-agent';

import type { PromptSkill, PromptToolSelection } from './types.js';

/** Pi's choice of the tool named in the catalog hint; undefined when Pi renders no catalog. */
export function skillFileReadTool(
  tools: PromptToolSelection,
): 'read' | 'bash' | 'indirect' | undefined {
  const selected = tools.selectedTools ?? ['read', 'bash', 'edit', 'write'];
  const hidden = new Set(tools.hiddenTools ?? []);
  const declared = selected.filter((name) => !hidden.has(name));
  const readers = ['read', 'bash'] as const;
  return (
    readers.find((tool) => declared.includes(tool)) ??
    (readers.some((tool) => selected.includes(tool)) ? 'indirect' : undefined)
  );
}

/** Pi's catalog text for `skills` (Manual skills left out); empty when none is model-visible. */
export function renderSkillsCatalog(
  skills: readonly PromptSkill[],
  tool: 'read' | 'bash' | 'indirect',
): string {
  return formatSkillsForPrompt(
    skills.map((skill) => ({
      ...skill,
      baseDir: path.dirname(skill.filePath),
      sourceInfo: createSyntheticSourceInfo(skill.filePath, { source: 'pi-token-burden' }),
    })),
    tool,
  ).trim();
}

/** Wrap catalog text in Pi's `<skills>` section tags. */
export function wrapSkillsSection(catalog: string): string {
  return `<skills>\n${catalog}\n</skills>`;
}

/** The `<skills>` section Pi renders for these skills and tools; empty when Pi renders none. */
export function renderSkillsSection(
  skills: readonly PromptSkill[],
  tools: PromptToolSelection,
): string {
  const tool = skillFileReadTool(tools);
  const catalog = tool ? renderSkillsCatalog(skills, tool) : '';
  return catalog ? wrapSkillsSection(catalog) : '';
}
