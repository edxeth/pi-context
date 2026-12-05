import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

import { getSystemMessageText } from '@earendil-works/pi-ai';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';

import { attributeBasePrompt, extractBaseLines, extractContributions } from './base-trace/index.js';
import type { BasePromptTraceResult, ToolPromptSnapshot } from './base-trace/index.js';
import { DisableMode } from './enums.js';
import { migrateLegacySettings } from './legacy-settings-migration.js';
import { nextRequestPredictor } from './next-request.js';
import {
  buildToolDefinitionsSection,
  estimateTokens,
  parseSystemPrompt,
  promptFileOfSection,
  rowOfPiSection,
  toolEnvelopeForModel,
} from './parser.js';
import { matchesPiRendering, renderPiSections } from './pi-prompt-sections.js';
import { showReport } from './report-view.js';
import { reportSnapshot } from './reportSnapshot.js';
import { RequestRecorder } from './request-recorder.js';
import { addExtensionsRow } from './request-report.js';
import { saveSkillToggleResult } from './saveSkillToggleResult.js';
import {
  applySkillInvocation,
  applySkillInvocationToForcedPrompt,
  applySkillInvocationToPrompt,
  effectiveSkillInvocation,
  reportSkillInvocation,
  withSkillInvocation,
} from './skill-invocation-override.js';
import { SkillVisibilityStore, loadSettings } from './skill-visibility-store.js';
import { loadAllSkills } from './skills.js';
import { isString, isStringArray, isSystemPromptOptions } from './system-prompt-options.js';
import { readTokenBurdenSettings, tokenBurdenSettingsPath } from './token-burden-settings.js';
import { ToolActivationStore } from './tool-activation-store.js';
import type {
  MigrationReport,
  PromptSection,
  RequestSnapshot,
  SavedSkillCatalog,
  SettingsProblem,
  SkillInfo,
  SystemPromptOptions,
} from './types.js';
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
function applyPersistedToolState(pi: ToolActivationPi, disabled: readonly string[]): void {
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

type Notify = ExtensionContext['ui']['notify'];

/** The part of an extension context that shows notifications. */
interface NotifyingContext {
  readonly ui: { readonly notify: Notify };
}

/** Show each settings-file problem once per process, not on every turn. */
function createProblemReporter(): (
  problems: readonly SettingsProblem[],
  ctx: NotifyingContext,
) => void {
  const shown = new Set<string>();
  return (problems, ctx) => {
    for (const problem of problems) {
      const key = `${problem.level}:${problem.message}`;
      if (shown.has(key)) {
        continue;
      }
      shown.add(key);
      ctx.ui.notify(`pi-token-burden: ${problem.message}`, problem.level);
    }
  };
}

/** Move old settings.json keys once; startup never fails on it. */
async function runLegacyMigration(
  agentDir: string,
  settingsPath: string,
  project: { cwd: string; projectTrusted: boolean },
): Promise<MigrationReport> {
  try {
    return await migrateLegacySettings({
      settingsPath,
      stateFilePath: tokenBurdenSettingsPath(agentDir),
      discoverSkillFiles: () => {
        const { byName } = loadAllSkills(loadSettings(settingsPath), {
          agentDir,
          ...project,
        });
        return new Map([...byName].map(([name, skill]) => [name, skill.filePath]));
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      migrated: false,
      cleanedFiles: [],
      authorShippedFiles: [],
      problems: [{ level: 'warning', message: `Settings migration failed: ${message}` }],
    };
  }
}

function notifyMigration(report: MigrationReport, ctx: NotifyingContext): void {
  if (!report.migrated) {
    return;
  }
  const cleaned = report.cleanedFiles.length;
  const kept = report.authorShippedFiles.length;
  ctx.ui.notify(
    `pi-token-burden moved its settings from settings.json to pi-token-burden.json` +
      `; removed the old disable-model-invocation line from ${String(cleaned)} SKILL.md file(s)` +
      (kept > 0 ? `; kept ${String(kept)} the skill author ships` : ''),
    'info',
  );
}

/** Whether a save moves any skill into or out of Disabled, which only a resource reload applies. */
function changesDisabledState(
  changes: ReadonlyMap<string, DisableMode>,
  skillsByName: ReadonlyMap<string, SkillInfo>,
): boolean {
  return [...changes].some(
    ([name, mode]) =>
      mode === DisableMode.DISABLED || skillsByName.get(name)?.mode === DisableMode.DISABLED,
  );
}

const FORCED_PROMPT_WARNING =
  'Another extension replaced the system prompt, and it lists skills that pi-token-burden.json sets to Manual; the model may see them in this session.';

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

  // A row gets the file's path only from the parser's provenance: its label
  // names the file only when the row's text is verifiably that file's content.
  for (const section of parsed.sections) {
    const file = promptFileOfSection(section.label);
    if (file === 'SYSTEM.md') {
      section.editPath = findMatchingPromptFile(file, options.customPrompt, options.cwd, agentDir);
    } else if (file === 'APPEND_SYSTEM.md') {
      section.editPath = findMatchingPromptFile(
        file,
        options.appendSystemPrompt,
        options.cwd,
        agentDir,
      );
    }
  }
}

const UNSEPARABLE_ROW_NOTE =
  "First prompt as sent; changes by other extensions can't be separated here.";

const BEFORE_FIRST_REQUEST_NOTE =
  "Pi's prompt only: changes other extensions make show here after the next message.";

// Pi 1.8.0 runs before_provider_request handlers in load order and offers no later hook
// with the payload, and no extension can list the handlers of others.
const LATE_HANDLERS_NOTE =
  'Extensions that load after pi-token-burden can still change the provider request after this measurement: those changes are not counted, and Pi does not show which extensions make them.';

const INFERRED_TOOLS_NOTE =
  "pi-token-burden cannot read this provider request's shape: the declared tools are inferred from the transcript and the declarations the run's first turn hid.";

const RENDERER_DRIFT_NOTE =
  "pi-token-burden's copy of Pi's prompt renderer does not match this Pi version: Pi's rows and the Extensions row may be inexact.";

const PROVISIONAL_TOOLS_NOTE =
  'Provisional until the next message: these are the registered tool descriptions. Tools with a prepareLoadout hook (codemode, for example) rewrite their description for each request, so the next request may declare a different size.';

/** The note lines above the report: when the measured request was sent and what the provider counted. */
function snapshotNotes(
  snapshot: RequestSnapshot,
  totalTokens: number,
  conversationTokens: number,
): string[] {
  const time = new Date(snapshot.takenAt).toLocaleTimeString('en-GB');
  const notes = [`As of the last request (${time}).`, LATE_HANDLERS_NOTE];
  const reported = snapshot.reportedInput;
  if (reported) {
    const billed = reported.input + reported.cacheRead + reported.cacheWrite;
    const estimate = totalTokens + conversationTokens;
    const gap = billed - estimate;
    notes.push(
      `Provider counted ${billed.toLocaleString('en-US')} input tokens; this o200k estimate plus ~${conversationTokens.toLocaleString('en-US')} of conversation is ${estimate.toLocaleString('en-US')}. Difference ${gap >= 0 ? '+' : ''}${gap.toLocaleString('en-US')}: it includes tokenizer differences, since the provider counts with its own tokenizer, and anything this report does not measure.`,
    );
  }
  return notes;
}

const EXTENSION: ExtensionFactory = (pi) => {
  const reportProblems = createProblemReporter();
  const recorder = new RequestRecorder();
  // Pi gives only command contexts its base prompt options. Once /token-burden has run in
  // this session, its context's getter reads them for each request, so a request keeps the
  // base it was built from; before that, the report freezes them when it first opens.
  let readBaseOptions: (() => SystemPromptOptions | undefined) | undefined;

  // Request Snapshot: the last request, as late as pi-token-burden's hooks see it.
  pi.on('context_with_system', (event, ctx) => {
    recorder.recordRequest(
      event.messages,
      ctx,
      pi.getSettings(),
      pi.getActiveTools(),
      readBaseOptions?.(),
    );
    return undefined;
  });
  pi.on('before_provider_request', (event) => {
    recorder.recordPayload(event.payload);
    return undefined;
  });
  pi.on('message_end', (event) => {
    recorder.recordMessageEnd(event.message);
  });

  pi.on('session_start', async (_event, ctx) => {
    recorder.reset();
    readBaseOptions = undefined;
    const agentDir = getAgentDir();
    const settingsPath = path.join(agentDir, 'settings.json');
    const migration = await runLegacyMigration(agentDir, settingsPath, {
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
    });
    notifyMigration(migration, ctx);
    const { settings, problems } = readTokenBurdenSettings(tokenBurdenSettingsPath(agentDir));
    // One deduplicated path: a file error the migration hit is shown once.
    reportProblems([...migration.problems, ...problems], ctx);
    applyPersistedToolState(pi, settings.disabledTools);
  });

  // Manual at runtime: correct the run's skill list, from which Pi renders the
  // model's skill catalog. No SKILL.md is written; /skill:name ignores the flag.
  pi.on('before_agent_start', (event, ctx) => {
    const { settings, problems } = readTokenBurdenSettings(tokenBurdenSettingsPath(getAgentDir()));
    recorder.recordRun(event.systemPromptOptions, reportSkillInvocation(settings.skillInvocation));
    reportProblems(problems, ctx);
    const overrides = effectiveSkillInvocation(settings.skillInvocation);
    if (overrides.size === 0) {
      return undefined;
    }
    const options = event.systemPromptOptions;
    const forced = options.forceSystemPrompt;
    if (forced === undefined) {
      applySkillInvocation(options.skills, overrides);
      return undefined;
    }
    // An earlier handler replaced the prompt text: replace its catalog only when
    // it is exactly Pi's rendering; never insert one. Otherwise leave the prompt
    // and warn (once) when it still lists a skill the map sets to Manual.
    const rewrite = applySkillInvocationToForcedPrompt(forced, options.skills, overrides, options);
    applySkillInvocation(options.skills, overrides);
    if (rewrite.kind === 'unchanged' && rewrite.listedManual.length > 0) {
      reportProblems([{ level: 'warning', message: FORCED_PROMPT_WARNING }], ctx);
    }
    return rewrite.kind === 'rewritten' ? { systemPrompt: rewrite.prompt } : undefined;
  });

  pi.registerCommand('token-burden', {
    description: 'Show token budget breakdown and manage skills',
    handler: async (args, ctx) => {
      const agentDir = getAgentDir();
      const stateFilePath = tokenBurdenSettingsPath(agentDir);
      const tokenBurdenSettings = readTokenBurdenSettings(stateFilePath);
      reportProblems(tokenBurdenSettings.problems, ctx);
      // The report also shows a pi-subagents helper's own annotations, which its
      // hook applies to the run; the hook here skips those names.
      const skillInvocation = reportSkillInvocation(tokenBurdenSettings.settings.skillInvocation);

      // After a request, the report measures that request (Request Snapshot): Pi's own
      // prompt for it, rendered from Pi's base options, which no before_agent_start handler
      // edits, and every change extensions made, in the Extensions row.
      const reportedOptions = getSystemPromptOptions(ctx);
      readBaseOptions = () => getSystemPromptOptions(ctx);
      if (reportedOptions) {
        recorder.attachBaseOptions(reportedOptions);
      }
      const snapshot = recorder.latest();
      const measured = snapshot
        ? reportSnapshot(snapshot, ctx.sessionManager.getEntries())
        : undefined;

      // Before the first request only Pi's prompt can be known. Outside a run Pi
      // returns its base prompt, which lacks the per-run override of
      // before_agent_start; apply it here so the report shows what the next message
      // sends. During a run the run prompt already has it.
      // During a run, getSystemPromptOptions() still returns Pi's base options,
      // but the run's prompt was rendered for the run's tool loadout, which
      // before_agent_start handlers may change; Pi keeps that loadout as the
      // active tools. The skill catalog depends on it (read or bash).
      const idle = ctx.isIdle();
      const basePromptOptions =
        measured?.options ??
        (reportedOptions && !idle
          ? { ...reportedOptions, selectedTools: pi.getActiveTools() }
          : reportedOptions);
      const baseSkills = basePromptOptions?.skills;
      const idleRewrite =
        !measured && baseSkills && idle
          ? applySkillInvocationToPrompt(
              ctx.getSystemPrompt(),
              baseSkills,
              skillInvocation,
              basePromptOptions,
            )
          : undefined;
      const prompt =
        measured?.report.piPrompt ??
        (idleRewrite?.kind === 'rewritten' ? idleRewrite.prompt : ctx.getSystemPrompt());
      // The run's options already hold the run's skill list, with the Manual map applied.
      const promptOptions =
        !measured && basePromptOptions && baseSkills
          ? {
              ...basePromptOptions,
              skills: withSkillInvocation(baseSkills, skillInvocation),
            }
          : basePromptOptions;
      const parsed = parseSystemPrompt(prompt, promptOptions);
      attachPromptEditPaths(parsed, promptOptions, agentDir);
      // After a request, Pi's rows of a re-sent section that other extensions also change
      // hold the first prompt as sent: say so where the row is.
      for (const name of measured?.report.unseparableSections ?? []) {
        const row = rowOfPiSection(parsed, name);
        if (row && !row.note?.includes(UNSEPARABLE_ROW_NOTE)) {
          row.note = row.note ? `${row.note} ${UNSEPARABLE_ROW_NOTE}` : UNSEPARABLE_ROW_NOTE;
        }
      }
      // After a request, skill modes and the next-request estimate start from Pi's own skills
      // with the saved Manual/Enabled map, not from the catalog the model has, which other
      // extensions may have changed.
      const savedOptions =
        measured?.options && snapshot?.baseOptions?.skills
          ? {
              ...measured.options,
              skills: withSkillInvocation(snapshot.baseOptions.skills, skillInvocation),
            }
          : undefined;
      const savedParsed =
        savedOptions &&
        parseSystemPrompt(
          getSystemMessageText({
            role: 'system',
            content: '',
            sections: renderPiSections(savedOptions),
            timestamp: 0,
          }),
          savedOptions,
        );
      const savedSkillCatalog: SavedSkillCatalog | undefined = savedParsed && {
        skills: savedParsed.skills,
        catalogPresent: savedParsed.skillsCatalogPresent ?? true,
      };
      addExtensionsRow(parsed, measured?.report.extensions, measured?.report.extensionTotals);
      const promptUpdates = measured?.report.promptUpdates;
      if (promptUpdates) {
        parsed.sections.push(promptUpdates);
        parsed.totalTokens += promptUpdates.tokens;
        parsed.totalChars += promptUpdates.chars;
      }

      // Tool definitions (function schemas sent via the tool-calling API): the request's
      // declarations as declared, or before the first request Pi's active tools without
      // the declarations prepareLoadout hides. Other registered tools are the inactive ones.
      const allTools = pi.getAllTools();
      const hiddenTools = new Set(basePromptOptions?.hiddenTools ?? snapshot?.hiddenTools ?? []);
      const declaredTools = measured?.report.declaredTools;
      const declaredNames = declaredTools
        ? declaredTools.map((tool) => tool.name)
        : pi.getActiveTools().filter((name) => !hiddenTools.has(name));
      const toolDefinitions = [
        ...(declaredTools ?? []),
        ...allTools.filter(
          (tool) => !declaredTools?.some((declared) => declared.name === tool.name),
        ),
      ].filter((tool) => !hiddenTools.has(tool.name));
      const rawModel: unknown = ctx.model;
      const model = isRecord(rawModel) ? rawModel : {};
      const modelApi =
        snapshot?.model.api ?? (typeof model.api === 'string' ? model.api : undefined);
      const modelProvider =
        snapshot?.model.provider ??
        (typeof model.provider === 'string' ? model.provider : undefined);
      const toolEnvelope = toolEnvelopeForModel(modelApi, modelProvider);
      // After a request the row is what the payload sent to declare tools: also earlier
      // declarations an in-place API keeps, its placeholder and its tool change blocks.
      // Before the first request it is provisional: prepareLoadout hooks rewrite
      // descriptions for each request.
      const finishToolSection = (section: PromptSection | null): PromptSection | null => {
        if (!section || (snapshot && !measured?.toolsInferred)) {
          return section;
        }
        return snapshot
          ? { ...section, label: `${section.label} (inferred)`, note: INFERRED_TOOLS_NOTE }
          : { ...section, label: `${section.label} (provisional)`, note: PROVISIONAL_TOOLS_NOTE };
      };
      const measuredToolsEstimate = buildToolDefinitionsSection(
        toolDefinitions,
        declaredNames,
        toolEnvelope,
      );
      const liveToolsEstimate = (live: readonly string[]): PromptSection | null =>
        buildToolDefinitionsSection(
          toolDefinitions,
          live.filter((name) => !hiddenTools.has(name)),
          toolEnvelope,
        );
      const toolSection = finishToolSection(measuredToolsEstimate && { ...measuredToolsEstimate });
      const wire = measured?.report.toolWire;
      if (toolSection && wire && wire.tokens !== toolSection.tokens) {
        toolSection.children = [
          ...(toolSection.children ?? []),
          {
            label: 'Tool history and request framing',
            chars: wire.chars - toolSection.chars,
            tokens: wire.tokens - toolSection.tokens,
            content: wire.content,
          },
        ];
        toolSection.tokens = wire.tokens;
        toolSection.chars = wire.chars;
      }
      if (toolSection) {
        parsed.sections.push(toolSection);
        parsed.totalTokens += toolSection.tokens;
        parsed.totalChars += toolSection.chars;
      }

      const usage = ctx.getContextUsage();
      const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;

      const settingsPath = path.join(agentDir, 'settings.json');
      const toolActivationStore = new ToolActivationStore(stateFilePath);
      // A toggle changes one tool in Pi's live tools, which may differ from the measured
      // request's: earlier toggles and loadout changes stay. Tools whose declarations
      // prepareLoadout hides stay active; the overlay never lists them.
      const onToolToggle = (toolName: string, active: boolean): PromptSection | null => {
        const live = pi.getActiveTools();
        const next = active
          ? [...live.filter((name) => name !== toolName), toolName]
          : live.filter((name) => name !== toolName);
        pi.setActiveTools(next);
        try {
          if (active) {
            toolActivationStore.enable(toolName);
          } else {
            toolActivationStore.disable(toolName);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Tool change applies to this session only: ${message}`, 'error');
        }
        return finishToolSection(liveToolsEstimate(next));
      };

      if (!ctx.hasUI) {
        return;
      }

      // Pi applies a project's skill exclusions only from its own .pi/settings.json,
      // and reads that file only in a trusted project.
      const projectTrusted = ctx.isProjectTrusted();
      const projectSettingsPath = projectTrusted
        ? path.join(ctx.cwd, '.pi', 'settings.json')
        : undefined;
      const visibilityStore = new SkillVisibilityStore(
        settingsPath,
        stateFilePath,
        agentDir,
        projectSettingsPath,
      );
      const settings = loadSettings(settingsPath);
      const { skills, byName } = loadAllSkills(settings, {
        agentDir,
        cwd: ctx.cwd,
        projectTrusted,
        skillInvocation,
        ...(projectSettingsPath ? { projectSettings: loadSettings(projectSettingsPath) } : {}),
      });

      // Source Trace reads only the running session: each live tool's recorded source and
      // the prompt text Pi rendered for it. It loads no extension and installs nothing, so it
      // honors project trust, --no-extensions and settings filters. The tool snapshot is
      // taken now, with the displayed prompt, so later loadout changes cannot skew it.
      const liveTools = pi.getAllTools();
      const toolPromptSnapshot = readToolPromptSnapshot(ctx);
      // During a run, ctx.getSystemPrompt() returns the per-run prompt, which
      // before_agent_start handlers may have changed, while getSystemPromptOptions()
      // returns Pi's base options. Matches are then not certain.
      const capturedDuringRun = !idle;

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

      const notes =
        snapshot && measured
          ? snapshotNotes(snapshot, parsed.totalTokens, measured.conversationTokens)
          : [BEFORE_FIRST_REQUEST_NOTE];
      // Pi renders its base options for an idle session: the copy of Pi's renderer must agree.
      if (
        measured &&
        idle &&
        reportedOptions &&
        !matchesPiRendering(reportedOptions, ctx.getSystemPrompt())
      ) {
        notes.push(RENDERER_DRIFT_NOTE);
      }

      await showReport(parsed, ctx, {
        contextWindow,
        notes,
        activeTools: pi.getActiveTools().filter((name) => !hiddenTools.has(name)),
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
              changesDisabledState(result.changes, byName)
                ? `Skills updated: ${outcome.summary}. A skill moved into or out of Disabled: use /reload or restart for that to take effect.`
                : `Skills updated: ${outcome.summary}. Manual and Enabled apply from the next message.`,
              'info',
            );
          }

          return true;
        },
        onRunTrace,
        onToolToggle,
        // After a request the rows are that request: toggles show a next-request estimate.
        ...(snapshot && measured
          ? {
              measuredRequest: {
                // Pi rebuilds its options on every setActiveTools, with the hidden set its
                // prepareLoadout hooks return for the new loadout.
                predictNext: nextRequestPredictor(snapshot, measured, () => ({
                  live: pi.getActiveTools(),
                  hidden: getSystemPromptOptions(ctx)?.hiddenTools,
                  registered: allTools,
                })),
              },
            }
          : {}),
        ...(savedSkillCatalog ? { savedSkillCatalog } : {}),
        persistedDisabledTools: tokenBurdenSettings.settings.disabledTools,
        catalogSkills: savedOptions?.skills ?? promptOptions?.skills,
        piSkills: savedOptions ? snapshot?.baseOptions?.skills : promptOptions && baseSkills,
        promptTools: basePromptOptions && {
          selectedTools: basePromptOptions.selectedTools,
          hiddenTools: basePromptOptions.hiddenTools,
        },
      });
    },
  });
};

/** Pi extension entrypoint required by the extension loader. */
export default EXTENSION;
