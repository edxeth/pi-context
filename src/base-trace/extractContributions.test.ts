import { extractContributions } from './extractContributions.js';

function tool(name: string, path: string) {
  return { name, sourceInfo: { path } };
}

describe('extractContributions()', () => {
  // Requirement: attribution uses the source path Pi recorded for each live tool and the
  // prompt text Pi rendered for it, without loading extensions again.
  it('pairs each live tool with its rendered snippet, guidelines and source path', () => {
    const result = extractContributions(
      [tool('web_search', '/ext/web.ts'), tool('read', 'builtin:read')],
      {
        toolSnippets: { web_search: 'Search the web', read: 'Read files' },
        toolGuidelines: { web_search: ['Verify results before citing'] },
      },
    );

    expect(result).toStrictEqual([
      {
        toolName: 'web_search',
        snippet: 'Search the web',
        guidelines: ['Verify results before citing'],
        extensionPath: '/ext/web.ts',
      },
      { toolName: 'read', snippet: 'Read files', guidelines: [], extensionPath: 'builtin:read' },
    ]);
  });

  it('leaves the snippet out for a tool that Pi rendered without one', () => {
    const [contribution] = extractContributions([tool('hidden_tool', '/ext/hidden.ts')], {
      toolSnippets: {},
      toolGuidelines: {},
    });

    expect(contribution).toStrictEqual({
      toolName: 'hidden_tool',
      guidelines: [],
      extensionPath: '/ext/hidden.ts',
    });
  });
});
