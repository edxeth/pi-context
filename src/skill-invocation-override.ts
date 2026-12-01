/**
 * Skill Invocation Override.
 *
 * Applies the `skills["disable-model-invocation"]` map of the settings file to
 * the skills Pi renders for the model, at runtime and without touching any
 * SKILL.md. The `before_agent_start` hook mutates the run's skill list; the
 * /token-burden report applies the same override to copies and to the idle
 * prompt text so its numbers match what the next run sends.
 *
 * pi-subagents passes a helper agent's own skill annotations in
 * `PI_SUBAGENT_SKILL_VISIBILITY` (`context7=auto, torpathy=manual`). Those
 * annotations win for the names they annotate, so the override skips them.
 */

import * as path from 'node:path';

import { createSyntheticSourceInfo, formatSkillsForPrompt } from '@earendil-works/pi-coding-agent';
import type { Skill } from '@earendil-works/pi-coding-agent';

/** Environment variable through which pi-subagents passes skill annotations. */
const SUBAGENT_SKILL_VISIBILITY_ENV = 'PI_SUBAGENT_SKILL_VISIBILITY';

/** The skill fields the override reads and Pi's catalog renders. */
type PromptSkill = Pick<Skill, 'name' | 'description' | 'filePath' | 'disableModelInvocation'>;

/** Tool selection that decides whether and how Pi renders the skill catalog. */
interface PromptToolSelection {
  readonly selectedTools?: readonly string[];
  readonly hiddenTools?: readonly string[];
}

/**
 * A pi-subagents helper's annotations as `disable-model-invocation` values:
 * `=manual` is true, `=auto` is false. Plain names carry no annotation.
 */
export function subagentSkillAnnotations(raw: string | undefined): Map<string, boolean> {
  const annotations = new Map<string, boolean>();
  for (const token of (raw ?? '').split(',')) {
    const separator = token.indexOf('=');
    if (separator === -1) {
      continue;
    }
    const name = token.slice(0, separator).trim();
    const annotation = token.slice(separator + 1).trim();
    if (name && (annotation === 'auto' || annotation === 'manual')) {
      annotations.set(name, annotation === 'manual');
    }
  }
  return annotations;
}

/**
 * The settings map the run hook applies: without the names a pi-subagents
 * helper annotates, because the helper's own hook applies those.
 */
