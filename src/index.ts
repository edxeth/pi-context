import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

import { attributeBasePrompt, extractBaseLines, extractContributions } from './base-trace/index.js';
import type { BasePromptTraceResult, ToolPromptSnapshot } from './base-trace/index.js';
import {
  buildToolDefinitionsSection,
  estimateTokens,
  parseSystemPrompt,
  toolEnvelopeForModel,
} from './parser.js';
import { showReport } from './report-view.js';
import { saveSkillToggleResult } from './saveSkillToggleResult.js';
import { buildEstimatedSkillsBudgetSection } from './skill-management-session.js';
import { SkillVisibilityStore, loadSettings } from './skill-visibility-store.js';
import { loadAllSkills } from './skills.js';
import { ToolActivationStore } from './tool-activation-store.js';
import type { PromptSection, SystemPromptOptions } from './types.js';
import { isRecord } from './utils.js';

function getSystemPromptOptions(ctx: unknown): SystemPromptOptions | undefined {
  if (!isRecord(ctx)) {
    return undefined;
  }

  const getter = ctx.getSystemPromptOptions;
  if (typeof getter !== 'function') {
    return undefined;
  }

  const value: unknown = getter.call(ctx);
  if (!isSystemPromptOptions(value)) {
    return undefined;
  }

  return value;
}

function isSystemPromptOptions(value: unknown): value is SystemPromptOptions {
  return isRecord(value) && typeof value.cwd === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Copy a record's own string entries into a Map; undefined when any value has the wrong type. */
function ownEntries<T>(
  value: unknown,
  isValue: (item: unknown) => item is T,
): Map<string, T> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  const valid: [string, T][] = [];
  for (const [key, item] of entries) {
    if (!isValue(item)) {
      return undefined;
    }
    valid.push([key, item]);
  }
  return new Map(valid);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Read the tool part of Pi's structured prompt options: which tools the prompt declares
 * and the snippet and guidelines Pi rendered for each. Returns undefined when the host
 * does not expose them in the expected shape.
 */
function readToolPromptSnapshot(ctx: unknown): ToolPromptSnapshot | undefined {
  if (!isRecord(ctx) || typeof ctx.getSystemPromptOptions !== 'function') {
    return undefined;
  }
  const value: unknown = ctx.getSystemPromptOptions.call(ctx);
  if (!isRecord(value) || !isStringArray(value.selectedTools)) {
    return undefined;
  }
  const hidden = isStringArray(value.hiddenTools) ? new Set(value.hiddenTools) : new Set<string>();
  const toolSnippets = ownEntries(value.toolSnippets, isString);
  const toolGuidelines = ownEntries(value.toolGuidelines, isStringArray);
  if (!toolSnippets || !toolGuidelines) {
    return undefined;
  }
  return {
    declaredTools: value.selectedTools.filter((name) => !hidden.has(name)),
    toolSnippets,
    toolGuidelines,
  };
}

/** Minimal Pi surface needed to re-apply persisted tool activation state. */
interface ToolActivationPi {
  getActiveTools(): string[];
  getAllTools(): { name: string }[];
  setActiveTools(toolNames: string[]): void;
}

/** True when Pi was launched with an explicit `--tools` list (CLI wins). */
function launchedWithExplicitToolsFlag(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === '--tools' || arg.startsWith('--tools='));
}

/**
 * Subtract persisted disabled tools from the active set at session start.
 * Subtraction only: explicit `--tools` launches are left untouched, and
 * persisted names that no longer resolve to registered tools are ignored
 * silently.
 */
function applyPersistedToolState(pi: ToolActivationPi, settingsPath: string): void {
  const disabled = ToolActivationStore.loadDisabledTools(settingsPath);
  if (disabled.length === 0 || launchedWithExplicitToolsFlag(process.argv)) {
    return;
  }

  const registeredNames = new Set(pi.getAllTools().map((tool) => tool.name));
  const disabledRegistered = new Set(disabled.filter((name) => registeredNames.has(name)));
  if (disabledRegistered.size === 0) {
    return;
  }

  const activeTools = pi.getActiveTools();
  const nextActiveTools = activeTools.filter((name) => !disabledRegistered.has(name));
  if (nextActiveTools.length !== activeTools.length) {
    pi.setActiveTools(nextActiveTools);
  }
}

