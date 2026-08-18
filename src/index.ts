import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { discoverAndLoadExtensions, SettingsManager } from '@mariozechner/pi-coding-agent';
import type { ExtensionFactory } from '@mariozechner/pi-coding-agent';

import { attributeBasePrompt, extractBaseLines, extractContributions } from './base-trace/index.js';
import type { BasePromptTraceResult } from './base-trace/index.js';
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
import type { SystemPromptOptions } from './types.js';
import { isRecord } from './utils.js';

/**
 * Resolve the agent directory, matching pi's own resolution logic:
 * 1. Check PI_CODING_AGENT_DIR environment variable
 * 2. Fall back to ~/.pi/agent
 */
function getAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) {
    if (envDir === '~') {
      return os.homedir();
    }
    if (envDir.startsWith('~/')) {
      return path.join(os.homedir(), envDir.slice(2));
    }
    return envDir;
  }
  return path.join(os.homedir(), '.pi', 'agent');
}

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

      if (!ctx.hasUI) {
        return;
      }

      const settingsPath = path.join(agentDir, 'settings.json');
      const visibilityStore = new SkillVisibilityStore(settingsPath, agentDir);
      const settings = loadSettings(settingsPath);
      const { skills, byName } = loadAllSkills(settings, undefined, agentDir);

      const onRunTrace = async (): Promise<BasePromptTraceResult> => {
        const sm = SettingsManager.create(process.cwd(), agentDir);
        const configuredPaths = sm.getExtensionPaths();
        const { extensions, errors: loadErrors } = await discoverAndLoadExtensions(
          configuredPaths,
          process.cwd(),
          agentDir,
        );

        const contributions = extractContributions(extensions);

        const baseSection = parsed.sections.find((s) => s.label.startsWith('System prompt'));
        const baseText = baseSection?.content ?? '';
        const { toolLines, guidelineLines } = extractBaseLines(baseText);
        const baseTokens = estimateTokens(baseText);

        const { buckets, evidence } = attributeBasePrompt(
          toolLines,
          guidelineLines,
          contributions,
          baseTokens,
          estimateTokens,
        );

        const traceErrors = loadErrors.map((e) => ({
          source: e.path,
          message: e.error,
        }));

        return {
          fingerprint: extensions
            .map((e) => e.path)
            .toSorted()
            .join('|'),
          generatedAt: new Date().toISOString(),
          baseTokens,
          buckets,
          evidence,
          errors: traceErrors,
        };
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
      });
    },
  });
};

/** Pi extension entrypoint required by the extension loader. */
export default EXTENSION;
