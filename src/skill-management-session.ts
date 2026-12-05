import { DisableMode } from './enums.js';
import { estimateTokens } from './parser.js';
import { renderSkillsSection, skillFileReadTool } from './skill-catalog-prompt.js';
import { formatSkillPromptEntry } from './skills.js';
import type {
  ParsedPrompt,
  PromptSection,
  PromptSkill,
  PromptToolSelection,
  SkillEntry,
  SkillInfo,
  SkillManagementRow,
  SkillsSlot,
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
    // A skill saved as Disabled stays in Pi's catalog until /reload: its mode is the saved one.
    if (skill.mode === DisableMode.DISABLED) {
      return { ...skill };
    }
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
function renderSkillsRowText(
  skills: readonly SkillInfo[],
  tools: PromptToolSelection,
  catalogSkills: readonly PromptSkill[] | undefined,
): string {
  const section = renderSkillsSection(promptSkillsFor(skills, catalogSkills), tools);
  return section ? `\n\n${section}` : '';
}

/** The skill list Pi renders its catalog from, with the visibility states `skills` give. */
function promptSkillsFor(
  skills: readonly SkillInfo[],
  catalogSkills: readonly PromptSkill[] | undefined,
): PromptSkill[] {
  const enabled = skills
    .filter((skill) => skill.mode === DisableMode.ENABLED)
    .map((skill) => ({ ...skill, disableModelInvocation: false }));
  // Pi renders its own skill list, in its order and with skills discovery here
  // may not list (such as Pi's built-in ones); the session's modes apply by name.
  // A skill Pi has not loaded (Disabled until /reload) is assumed to come last.
  return catalogSkills
    ? [
        ...catalogSkills.map((skill) => {
          const mode = skills.find((entry) => entry.name === skill.name)?.mode;
          return mode === undefined
            ? skill
            : { ...skill, disableModelInvocation: mode !== DisableMode.ENABLED };
        }),
        ...enabled.filter((skill) => !catalogSkills.some((entry) => entry.name === skill.name)),
      ]
    : enabled;
}

function skillsRowLabel(total: number, visible: number, note = ''): string {
  return `${SKILLS_BUDGET_SECTION_LABEL} [${String(total)} total, ${String(visible)} model-visible${note}]`;
}

/** Label note when injected catalog text stays as measured while Pi's own catalog changes. */
const INJECTED_NOT_PREDICTED = ', injected list not predicted';
/** Label note when the measured catalog is not Pi's rendering, so no change can be predicted. */
const CHANGE_NOT_PREDICTED = ', change not predicted';

/** The catalog change applied to the measured skills row and the totals. */
interface CatalogPrediction {
  /** Characters and tokens of Pi's native catalog after the change. */
  nativeChars: number;
  nativeTokens: number;
  /** Change of the prompt's token total. */
  totalTokenDelta: number;
  /** Tokens the row after the native catalog gains or loses at the BPE boundary. */
  nextRowTokenDelta: number;
  /** The native catalog's place in the predicted prompt. */
  slot?: SkillsSlot;
}

/**
 * Predict Pi's native catalog after a change from `before` to `after`, only
 * when the measured prompt verifiably holds `before` as that catalog:
 *   - with the parser's slot, the predicted prompt is the measured one with
 *     the slot re-rendered, tokenized whole, so the prediction equals a fresh
 *     measurement; the BPE boundary difference goes to the row that follows
 *     the slot (Metadata), as a fresh measurement puts it there;
 *   - without a slot, a skills row whose text is exactly `before` (or no row
 *     and no catalog) moves by the difference of the two renderings.
 * Undefined when the measured catalog is not Pi's rendering of `before`.
 */
function predictNativeCatalog(
  parsed: ParsedPrompt,
  measured: PromptSection | undefined,
  before: string,
  after: string,
): CatalogPrediction | undefined {
  const slot = parsed.skillsSlot;
  if (slot) {
    if (slot.prompt.slice(slot.start, slot.end) !== before) {
      return undefined;
    }
    const predictedPrompt = slot.prompt.slice(0, slot.start) + after + slot.prompt.slice(slot.end);
    const prefixTokens = estimateTokens(slot.prompt.slice(0, slot.start));
    const nativeTokens = after
      ? estimateTokens(predictedPrompt.slice(0, slot.start + after.length)) - prefixTokens
      : 0;
    const totalTokenDelta = estimateTokens(predictedPrompt) - estimateTokens(slot.prompt);
    return {
      nativeChars: after.length,
      nativeTokens,
      totalTokenDelta,
      nextRowTokenDelta: totalTokenDelta - (nativeTokens - slot.tokens),
      slot: {
        prompt: predictedPrompt,
        start: slot.start,
        end: slot.start + after.length,
        tokens: nativeTokens,
      },
    };
  }
  const measuredText = measured?.content ?? '';
  if (measuredText !== before || (measured && measured.chars !== before.length)) {
    return undefined;
  }
  const measuredTokens = measured?.tokens ?? 0;
  const nativeTokens = after ? measuredTokens + estimateTokens(after) - estimateTokens(before) : 0;
  return {
    nativeChars: after.length,
    nativeTokens,
    totalTokenDelta: nativeTokens - measuredTokens,
    nextRowTokenDelta: 0,
  };
}

/** Model-visible skills in Pi's rendered catalog text. */
function countCatalogEntries(catalog: string): number {
  return catalog.match(/^\s*<skill>$/gm)?.length ?? 0;
}

function predictedChildren(skills: readonly SkillInfo[]): NonNullable<PromptSection['children']> {
  return skills.map((skill) => {
    const childContent = formatSkillPromptEntry(skill);
    return {
      label: skill.name,
      chars: childContent.length,
      tokens: estimateTokens(childContent),
      content: childContent,
      editPath: skill.filePath,
    };
  });
}

/**
 * Add a zero-token skill Budget Section when skills exist and Pi renders a
 * catalog but the measured prompt lists none (for example every skill is
 * Manual), so they can still be switched back. Totals stay as measured. When
 * Pi renders no catalog (neither `read` nor `bash` is in the effective tool
 * selection) there is no skills row.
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
    label: skillsRowLabel(discoveredSkills.length, 0),
    chars: 0,
    tokens: 0,
    children: [],
  };
  return {
    ...parsed,
    sections: insertBeforeMetadata(parsed.sections, section),
  };
}

function insertBeforeMetadata(sections: PromptSection[], section: PromptSection): PromptSection[] {
  const metadataIndex = sections.findIndex((entry) => entry.label.startsWith('Metadata'));
  return sections.toSpliced(metadataIndex === -1 ? sections.length : metadataIndex, 0, section);
}

/**
 * Show or drop the skills row by the effective reader selection: a row with
 * measured text always shows; an empty row (the management row) shows exactly
 * when skills exist and Pi would render a catalog for the selected tools.
 */
function placeSkillsRow(
  sections: PromptSection[],
  skillsIndex: number,
  row: PromptSection,
  eligible: boolean,
): PromptSection[] {
  const shown = row.chars > 0 || row.tokens !== 0 || eligible;
  if (skillsIndex === -1) {
    return shown ? insertBeforeMetadata(sections, row) : sections;
  }
  return shown ? sections.toSpliced(skillsIndex, 1, row) : sections.toSpliced(skillsIndex, 1);
}

/**
 * Project pending Skill Management Session changes into parsed budget data:
 * skill visibility edits and tool selections that change Pi's catalog, and
 * whether the skills row shows for the selected tools. Only Pi's own native
 * catalog is predicted, and only when the measured prompt verifiably holds
 * it; catalog text another extension injected stays as measured, and the
 * label says that its change is not predicted. Rows keep summing to the total.
 */
export function applySkillManagementToParsed(
  originalParsed: ParsedPrompt,
  session: SkillManagementSession,
): ParsedPrompt {
  const sections = originalParsed.sections.map((section) => ({ ...section }));
  const skillsIndex = sections.findIndex((section) => isSkillsBudgetSectionLabel(section.label));
  const measured = skillsIndex === -1 ? undefined : sections[skillsIndex];
  const eligible = session.showsSkillsRow();
  const before = session.committedCatalog();
  const after = session.pendingCatalog();
  // The measured label counts Pi's loaded skills, which may include skills
  // discovery here does not list; keep that count when there is one.
  const measuredTotal = /\[(\d+) total/.exec(measured?.label ?? '')?.[1];
  const total = measuredTotal === undefined ? session.skills.length : Number(measuredTotal);

  if (before === after) {
    const row = measured ?? {
      label: skillsRowLabel(total, 0),
      chars: 0,
      tokens: 0,
      children: [],
    };
    return {
      ...originalParsed,
      sections: placeSkillsRow(sections, skillsIndex, row, eligible),
    };
  }

  const prediction = predictNativeCatalog(originalParsed, measured, before, after);
  if (!prediction) {
    // The measured catalog is not Pi's rendering: keep it as measured and say so.
    const kept = measured ?? {
      label: skillsRowLabel(total, 0),
      chars: 0,
      tokens: 0,
      children: [],
    };
    const label = kept.label.endsWith(`${CHANGE_NOT_PREDICTED}]`)
      ? kept.label
      : kept.label.replace(/\]$/, `${CHANGE_NOT_PREDICTED}]`);
    return {
      ...originalParsed,
      sections: placeSkillsRow(sections, skillsIndex, { ...kept, label }, eligible),
    };
  }

  const nativeBefore = originalParsed.skillsSlot ?? {
    tokens: measured?.tokens ?? 0,
    end: before.length,
    start: 0,
  };
  const injectedChars = (measured?.chars ?? 0) - (nativeBefore.end - nativeBefore.start);
  const injectedTokens = (measured?.tokens ?? 0) - nativeBefore.tokens;
  const hasInjected = injectedChars > 0;
  const visible = session.effectiveSkills().filter((skill) => skill.mode === DisableMode.ENABLED);
  const measuredContent = measured?.content ?? '';
  const row: PromptSection = {
    label: skillsRowLabel(
      total,
      countCatalogEntries(after),
      hasInjected ? INJECTED_NOT_PREDICTED : '',
    ),
    chars: prediction.nativeChars + injectedChars,
    tokens: prediction.nativeTokens + injectedTokens,
    content:
      hasInjected && measuredContent.startsWith(before)
        ? after + measuredContent.slice(before.length)
        : after,
    children: hasInjected ? measured?.children : predictedChildren(after ? visible : []),
  };

  let nextSections = placeSkillsRow(sections, skillsIndex, row, eligible);
  if (prediction.nextRowTokenDelta !== 0) {
    const metadataIndex = nextSections.findIndex((section) => section.label.startsWith('Metadata'));
    const metadata = nextSections[metadataIndex];
    if (!metadata) {
      throw new Error(
        `Cannot place a skill-catalog boundary change of ${String(prediction.nextRowTokenDelta)} tokens: the parsed prompt has no Metadata row after the catalog`,
      );
    }
    nextSections = nextSections.toSpliced(metadataIndex, 1, {
      ...metadata,
      tokens: metadata.tokens + prediction.nextRowTokenDelta,
    });
  }

  return {
    sections: nextSections,
    totalChars:
      originalParsed.totalChars + prediction.nativeChars - (nativeBefore.end - nativeBefore.start),
    totalTokens: originalParsed.totalTokens + prediction.totalTokenDelta,
    skills: originalParsed.skills,
    ...(prediction.slot ? { skillsSlot: prediction.slot } : {}),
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

  /** Pi's own skill list for the measured prompt, in Pi's order; undefined when not reported. */
  private readonly catalogSkills?: readonly PromptSkill[];
  /** Pi's loaded skills as their SKILL.md files say, before pi-token-burden's map. */
  private readonly piSkills?: readonly PromptSkill[];
  /** Each skill's mode when the session started: a skill moved out of Disabled is not loaded yet. */
  private readonly openedModes: ReadonlyMap<string, DisableMode>;

  constructor(
    skills: SkillInfo[],
    promptTools?: PromptToolSelection,
    catalogSkills?: readonly PromptSkill[],
    piSkills?: readonly PromptSkill[],
  ) {
    this.catalogSkills = catalogSkills;
    this.piSkills = piSkills;
    this.openedModes = new Map(skills.map((skill) => [skill.name, skill.mode]));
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

  /**
   * Whether the skills row shows when it measures nothing: skills exist and
   * the current tool selection has a reader (`read` or `bash`), whatever the
   * catalog text is (empty when every skill is Manual).
   */
  showsSkillsRow(): boolean {
    return this.skillsList.length > 0 && this.rendersCatalog();
  }

  /** Pi's skills row text for the saved visibility states. */
  committedCatalog(): string {
    return renderSkillsRowText(this.skillsList, this.committedTools, this.catalogSkills);
  }

  /** Pi's skills row text with pending changes and the current tool selection. */
  pendingCatalog(): string {
    return renderSkillsRowText(this.effectiveSkills(), this.currentTools, this.catalogSkills);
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
    const rows = this.skillsList.map((skill) => {
      const mode = this.effectiveMode(skill.name) ?? skill.mode;
      return {
        skill,
        label: skill.name,
        mode,
        hasChanged: this.pendingChanges.has(skill.name),
        hasDuplicates: skill.hasDuplicates,
        tokens: skill.tokens,
        afterReload: this.waitsForReload(skill.name, mode),
      };
    });

    return fuzzyFilter(rows, query);
  }

  /**
   * Whether a skill's mode waits for /reload: Disabled while Pi still has the skill loaded,
   * or moved out of Disabled while Pi has not loaded it.
   */
  private waitsForReload(name: string, mode: DisableMode): boolean {
    if (!this.catalogSkills) {
      return false;
    }
    const loaded = this.catalogSkills.some((skill) => skill.name === name);
    return mode === DisableMode.DISABLED
      ? loaded
      : !loaded && this.openedModes.get(name) === DisableMode.DISABLED;
  }

  /** Whether a pending change moves a skill into or out of Disabled, which applies at /reload. */
  changesDisabled(): boolean {
    return [...this.pendingChanges].some(
      ([name, mode]) =>
        (mode === DisableMode.DISABLED) !==
        (this.skillsByName.get(name)?.mode === DisableMode.DISABLED),
    );
  }

  /**
   * Pi's skill list for the next request: its loaded skills with the pending visibility
   * states. Until /reload, Pi keeps the skills it loaded: a skill set to Disabled is listed as
   * its SKILL.md says (Disabled has no entry in the map), a skill moved out of Disabled is not
   * loaded yet.
   */
  pendingPromptSkills(): PromptSkill[] {
    const { catalogSkills } = this;
    if (!catalogSkills) {
      return promptSkillsFor(this.effectiveSkills(), catalogSkills);
    }
    return catalogSkills.map((skill) => {
      const mode = this.effectiveMode(skill.name);
      if (mode === undefined) {
        return skill;
      }
      if (mode === DisableMode.DISABLED) {
        const own = this.piSkills?.find((entry) => entry.name === skill.name);
        return own ? { ...skill, disableModelInvocation: own.disableModelInvocation } : skill;
      }
      return { ...skill, disableModelInvocation: mode !== DisableMode.ENABLED };
    });
  }

  /** Token change of Pi's skills row from the saved state to the pending one. */
  get tokenDelta(): number {
    return estimateTokens(this.pendingCatalog()) - estimateTokens(this.committedCatalog());
  }
}