/**
 * Re-assert Manual visibility on skills whose SKILL.md lost the frontmatter
 * flag — for example after `skills update` reinstalls a directory. Desired
 * state lives in settings.json, outside the reinstalled directory.
 */
function healPersistedManualSkills(settingsPath: string, agentDir: string): void {
  try {
    const manualNames = SkillVisibilityStore.loadManualSkills(settingsPath);
    if (manualNames.length === 0) {
      return;
    }
    const { byName } = loadAllSkills(loadSettings(settingsPath), undefined, agentDir);
    SkillVisibilityStore.healManualSkills(manualNames, byName);
  } catch {
    // Healing is best-effort: startup must never fail on it.
  }
}

function findMatchingPromptFile(
  filename: 'SYSTEM.md' | 'APPEND_SYSTEM.md',
  content: string | undefined,
  cwd: string,
  agentDir: string,
): string | undefined {
  if (content === undefined) {
    return undefined;
  }

  const candidates = [path.join(cwd, '.pi', filename), path.join(agentDir, filename)];
  return candidates.find((candidate) => {
    if (!existsSync(candidate)) {
      return false;
    }
    try {
      return readFileSync(candidate, 'utf8') === content;
    } catch {
      return false;
    }
  });
}

function attachPromptEditPaths(
  parsed: ReturnType<typeof parseSystemPrompt>,
  options: SystemPromptOptions | undefined,
  agentDir: string,
): void {
  if (!options) {
    return;
  }

  const systemSection = parsed.sections.find((section) =>
    section.label.startsWith('System prompt'),
  );
  if (systemSection) {
    systemSection.editPath = findMatchingPromptFile(
      'SYSTEM.md',
      options.customPrompt,
      options.cwd,
      agentDir,
    );
  }

  const appendSection = parsed.sections.find((section) =>
    section.label.startsWith('Extra system prompt'),
  );
  if (appendSection) {
    appendSection.editPath = findMatchingPromptFile(
      'APPEND_SYSTEM.md',
      options.appendSystemPrompt,
      options.cwd,
      agentDir,
    );
  }
}

