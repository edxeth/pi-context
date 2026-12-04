import { DisableMode } from './enums.js';
import { estimateTokens } from './parser.js';
import { renderSkillsSection, skillFileReadTool } from './skill-catalog-prompt.js';
import { formatSkillPromptEntry } from './skills.js';
import type {
  ParsedPrompt,
  PromptSection,
  PromptToolSelection,
  SkillEntry,
  SkillInfo,
  SkillManagementRow,
} from './types.js';
import { fuzzyFilter } from './utils.js';

function nextVisibilityState(mode: DisableMode): DisableMode {
  if (mode === DisableMode.ENABLED) {
    return DisableMode.MANUAL;
  }
  if (mode === DisableMode.MANUAL) {
    return DisableMode.DISABLED;
  }
  return DisableMode.ENABLED;
}

const SKILLS_BUDGET_SECTION_LABEL = 'Agent skills';

/** Return whether a Budget Section label identifies the skill catalog. */
export function isSkillsBudgetSectionLabel(label: string): boolean {
  return (
    label === SKILLS_BUDGET_SECTION_LABEL ||
    label.startsWith(`${SKILLS_BUDGET_SECTION_LABEL} [`) ||
    label === 'Skills' ||
    label.startsWith('Skills (')
  );
}

function decodeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/** Merge discovered skills with their current Combined System Prompt entries. */
export function reconcileSkillsWithPrompt(
  discoveredSkills: SkillInfo[],
  promptSkills: SkillEntry[],
  skillsCatalogPresent = true,
): SkillInfo[] {
  if (!skillsCatalogPresent) {
    return discoveredSkills.map((skill) => ({ ...skill }));
  }

  const promptByName = new Map(promptSkills.map((skill) => [skill.name, skill]));

  return discoveredSkills.map((skill) => {
    const promptSkill = promptByName.get(skill.name);
    if (!promptSkill) {
      return skill.mode === DisableMode.ENABLED
        ? { ...skill, mode: DisableMode.MANUAL }
        : { ...skill };
    }

    return {
      ...skill,
      description: decodeXml(promptSkill.description),
      filePath: decodeXml(promptSkill.location),
      mode: DisableMode.ENABLED,
      tokens: promptSkill.tokens,
    };
  });
}

/**
 * The skills Budget Section Pi would send for these skills: Pi's own
 * `<skills>` section text, with the "\n\n" separator the row owns. Empty
 * when Pi renders no catalog (no skill is model-visible, or neither `read`
 * nor `bash` is selected).
 */
function renderSkillsRowText(skills: readonly SkillInfo[], tools: PromptToolSelection): string {
  const section = renderSkillsSection(
    skills
      .filter((skill) => skill.mode === DisableMode.ENABLED)
      .map((skill) => ({ ...skill, disableModelInvocation: false })),
    tools,
  );
  return section ? `\n\n${section}` : '';
}

/**
 * Predict the skills Budget Section after pending changes. The measured row
 * moves by the difference between Pi's rendering before and after, so a
 * change undone returns the measured numbers exactly; a catalog Pi would
 * drop costs nothing.
 */
function predictSkillsSection(
  measured: PromptSection | undefined,
  before: string,
  after: string,
  skills: readonly SkillInfo[],
): PromptSection {
  const visibleSkills = skills.filter((skill) => skill.mode === DisableMode.ENABLED);
  const label = `${SKILLS_BUDGET_SECTION_LABEL} [${String(skills.length)} total, ${String(after ? visibleSkills.length : 0)} model-visible]`;
  if (!after) {
    return { label, chars: 0, tokens: 0, content: '', children: [] };
  }
  // Without a measured catalog (a zero-token management row) there is nothing to move.
  const base = measured && measured.tokens > 0 ? measured : { chars: 0, tokens: 0 };
  const baseText = base === measured ? before : '';
  return {
    label,
    chars: base.chars + after.length - baseText.length,
    tokens: base.tokens + estimateTokens(after) - estimateTokens(baseText),
    content: after,
    children: visibleSkills.map((skill) => {
      const childContent = formatSkillPromptEntry(skill);
      return {
        label: skill.name,
        chars: childContent.length,
        tokens: estimateTokens(childContent),
        content: childContent,
        editPath: skill.filePath,
      };
    }),
  };
}

/**
 * Add a zero-token skill Budget Section when skills exist and Pi renders a
 * catalog but the measured prompt lists none (for example every skill is
 * Manual), so they can still be switched back. Totals stay as measured. When
 * Pi renders no catalog (neither `read` nor `bash` is selected) there is no
 * skills row.
 */
export function ensureSkillsSectionForManagement(
  parsed: ParsedPrompt,
  discoveredSkills: SkillInfo[],
  tools: PromptToolSelection = {},
): ParsedPrompt {
  if (
    discoveredSkills.length === 0 ||
    !skillFileReadTool(tools) ||
    parsed.sections.some((section) => isSkillsBudgetSectionLabel(section.label))
  ) {
    return parsed;
  }

  const section: PromptSection = {
    label: `${SKILLS_BUDGET_SECTION_LABEL} [${String(discoveredSkills.length)} total, 0 model-visible]`,
    chars: 0,
    tokens: 0,
    children: [],
  };
  return { ...parsed, sections: insertBeforeMetadata(parsed.sections, section) };
}

