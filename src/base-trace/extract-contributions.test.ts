import { extractContributions } from './extract-contributions.js';
import type { ToolPromptSnapshot } from './types.js';

function tool(name: string, path: string, source = 'local') {
  return { name, sourceInfo: { path, source } };
}

function snapshot(
  declaredTools: string[],
  snippets: Record<string, string>,
  guidelines: Record<string, string[]>,
): ToolPromptSnapshot {
  return {
    declaredTools,
    toolSnippets: new Map(Object.entries(snippets)),
    toolGuidelines: new Map(Object.entries(guidelines)),
  };
}

describe('extractContributions()', () => {
  // Requirement: attribution uses the source Pi recorded for each live tool and the prompt
  // text Pi rendered for it, without loading extensions again.
  it('pairs each declared tool with its rendered text and recorded source', () => {
    const result = extractContributions(
      [tool('web_search', '/ext/web.ts'), tool('read', 'builtin:read', 'builtin')],
      snapshot(
        ['web_search', 'read'],
        { web_search: 'Search the web', read: 'Read files' },
        { web_search: ['Verify results before citing'] },
      ),
    );

    expect(result).toStrictEqual([
      {
        toolName: 'web_search',
        snippet: 'Search the web',
        guidelines: ['Verify results before citing'],
        extensionPath: '/ext/web.ts',
        builtIn: false,
      },
      {
        toolName: 'read',
        snippet: 'Read files',
        guidelines: [],
        extensionPath: 'builtin:read',
        builtIn: true,
      },
    ]);
  });

  // Requirement: Pi renders lines only for declared tools, so inactive or hidden tools
  // must not be credited, even when Pi's option maps still hold their text.
  it('leaves out tools that the prompt does not declare', () => {
    const result = extractContributions(
      [tool('active', '/ext/a.ts'), tool('hidden', '/ext/h.ts')],
      snapshot(['active'], { active: 'A', hidden: 'H' }, { hidden: ['Shared rule'] }),
    );

    expect(result.map((c) => c.toolName)).toStrictEqual(['active']);
  });

  // Requirement: a registered tool named like an Object prototype property must not
  // break the trace or pick up inherited values.
  it('handles a tool named constructor that has no rendered text', () => {
    const result = extractContributions(
      [tool('constructor', '/ext/c.ts')],
      snapshot(['constructor'], {}, {}),
    );

    expect(result).toStrictEqual([
      { toolName: 'constructor', guidelines: [], extensionPath: '/ext/c.ts', builtIn: false },
    ]);
  });
});
