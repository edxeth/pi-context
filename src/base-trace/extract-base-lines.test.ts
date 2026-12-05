import { extractBaseLines } from './extract-base-lines.js';

describe('extractBaseLines()', () => {
  it('returns empty arrays when sections are missing', () => {
    const base = 'You are an expert coding assistant.';
    const result = extractBaseLines(base);

    expect(result.toolLines).toStrictEqual([]);
    expect(result.guidelineLines).toStrictEqual([]);
  });

  it('handles tool lines with multi-word snippets', () => {
    const base = [
      '<tools>',
      '- web_search: Search the web using Perplexity AI or Gemini',
      '- fetch_content: Fetch URL(s) and extract readable content as markdown',
      '',
      'Additional tools may be available.',
      '</tools>',
    ].join('\n');

    const result = extractBaseLines(base);

    expect(result.toolLines).toHaveLength(2);
    expect(result.toolLines[0]).toBe('- web_search: Search the web using Perplexity AI or Gemini');
  });

  it('extracts tool and guideline lines from the <tools> and <rules> sections', () => {
    const base = [
      'You are a coding assistant running inside pi, a coding agent harness.',
      '',
      '<tools>',
      '- read: Read file contents',
      '- bash: Execute bash commands (ls, grep, find, etc.)',
      '',
      'Additional tools may be available.',
      '</tools>',
      '',
      '<rules>',
      '- Use bash for file operations like ls, rg, find',
      '- Be concise in your responses',
      '</rules>',
    ].join('\n');

    const result = extractBaseLines(base);

    expect(result.toolLines).toStrictEqual([
      '- read: Read file contents',
      '- bash: Execute bash commands (ls, grep, find, etc.)',
    ]);
    expect(result.guidelineLines).toStrictEqual([
      '- Use bash for file operations like ls, rg, find',
      '- Be concise in your responses',
    ]);
  });

  it('ignores bullets in unrelated XML blocks such as docs', () => {
    const base = [
      '<tools>',
      '- read: Read file contents',
      '</tools>',
      '',
      '<docs>',
      'Pi documentation (read only when the user asks about pi itself):',
      '- Main documentation: /path/to/README.md',
      '- Additional docs: /path/to/docs',
      '</docs>',
    ].join('\n');

    const result = extractBaseLines(base);

    expect(result.toolLines).toStrictEqual(['- read: Read file contents']);
    expect(result.guidelineLines).toStrictEqual([]);
  });
});