export function effectiveSkillInvocation(
  settingsMap: ReadonlyMap<string, boolean>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Map<string, boolean> {
  const annotated = subagentSkillAnnotations(env[SUBAGENT_SKILL_VISIBILITY_ENV]);
  return new Map([...settingsMap].filter(([name]) => !annotated.has(name)));
}

/**
 * What a run ends up with, for the report: the settings map, with a
 * pi-subagents helper's annotation winning for the names it annotates.
 */
export function reportSkillInvocation(
  settingsMap: ReadonlyMap<string, boolean>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Map<string, boolean> {
  return new Map([
    ...effectiveSkillInvocation(settingsMap, env),
    ...subagentSkillAnnotations(env[SUBAGENT_SKILL_VISIBILITY_ENV]),
  ]);
}

/** Set `disableModelInvocation` in place on every skill the override names. */
export function applySkillInvocation(
  skills: readonly { name: string; disableModelInvocation: boolean }[],
  overrides: ReadonlyMap<string, boolean>,
): void {
  for (const skill of skills) {
    const value = overrides.get(skill.name);
    if (value !== undefined) {
      skill.disableModelInvocation = value;
    }
  }
}

/** Copies of `skills` with the override applied; the input stays unchanged. */
export function withSkillInvocation<T extends { name: string; disableModelInvocation: boolean }>(
  skills: readonly T[],
  overrides: ReadonlyMap<string, boolean>,
): T[] {
  const copies = skills.map((skill) => ({ ...skill }));
  applySkillInvocation(copies, overrides);
  return copies;
}

/** Pi's choice of the tool named in the catalog hint; undefined when Pi renders no catalog. */
function skillFileReadTool(tools: PromptToolSelection): 'read' | 'bash' | 'indirect' | undefined {
  const selected = tools.selectedTools ?? ['read', 'bash', 'edit', 'write'];
  const hidden = new Set(tools.hiddenTools ?? []);
  const declared = selected.filter((name) => !hidden.has(name));
  const readers = ['read', 'bash'] as const;
  return (
    readers.find((tool) => declared.includes(tool)) ??
    (readers.some((tool) => selected.includes(tool)) ? 'indirect' : undefined)
  );
}

function renderCatalog(skills: readonly PromptSkill[], tool: 'read' | 'bash' | 'indirect'): string {
  return formatSkillsForPrompt(
    skills.map((skill) => ({
      ...skill,
      baseDir: path.dirname(skill.filePath),
      sourceInfo: createSyntheticSourceInfo(skill.filePath, { source: 'pi-token-burden' }),
    })),
    tool,
  ).trim();
}

function skillsSection(catalog: string): string {
  return `<skills>\n${catalog}\n</skills>`;
}

/** `prompt` with Pi's exact `current` catalog section replaced by `next`; undefined when absent. */
function replaceCatalog(prompt: string, current: string, next: string): string | undefined {
  const currentSection = skillsSection(current);
  if (!prompt.includes(currentSection)) {
    return undefined;
  }
  if (next) {
    return prompt.replace(currentSection, () => skillsSection(next));
  }
  const separated = `\n\n${currentSection}`;
  return prompt.replace(prompt.includes(separated) ? separated : currentSection, '');
}

/** Outcome of rewriting a rendered prompt's skill catalog. */
type PromptRewrite =
  | { readonly kind: 'same' }
  | { readonly kind: 'rewritten'; readonly prompt: string }
  | { readonly kind: 'catalog-not-found' };

/**
 * Rewrite the skill catalog in an already rendered prompt so that it lists the
 * skills as the override leaves them. `skills` are the flags the prompt was
 * rendered from. "same" when the override changes nothing; "catalog-not-found"
 * when the prompt does not hold Pi's exact rendering (for example a prompt an
 * extension replaced): the prompt is then not guessed at.
 */
export function applySkillInvocationToPrompt(
  prompt: string,
  skills: readonly PromptSkill[],
  overrides: ReadonlyMap<string, boolean>,
  tools: PromptToolSelection & { readonly cwd: string },
): PromptRewrite {
  const tool = skillFileReadTool(tools);
  if (!tool || overrides.size === 0) {
    return { kind: 'same' };
  }
  const current = renderCatalog(skills, tool);
  const next = renderCatalog(withSkillInvocation(skills, overrides), tool);
  if (current === next) {
    return { kind: 'same' };
  }
  const rewritten = (text: string): PromptRewrite => ({ kind: 'rewritten', prompt: text });

  if (!current) {
    // Pi renders the skills section between project context and cwd.
    const cwdSection = `\n\n<cwd>\n${tools.cwd.replaceAll('\\', '/')}\n</cwd>`;
    const index = prompt.indexOf(cwdSection);
    if (index === -1) {
      return { kind: 'catalog-not-found' };
    }
    return rewritten(`${prompt.slice(0, index)}\n\n${skillsSection(next)}${prompt.slice(index)}`);
  }

  const replaced = replaceCatalog(prompt, current, next);
  return replaced === undefined ? { kind: 'catalog-not-found' } : rewritten(replaced);
}

/** Outcome of applying the map to a prompt an earlier handler forced. */
type ForcedPromptRewrite =
  | { readonly kind: 'rewritten'; readonly prompt: string }
  | {
      readonly kind: 'unchanged';
      /** Skills the map sets to Manual that the prompt still lists. */
      readonly listedManual: readonly string[];
    };

/**
 * Apply the map to a prompt another handler forced (`forceSystemPrompt`). The
 * catalog is replaced only where the prompt holds Pi's exact rendering of the
 * run's skills and the map changes it; a catalog is never inserted. Otherwise
 * the prompt stays as it is, and the result names every skill the map sets to
 * Manual that the prompt lists by its `<name>` element or its file path.
 */
export function applySkillInvocationToForcedPrompt(
  prompt: string,
  skills: readonly PromptSkill[],
  overrides: ReadonlyMap<string, boolean>,
  tools: PromptToolSelection,
): ForcedPromptRewrite {
  const tool = skillFileReadTool(tools);
  if (tool) {
    const current = renderCatalog(skills, tool);
    const next = renderCatalog(withSkillInvocation(skills, overrides), tool);
    const replaced =
      current && current !== next ? replaceCatalog(prompt, current, next) : undefined;
    if (replaced !== undefined) {
      return { kind: 'rewritten', prompt: replaced };
    }
  }
  const listedManual = skills
    .filter(
      (skill) =>
        overrides.get(skill.name) === true &&
        (prompt.includes(`<name>${skill.name}</name>`) || prompt.includes(skill.filePath)),
    )
    .map((skill) => skill.name);
  return { kind: 'unchanged', listedManual };
}