function insertBeforeMetadata(sections: PromptSection[], section: PromptSection): PromptSection[] {
  const metadataIndex = sections.findIndex((entry) => entry.label.startsWith('Metadata'));
  return sections.toSpliced(metadataIndex === -1 ? sections.length : metadataIndex, 0, section);
}

/**
 * Project pending Skill Management Session changes into parsed budget data:
 * skill visibility edits and tool selections that change Pi's catalog. The
 * total moves with the skills row, so rows keep summing to it.
 */
export function applySkillManagementToParsed(
  originalParsed: ParsedPrompt,
  session: SkillManagementSession,
): ParsedPrompt {
  const sections = originalParsed.sections.map((section) => ({ ...section }));
  const before = session.committedCatalog();
  const after = session.pendingCatalog();
  if (before === after) {
    return { ...originalParsed, sections };
  }

  const skillsIndex = sections.findIndex((section) => isSkillsBudgetSectionLabel(section.label));
  const measured = skillsIndex === -1 ? undefined : sections[skillsIndex];
  const predicted = predictSkillsSection(measured, before, after, session.effectiveSkills());
  const rendered = session.rendersCatalog();
  let nextSections: PromptSection[];
  if (skillsIndex === -1) {
    nextSections = rendered ? insertBeforeMetadata(sections, predicted) : sections;
  } else {
    nextSections = rendered
      ? sections.toSpliced(skillsIndex, 1, predicted)
      : sections.toSpliced(skillsIndex, 1);
  }
  const shown = rendered ? predicted : undefined;

  return {
    sections: nextSections,
    totalChars: originalParsed.totalChars - (measured?.chars ?? 0) + (shown?.chars ?? 0),
    totalTokens: originalParsed.totalTokens - (measured?.tokens ?? 0) + (shown?.tokens ?? 0),
    skills: originalParsed.skills,
  };
}

/** Own pending skill-visibility edits until the user saves or discards them. */
export class SkillManagementSession {
  private readonly skillsList: SkillInfo[];
  private readonly skillsByName: Map<string, SkillInfo>;
  private readonly pendingChanges = new Map<string, DisableMode>();
  /** Pi's tool selection; undefined when the host did not report it (Pi's defaults apply). */
  private readonly promptTools?: PromptToolSelection;
  /** Tools the measured or last saved catalog was rendered for. */
  private committedTools: PromptToolSelection;
  private currentTools: PromptToolSelection;

  constructor(skills: SkillInfo[], promptTools?: PromptToolSelection) {
    this.skillsList = skills;
    this.skillsByName = new Map(skills.map((skill) => [skill.name, skill]));
    this.promptTools = promptTools;
    this.committedTools = promptTools ?? {};
    this.currentTools = this.committedTools;
  }

  /** Follow a tool toggle: Pi re-renders the catalog for the new selection. */
  setSelectedTools(selectedTools: readonly string[]): void {
    if (this.promptTools) {
      this.currentTools = { ...this.currentTools, selectedTools };
    }
  }

  /** Whether Pi renders a skill catalog for the current tool selection. */
  rendersCatalog(): boolean {
    return skillFileReadTool(this.currentTools) !== undefined;
  }

  /** Pi's skills row text for the saved visibility states. */
  committedCatalog(): string {
    return renderSkillsRowText(this.skillsList, this.committedTools);
  }

  /** Pi's skills row text with pending changes and the current tool selection. */
  pendingCatalog(): string {
    return renderSkillsRowText(this.effectiveSkills(), this.currentTools);
  }

  get skills(): SkillInfo[] {
    return this.skillsList;
  }

  get pendingCount(): number {
    return this.pendingChanges.size;
  }

  changes(): Map<string, DisableMode> {
    return new Map(this.pendingChanges);
  }

  effectiveMode(skillName: string): DisableMode | undefined {
    return this.pendingChanges.get(skillName) ?? this.skillsByName.get(skillName)?.mode;
  }

  cycle(skillName: string): void {
    const skill = this.skillsByName.get(skillName);
    if (!skill) {
      return;
    }

    const nextMode = nextVisibilityState(this.effectiveMode(skillName) ?? skill.mode);
    if (nextMode === skill.mode) {
      this.pendingChanges.delete(skillName);
      return;
    }

    this.pendingChanges.set(skillName, nextMode);
  }

  discardPending(): void {
    this.pendingChanges.clear();
  }

  commitPending(): void {
    for (const [name, mode] of this.pendingChanges) {
      const skill = this.skillsByName.get(name);
      if (skill) {
        skill.mode = mode;
      }
    }
    this.pendingChanges.clear();
    this.committedTools = this.currentTools;
  }

  effectiveSkills(): SkillInfo[] {
    return this.skillsList.map((skill) => ({
      ...skill,
      mode: this.effectiveMode(skill.name) ?? skill.mode,
    }));
  }

  canManageSection(label: string): boolean {
    return isSkillsBudgetSectionLabel(label) && this.skillsList.length > 0;
  }

  skillRows(query = ''): SkillManagementRow[] {
    const rows = this.skillsList.map((skill) => ({
      skill,
      label: skill.name,
      mode: this.effectiveMode(skill.name) ?? skill.mode,
      hasChanged: this.pendingChanges.has(skill.name),
      hasDuplicates: skill.hasDuplicates,
      tokens: skill.tokens,
    }));

    return fuzzyFilter(rows, query);
  }

  /** Token change of Pi's skills row from the saved state to the pending one. */
  get tokenDelta(): number {
    return estimateTokens(this.pendingCatalog()) - estimateTokens(this.committedCatalog());
  }
}
