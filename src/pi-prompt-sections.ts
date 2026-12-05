/**
 * Pi's own prompt sections for a set of structured prompt options: what Pi renders
 * before any extension changes them. Mirrors `buildSystemPromptSections` of Pi 1.8.0,
 * which Pi does not export; `pi-prompt-sections.test.ts` holds it to Pi's renderer, and
 * the report compares it with Pi's own rendering of its base options at runtime
 * (`matchesPiRendering`) so a drift in a later Pi shows as a note.
 */

import { getSystemMessageText } from '@earendil-works/pi-ai';
import { getDocsPath, getExamplesPath, getReadmePath } from '@earendil-works/pi-coding-agent';

import { renderSkillsCatalog, skillFileReadTool } from './skill-catalog-prompt.js';
import type { SystemPromptOptions } from './types.js';

const PREAMBLE =
  'You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.';

const DEFAULT_TOOLS = ['read', 'bash', 'edit', 'write'];

/** The line Pi's `<project_context>` section starts with. */
export const PROJECT_CONTEXT_INTRO = 'Project-specific instructions and guidelines:';

/** One context file as Pi's `renderProjectContext` wraps it. */
export function renderProjectInstructions(file: { path: string; content: string }): string {
  return `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`;
}

/** The text of Pi's `<project_context>` section for these files. */
export function renderProjectContext(files: readonly { path: string; content: string }[]): string {
  return [PROJECT_CONTEXT_INTRO, ...files.map(renderProjectInstructions)].join('\n\n');
}

function renderRules(
  selectedTools: readonly string[],
  toolGuidelines: Readonly<Record<string, readonly string[]>>,
  promptGuidelines: readonly string[],
): string {
  const rules: string[] = [];
  const seen = new Set<string>();
  const addRule = (rule: string): void => {
    const normalized = rule.trim();
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    rules.push(normalized);
  };

  const hasBash = selectedTools.includes('bash');
  const hasPowerShell = selectedTools.includes('powershell');
  const hasSearch = ['grep', 'find', 'ls'].some((name) => selectedTools.includes(name));
  if ((hasBash || hasPowerShell) && !hasSearch) {
    if (hasBash && hasPowerShell) {
      addRule(
        'Use bash or PowerShell for file operations like listing, searching, and finding files',
      );
    } else if (hasPowerShell) {
      addRule('Use PowerShell for file operations like listing, searching, and finding files');
    } else {
      addRule('Use bash for file operations like ls, rg, find');
    }
  }
  for (const name of selectedTools) {
    for (const rule of toolGuidelines[name] ?? []) {
      addRule(rule);
    }
  }
  for (const rule of promptGuidelines) {
    addRule(rule);
  }
  addRule('Be concise in your responses');
  addRule('Show file paths clearly when working with files');
  return rules.map((rule) => `- ${rule}`).join('\n');
}

function renderDocs(): string {
  return `Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: ${getReadmePath()}
- Additional docs: ${getDocsPath()}
- Examples: ${getExamplesPath()} (extensions, custom tools, SDK)
- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory
- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)
- Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.`;
}

/** Pi's ordered prompt sections for `options`, as `SystemMessage.sections` holds them. */
export function renderPiSections(options: SystemPromptOptions): Record<string, string> {
  const selectedTools = options.selectedTools ?? DEFAULT_TOOLS;
  const hiddenTools = options.hiddenTools ?? [];
  const declaredTools = selectedTools.filter((name) => !hiddenTools.includes(name));
  const toolSnippets = options.toolSnippets ?? {};
  const parts: [string, string][] = [];

  if (options.customPrompt) {
    parts.push(['preamble', options.customPrompt]);
  } else {
    parts.push(['preamble', PREAMBLE]);
    const visible = declaredTools.filter((name) => Boolean(toolSnippets[name]));
    const tools =
      visible.length > 0
        ? visible.map((name) => `- ${name}: ${toolSnippets[name] ?? ''}`).join('\n')
        : '(none)';
    parts.push(['tools', `${tools}\n\nAdditional tools may be available.`]);
    parts.push([
      'rules',
      renderRules(declaredTools, options.toolGuidelines ?? {}, options.promptGuidelines ?? []),
    ]);
    parts.push(['docs', renderDocs()]);
  }
  if (options.appendSystemPrompt) {
    parts.push(['addendum', options.appendSystemPrompt]);
  }
  const files = options.contextFiles ?? [];
  if (files.length > 0) {
    parts.push(['project_context', renderProjectContext(files)]);
  }
  const reader = skillFileReadTool(options);
  const catalog = reader ? renderSkillsCatalog(options.skills ?? [], reader) : '';
  if (catalog) {
    parts.push(['skills', catalog]);
  }
  parts.push(['cwd', options.cwd.replaceAll('\\', '/')]);

  const sections = new Map(parts);
  for (const [name, content] of Object.entries(options.sections ?? {})) {
    if (content) {
      sections.set(name, content);
    }
  }
  return Object.fromEntries(
    [...sections].map(([name, content]) => [
      name,
      name === 'preamble' ? content : `<${name}>\n${content}\n</${name}>`,
    ]),
  );
}

/** Whether `prompt`, Pi's own rendering of `options`, is what `renderPiSections` renders. */
export function matchesPiRendering(options: SystemPromptOptions, prompt: string): boolean {
  return (
    getSystemMessageText({
      role: 'system',
      content: '',
      sections: renderPiSections(options),
      timestamp: 0,
    }) === prompt
  );
}
