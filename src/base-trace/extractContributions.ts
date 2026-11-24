import type { ExtensionToolContribution } from './types.js';

/** A registered tool as the running Pi session reports it through `pi.getAllTools()`. */
interface LiveToolLike {
  name: string;
  sourceInfo: { path: string };
}

/** The per-tool prompt text Pi used for the current system prompt. */
interface ToolPromptText {
  toolSnippets: Readonly<Record<string, string>>;
  toolGuidelines: Readonly<Record<string, readonly string[]>>;
}

/**
 * Pair each live tool's source path with the prompt snippet and guidelines that
 * Pi rendered for it. Reads only the running session's state; loads no extension.
 */
export function extractContributions(
  tools: readonly LiveToolLike[],
  promptText: ToolPromptText,
): ExtensionToolContribution[] {
  return tools.map((tool) => {
    const snippet = promptText.toolSnippets[tool.name];
    return {
      toolName: tool.name,
      ...(snippet === undefined ? {} : { snippet }),
      guidelines: [...(promptText.toolGuidelines[tool.name] ?? [])],
      extensionPath: tool.sourceInfo.path,
    };
  });
}