const EXTENSION: ExtensionFactory = (pi) => {
  pi.on('session_start', () => {
    const agentDir = getAgentDir();
    const settingsPath = path.join(agentDir, 'settings.json');
    applyPersistedToolState(pi, settingsPath);
    healPersistedManualSkills(settingsPath, agentDir);
  });

  pi.registerCommand('token-burden', {
    description: 'Show token budget breakdown and manage skills',
    handler: async (args, ctx) => {
      const prompt = ctx.getSystemPrompt();
      const promptOptions = getSystemPromptOptions(ctx);
      const parsed = parseSystemPrompt(prompt, promptOptions);
      const agentDir = getAgentDir();
      attachPromptEditPaths(parsed, promptOptions, agentDir);

      // Skip the native-catalog estimate when runtime rewrites appended
      // prompt content: another mechanism (for example an extension that
      // injects its own catalog) already delivers skill awareness inside
      // the measured System prompt row, and estimating on top would
      // double-count the same skills.
      if (!parsed.skillsCatalogPresent && !parsed.runtimePromptRewrites && promptOptions?.skills) {
        const estimatedSkillsSection = buildEstimatedSkillsBudgetSection(promptOptions.skills);
        if (estimatedSkillsSection) {
          const metadataIndex = parsed.sections.findIndex((section) =>
            section.label.startsWith('Metadata'),
          );
          const insertionIndex = metadataIndex === -1 ? parsed.sections.length : metadataIndex;
          parsed.sections.splice(insertionIndex, 0, estimatedSkillsSection);
          parsed.totalChars += estimatedSkillsSection.chars;
          parsed.totalTokens += estimatedSkillsSection.tokens;
        }
      }

      // Add tool definitions section (function schemas sent via tool-calling API)
      const allTools = pi.getAllTools();
      const activeTools = pi.getActiveTools();
      const rawModel: unknown = ctx.model;
      const model = isRecord(rawModel) ? rawModel : {};
      const modelApi = typeof model.api === 'string' ? model.api : undefined;
      const modelProvider = typeof model.provider === 'string' ? model.provider : undefined;
      const toolSection = buildToolDefinitionsSection(
        allTools,
        activeTools,
        toolEnvelopeForModel(modelApi, modelProvider),
      );
      if (toolSection) {
        parsed.sections.push(toolSection);
        parsed.totalTokens += toolSection.tokens;
        parsed.totalChars += toolSection.chars;
      }

      const usage = ctx.getContextUsage();
      const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;

      const settingsPath = path.join(agentDir, 'settings.json');
      const toolActivationStore = new ToolActivationStore(settingsPath);
      const onToolToggle = (toolName: string, activeToolNames: string[]): PromptSection | null => {
        pi.setActiveTools(activeToolNames);
        if (activeToolNames.includes(toolName)) {
          toolActivationStore.enable(toolName);
        } else {
          toolActivationStore.disable(toolName);
        }
        return buildToolDefinitionsSection(
          allTools,
          activeToolNames,
          toolEnvelopeForModel(modelApi, modelProvider),
        );
      };

      if (!ctx.hasUI) {
        return;
      }

      const visibilityStore = new SkillVisibilityStore(settingsPath, agentDir);
      const settings = loadSettings(settingsPath);
      const { skills, byName } = loadAllSkills(settings, undefined, agentDir);

      // Source Trace reads only the running session: each live tool's recorded source and
      // the prompt text Pi rendered for it. It loads no extension and installs nothing, so it
      // honors project trust, --no-extensions and settings filters. The tool snapshot is
      // taken now, with the displayed prompt, so later loadout changes cannot skew it.
      const liveTools = pi.getAllTools();
      const toolPromptSnapshot = readToolPromptSnapshot(ctx);
      // During a run, ctx.getSystemPrompt() returns the per-run prompt, which
      // before_agent_start handlers may have changed, while getSystemPromptOptions()
      // returns Pi's base options. Matches are then not certain.
      const capturedDuringRun = !ctx.isIdle();

      const onRunTrace = (): Promise<BasePromptTraceResult> => {
        const baseSection = parsed.sections.find((s) => s.label.startsWith('System prompt'));
        const baseText = baseSection?.content ?? '';
        const { toolLines, guidelineLines } = extractBaseLines(baseText);
        const baseTokens = estimateTokens(baseText);

        const contributions = toolPromptSnapshot
          ? extractContributions(liveTools, toolPromptSnapshot)
          : [];
        const { buckets, evidence } = attributeBasePrompt(
          toolLines,
          guidelineLines,
          contributions,
          baseTokens,
          estimateTokens,
        );

        const errors: BasePromptTraceResult['errors'] = [];
        if (!toolPromptSnapshot) {
          errors.push({
            source: 'ctx.getSystemPromptOptions()',
            message:
              'Pi did not expose per-tool prompt text (selectedTools, toolSnippets, toolGuidelines); tool lines stay unattributed.',
          });
        }
        if (capturedDuringRun) {
          errors.push({
            source: 'ctx.isIdle()',
            message:
              "Opened during a run: the prompt may include per-run changes that Pi's base prompt options do not show, so attribution is not certain.",
          });
        }

        return Promise.resolve({
          fingerprint: liveTools
            .map((tool) => `${tool.name}@${tool.sourceInfo.path}`)
            .toSorted()
            .join('|'),
          generatedAt: new Date().toISOString(),
          baseTokens,
          buckets,
          evidence,
          errors,
        });
      };

      await showReport(parsed, ctx, {
        contextWindow,
        discoveredSkills: skills,
        onToggleResult: (result) => {
          const outcome = saveSkillToggleResult(result, (changes) => {
            visibilityStore.applyChanges(changes, byName);
          });

          if (!outcome.ok) {
            ctx.ui.notify(`Failed to save settings: ${outcome.errorMessage}`, 'error');
            return false;
          }

          if (outcome.saved) {
            ctx.ui.notify(
              `Skills updated: ${outcome.summary}. Use /reload or restart for changes to take effect.`,
              'info',
            );
          }

          return true;
        },
        onRunTrace,
        onToolToggle,
        persistedDisabledTools: ToolActivationStore.loadDisabledTools(settingsPath),
      });
    },
  });
};

/** Pi extension entrypoint required by the extension loader. */
export default EXTENSION;
