import type { ExtensionToolContribution, ToolPromptSnapshot } from './types.js';

/** A registered tool as the running Pi session reports it through `pi.getAllTools()`. */
interface LiveToolLike {
  name: string;
  sourceInfo: { path: string; source: string };
}

/**
 * Pair each tool that the prompt declares with its recorded source and the snippet and
 * guidelines Pi rendered for it. Reads only the running session's state; loads nothing.
 */
export function extractContributions(
  tools: readonly LiveToolLike[],
  snapshot: ToolPromptSnapshot,
): ExtensionToolContribution[] {
  const declared = new Set(snapshot.declaredTools);
  return tools
    .filter((tool) => declared.has(tool.name))
    .map((tool) => {
      const snippet = snapshot.toolSnippets.get(tool.name);
      return {
        toolName: tool.name,
        ...(snippet === undefined ? {} : { snippet }),
        guidelines: [...(snapshot.toolGuidelines.get(tool.name) ?? [])],
        extensionPath: tool.sourceInfo.path,
        builtIn: tool.sourceInfo.source === 'builtin',
      };
    });
}
