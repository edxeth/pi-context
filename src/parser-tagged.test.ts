import type { BuildSystemPromptOptions, Skill } from '@earendil-works/pi-coding-agent';
// Parser tests for Pi's tagged system prompt (Pi >= 0.86), kept apart from the
// untagged-shape tests in parser.test.ts.
//
// Oracle: Pi's own renderer. buildSystemPrompt and buildSystemPromptSections are
// not exported from the package root (its "exports" list only "." and
// "./rpc-entry"), so this file imports Pi's internal dist path. The import is
// not public API: a Pi bump that moves the file fails this file loudly, and only
// this file. Expected rows come from the renderer, never from the parser.
import fc from 'fast-check';

import {
  buildSystemPrompt,
  buildSystemPromptSections,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { parseSystemPrompt } from './parser.js';
import type { ParsedPrompt, PromptSection } from './types.js';

function skill(name: string, description = `Use ${name} for tasks.`, hidden = false): Skill {
  return {
    name,
    description,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: {
      path: `/skills/${name}/SKILL.md`,
      source: 'local',
      scope: 'user',
      origin: 'top-level',
    },
    disableModelInvocation: hidden,
  };
}

/** Pi's prompt for these options, and its sections keyed by name. */
function render(input: BuildSystemPromptOptions): {
  prompt: string;
  sections: Record<string, string>;
} {
  const prompt = buildSystemPrompt(input);
  const sections = buildSystemPromptSections(input);
  expect(Object.values(sections).join('\n\n')).toBe(prompt);
  return { prompt, sections };
}

function sectionText(sections: Record<string, string>, name: string): string {
  const text = sections[name];
  if (text === undefined) {
    throw new Error(`Pi rendered no "${name}" section`);
  }
  return text;
}

/** A row's expected text: Pi's section with the "\n\n" separator the row owns. */
function rowText(sections: Record<string, string>, name: string): string {
  return `\n\n${sectionText(sections, name)}`;
}

function findSection(result: ParsedPrompt, prefix: string): PromptSection | undefined {
  return result.sections.find((section) => section.label.startsWith(prefix));
}

function expectPartition(result: ParsedPrompt): void {
  expect(result.sections.reduce((sum, section) => sum + section.chars, 0)).toBe(result.totalChars);
  expect(result.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(
    result.totalTokens,
  );
}

const taggedInput: BuildSystemPromptOptions = {
  selectedTools: ['read', 'bash', 'edit', 'write'],
  toolSnippets: { read: 'Read file contents', bash: 'Execute bash commands' },
  appendSystemPrompt: '# Extra rules\n\n- Prefer small diffs.',
  cwd: '/repo',
  contextFiles: [
    {
      path: '/home/user/.pi/agent/AGENTS.md',
      content: '# Global\n\n- Read before editing.',
    },
    { path: '/repo/AGENTS.md', content: '# Project\n\n- Follow TDD.' },
  ],
  skills: [skill('alpha'), skill('beta')],
};

function parseTagged(input: BuildSystemPromptOptions): {
  result: ParsedPrompt;
  sections: Record<string, string>;
} {
  const { prompt, sections } = render(input);
  return { result: parseSystemPrompt(prompt, input), sections };
}

describe("parseSystemPrompt() on Pi's tagged prompt", () => {
  // Regression: the Context files row ran to the end of the prompt and
  // swallowed the <skills> block, so skills were counted twice.
  it('bounds Context files at </project_context> and measures skills once', () => {
    const { result, sections } = parseTagged(taggedInput);
    const context = findSection(result, 'Context files');
    const skills = findSection(result, 'Agent skills');

    expect(context?.content).toBe(rowText(sections, 'project_context'));
    expect(context?.children?.map((child) => child.label)).toStrictEqual([
      '/home/user/.pi/agent/AGENTS.md',
      '/repo/AGENTS.md',
      'Context wrapper / overhead',
    ]);
    expect(skills?.content).toBe(rowText(sections, 'skills'));
    expect(skills?.children?.map((child) => child.label)).toContain('alpha');
    expect(result.skills.map((entry) => entry.name)).toStrictEqual(['alpha', 'beta']);
    expect(result.skillsCatalogPresent).toBeTruthy();
    expectPartition(result);
  });

  // The <cwd> section is the tagged prompt's metadata; Pi renders no date or
  // time in it, so the label names only the cwd (review finding Fable F2).
  it('measures the <cwd> section as Metadata [cwd]', () => {
    const { result, sections } = parseTagged(taggedInput);
    const metadata = findSection(result, 'Metadata');

    expect(metadata?.label).toBe('Metadata [cwd]');
    expect(metadata?.content).toBe(rowText(sections, 'cwd'));
  });

  // User decision: a tagged section after <cwd> is one row named by its tag;
  // it is not a runtime rewrite and stays out of the System prompt row.
  it('gives a tagged section appended after <cwd> its own row', () => {
    const { prompt, sections } = render(taggedInput);
    const appended =
      '\n\n<agent_skills>\nRelative paths resolve from the skill directory.\n</agent_skills>';
    const result = parseSystemPrompt(prompt + appended, taggedInput);

    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expect(findSection(result, 'Extension section [agent_skills]')?.content).toBe(appended);
    expect(findSection(result, 'System prompt')?.content).not.toContain('agent_skills');
    expectPartition(result);
  });

  // Regression (review finding Opus F1): untagged text a rewrite appends after
  // </cwd> must not send the parser back to the untagged shape, where Context
  // files swallowed <skills> and the skills were counted twice.
  it.each([
    ['untagged prose', '\n\n## Plan mode\n\nDo not edit files.'],
    [
      'a block after a single newline',
      '\n<agent_skills>\nRelative paths resolve from the skill directory.\n</agent_skills>',
    ],
  ])('keeps every Pi row exact when a rewrite appends %s after <cwd>', (_kind, appended) => {
    const { prompt, sections } = render(taggedInput);
    const result = parseSystemPrompt(prompt + appended, taggedInput);

    expect(findSection(result, 'Context files')?.content).toBe(
      rowText(sections, 'project_context'),
    );
    expect(findSection(result, 'Agent skills')?.content).toBe(rowText(sections, 'skills'));
    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expect(findSection(result, 'System prompt')?.content?.endsWith(appended)).toBeTruthy();
    expect(result.skillsCatalogPresent).toBeTruthy();
    expectPartition(result);
  });

  // User decision: APPEND_SYSTEM.md (the <addendum> section) gets its own row.
  it('gives the APPEND_SYSTEM.md addendum its own row', () => {
    const { result, sections } = parseTagged(taggedInput);
    const system = findSection(result, 'System prompt');
    const extra = findSection(result, 'Extra system prompt');

    expect(extra?.label).toBe('Extra system prompt [APPEND_SYSTEM.md]');
    expect(extra?.content).toBe(rowText(sections, 'addendum'));
    expect(system?.content).toBe(
      ['preamble', 'tools', 'rules', 'docs']
        .map((name) => sectionText(sections, name))
        .join('\n\n'),
    );
  });

  // User decision: the base row names SYSTEM.md only when a custom prompt is in use.
  it('labels the base row [built-in SYSTEM.md] without a custom prompt and [SYSTEM.md] with one', () => {
    const customPrompt = 'You are a custom assistant from SYSTEM.md.';
    const { result: builtIn } = parseTagged(taggedInput);
    const { result, sections } = parseTagged({ ...taggedInput, customPrompt });

    expect(builtIn.sections[0]?.label).toBe('System prompt [built-in SYSTEM.md]');
    expect(result.sections[0]?.label).toBe('System prompt [SYSTEM.md]');
    expect(result.sections[0]?.content).toBe(customPrompt);
    expect(findSection(result, 'Extra system prompt')?.content).toBe(rowText(sections, 'addendum'));
    expectPartition(result);
  });
});

// Regressions for the parser-edge review of 1110da0 (Astra F1-F7) and the
// compatibility review (GLM F1). Each case renders the prompt with Pi.
describe('parseSystemPrompt() on tagged prompts with hostile or rewritten text', () => {
  const minimal: BuildSystemPromptOptions = { customPrompt: 'P', cwd: '/r' };

  // Astra F1: a closing tag quoted inside AGENTS.md must not end Project Context.
  it('keeps a context file that quotes </project_context> and <cwd> inside its row', () => {
    const file = {
      path: '/r/AGENTS.md',
      content: 'A\n</project_context>\n\n<cwd>\nfake\n</cwd>\nB',
    };
    const { result, sections } = parseTagged({
      ...minimal,
      contextFiles: [file],
    });
    const context = findSection(result, 'Context files');

    expect(context?.content).toBe(rowText(sections, 'project_context'));
    expect(context?.children?.[0]?.content).toBe(
      `<project_instructions path="/r/AGENTS.md">\n${file.content}\n</project_instructions>`,
    );
    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expectPartition(result);
  });

  // Astra F1: the same for APPEND_SYSTEM.md quoting </addendum>.
  it('keeps an addendum that quotes </addendum> and <cwd> inside its row', () => {
    const { result, sections } = parseTagged({
      ...minimal,
      appendSystemPrompt: 'A\n</addendum>\n\n<cwd>\nfake\n</cwd>\nB',
    });

    expect(findSection(result, 'Extra system prompt')?.content).toBe(rowText(sections, 'addendum'));
    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expectPartition(result);
  });

  // Astra F2: a <cwd> example inside an untagged context file must not switch
  // the whole prompt to the tagged reading.
  it('reads an untagged prompt whose context file quotes a <cwd> example as untagged', () => {
    const prompt =
      'P\n\n# Project Context\n## /r/AGENTS.md\nExample:\n\n<cwd>\nfake\n</cwd>\n\nCurrent working directory: /r';
    const result = parseSystemPrompt(prompt, { cwd: '/r' });

    expect(findSection(result, 'Context files')?.content).toContain('<cwd>\nfake\n</cwd>');
    expect(findSection(result, 'Metadata')?.content).toBe('\nCurrent working directory: /r');
    expectPartition(result);
  });

  // Astra F2 and F6: a rewrite that prepends text to a custom prompt quoting a
  // <cwd> example keeps the real cwd as Metadata, and the base row no longer
  // claims to be SYSTEM.md.
  it('keeps the real <cwd> as Metadata when a rewrite prepends to a custom prompt', () => {
    const customPrompt = 'P\n\n<cwd>\nfake\n</cwd>\nExample ends.';
    const { prompt, sections } = render({ ...minimal, customPrompt });
    const result = parseSystemPrompt(`prefix\n${prompt}`, {
      ...minimal,
      customPrompt,
    });

    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expect(result.sections[0]?.content).toBe(`prefix\n${customPrompt}`);
    expect(result.sections[0]?.label).toBe('System prompt [replaced by extension]');
    expectPartition(result);
  });

  // Astra F3 and owner decision on closure finding F10: Pi renders
  // systemPromptOptions.sections after <cwd>. An extension wrote that text, not
  // a file, so a Pi section name there is an extension row, not a Pi row.
  it('gives a project_context section rendered after <cwd> an extension row', () => {
    const input = { ...minimal, sections: { project_context: 'C' } };
    const { result, sections } = parseTagged(input);

    expect(result.sections[0]?.content).toBe('P');
    expect(findSection(result, 'Context files')).toBeUndefined();
    expect(findSection(result, 'Extension section [project_context]')?.content).toBe(
      rowText(sections, 'project_context'),
    );
    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expectPartition(result);
  });

  it('gives a skills section rendered after <cwd> an extension row, not the Agent skills row', () => {
    const catalog =
      '<available_skills>\n  <skill>\n    <name>s</name>\n    <description>D</description>\n    <location>/s/SKILL.md</location>\n  </skill>\n</available_skills>';
    const { result, sections } = parseTagged({
      ...minimal,
      sections: { skills: catalog },
    });

    expect(findSection(result, 'Agent skills')).toBeUndefined();
    expect(findSection(result, 'Extension section [skills]')?.content).toBe(
      rowText(sections, 'skills'),
    );
    expect(result.skills).toStrictEqual([]);
    expect(result.skillsCatalogPresent).toBeFalsy();
  });

  // GLM F1 and user decision: Pi's MCP extension adds <mcp_servers> during a
  // run; it is one row named by its tag, and a SYSTEM.md row keeps only the file.
  it.each([
    ['the built-in prompt', taggedInput],
    ['a SYSTEM.md prompt', { ...taggedInput, customPrompt: 'Custom SYSTEM.md prompt.' }],
  ])('gives <mcp_servers> its own row on %s', (_kind, base) => {
    const mcp = 'Server "docs" tools are available through codemode.';
    const { prompt, sections } = render({
      ...base,
      sections: { mcp_servers: mcp },
    });
    const { prompt: basePrompt } = render(base);
    // The report parses with Pi's base options, which lack the run's sections.
    const result = parseSystemPrompt(prompt, base);
    const expectedBase = parseSystemPrompt(basePrompt, base);

    expect(findSection(result, 'Extension section [mcp_servers]')?.content).toBe(
      rowText(sections, 'mcp_servers'),
    );
    expect(result.sections[0]).toStrictEqual(expectedBase.sections[0]);
    expectPartition(result);
  });

  it('names any other section after <cwd> by its tag', () => {
    const { result, sections } = parseTagged({
      ...minimal,
      sections: { reply_style: 'short' },
    });

    expect(findSection(result, 'Extension section [reply_style]')?.content).toBe(
      rowText(sections, 'reply_style'),
    );
  });

  // Astra F4: without the <cwd> footer, the intact addendum keeps its row.
  it('keeps the addendum row when a rewrite removed the <cwd> section', () => {
    const input = { ...minimal, appendSystemPrompt: 'A' };
    const { prompt, sections } = render(input);
    const result = parseSystemPrompt(prompt.slice(0, prompt.lastIndexOf('\n\n<cwd>')), input);

    expect(findSection(result, 'Extra system prompt')?.content).toBe(rowText(sections, 'addendum'));
    expectPartition(result);
  });

  // Astra F4: text the parser cannot place is still counted.
  it('counts a CRLF-rewritten prompt in full', () => {
    const input: BuildSystemPromptOptions = {
      ...minimal,
      appendSystemPrompt: 'X',
      contextFiles: [{ path: '/r/AGENTS.md', content: 'A' }],
      skills: [skill('s')],
    };
    const { prompt } = render(input);
    const result = parseSystemPrompt(prompt.replaceAll('\n', '\r\n'), input);

    expect(result.sections[0]?.content).toBe('P');
    expect(findSection(result, 'Unattributed prompt text')?.content).toBe(
      prompt.slice(1).replaceAll('\n', '\r\n'),
    );
    expectPartition(result);
  });

  // Astra F5: a whitespace-only suffix is measured, Metadata stays exact.
  it('counts a whitespace-only suffix after <cwd>', () => {
    const { prompt, sections } = render(minimal);
    const result = parseSystemPrompt(`${prompt}\n  `, minimal);

    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expectPartition(result);
  });

  // Astra F6: a prompt an extension replaced is not attributed to SYSTEM.md or Pi.
  it.each([
    ['with a custom prompt', minimal],
    ['without a custom prompt', { cwd: '/r' }],
  ])('labels a forced prompt as replaced by an extension (%s)', (_kind, input) => {
    const prompt = buildSystemPrompt({
      ...input,
      forceSystemPrompt: 'New prompt.',
    });
    const result = parseSystemPrompt(prompt, input);

    expect(result.sections.map((section) => section.label)).toStrictEqual([
      'System prompt [replaced by extension]',
    ]);
    expect(result.sections[0]?.content).toBe('New prompt.');
  });

  // Astra F7: a "## <path>" line inside a tagged context file is file content.
  it('gives a tagged context file one child even when it starts with its own path heading', () => {
    const file = {
      path: '/r/AGENTS.md',
      content: `## /r/AGENTS.md\n${'X'.repeat(100)}`,
    };
    const { result } = parseTagged({ ...minimal, contextFiles: [file] });
    const context = findSection(result, 'Context files');
    const children = context?.children ?? [];

    expect(children.filter((child) => child.label === '/r/AGENTS.md')).toHaveLength(1);
    expect(children.reduce((sum, child) => sum + child.chars, 0)).toBe(context?.chars);
  });

  // Rewrites that insert a tagged section before <cwd> get a row of their own.
  it('gives a tagged section a rewrite inserted before <cwd> its own row', () => {
    const { prompt, sections } = render(taggedInput);
    const inserted = '\n\n<reply_style>\nshort\n</reply_style>';
    const cwd = rowText(sections, 'cwd');
    const result = parseSystemPrompt(prompt.replace(cwd, inserted + cwd), taggedInput);

    expect(findSection(result, 'Extension section [reply_style]')?.content).toBe(inserted);
    expect(findSection(result, 'Metadata')?.content).toBe(cwd);
    expectPartition(result);
  });
});

// Regressions for the closure review of 4b265a3 (findings F8-F12). Each input
// is the reviewer's repro (probe.mts, partition.mts) or Pi's rendering of it.
describe('parseSystemPrompt() closure regressions', () => {
  const minimal: BuildSystemPromptOptions = { customPrompt: 'P', cwd: '/r' };

  function rows(result: ParsedPrompt): [string, string | undefined][] {
    return result.sections.map((section) => [section.label, section.content]);
  }

  // F8: an AGENTS.md example that quotes the real cwd is not Pi's <cwd>
  // section when a legacy footer follows it.
  it('keeps an untagged context file that quotes the real <cwd> in its row', () => {
    const prompt =
      'P\n\n# Project Context\n## /r/AGENTS.md\nExample:\n\n<cwd>\n/r\n</cwd>\n\nCurrent working directory: /r';
    const result = parseSystemPrompt(prompt, { cwd: '/r' });

    expect(findSection(result, 'Context files')?.content).toContain('<cwd>\n/r\n</cwd>');
    expect(findSection(result, 'Metadata')?.content).toBe('\nCurrent working directory: /r');
    expectPartition(result);
  });

  // F8: a run changed AGENTS.md to quote the addendum the run removed; the
  // quote inside the file is not the addendum, and the changed file gets no
  // edit path.
  it('does not take a quoted stale addendum inside a context file as the addendum', () => {
    const run = {
      ...minimal,
      contextFiles: [
        {
          path: '/r/AGENTS.md',
          content: 'quote:\n\n<addendum>\nA\n</addendum>\nend',
        },
      ],
    };
    const { prompt, sections } = render(run);
    const result = parseSystemPrompt(prompt, {
      ...minimal,
      appendSystemPrompt: 'A',
      contextFiles: [{ path: '/r/AGENTS.md', content: 'original' }],
    });

    expect(findSection(result, 'Extra system prompt')).toBeUndefined();
    expect(findSection(result, 'Context files')?.content).toBe(
      rowText(sections, 'project_context'),
    );
    expect(
      findSection(result, 'Context files')?.children?.some((child) => child.editPath),
    ).toBeFalsy();
    expect(findSection(result, 'Unattributed prompt text')).toBeUndefined();
    expectPartition(result);
  });

  // F9: a forced prompt that merely starts with the custom prompt is not SYSTEM.md.
  it('labels a forced prompt that shares a prefix with SYSTEM.md as replaced', () => {
    const prompt = buildSystemPrompt({
      ...minimal,
      forceSystemPrompt: 'Plan the trip.',
    });
    const result = parseSystemPrompt(prompt, minimal);

    expect(rows(result)).toStrictEqual([
      ['System prompt [replaced by extension]', 'Plan the trip.'],
    ]);
  });

  // F10 (owner decision): Pi's own names after <cwd> are extension rows, in prompt order.
  it('gives addendum and project_context sections after <cwd> extension rows after Metadata', () => {
    const { result, sections } = parseTagged({
      ...minimal,
      sections: {
        addendum: 'Not an APPEND_SYSTEM.md file.',
        project_context: 'Neither AGENTS nor CLAUDE.',
      },
    });

    expect(rows(result)).toStrictEqual([
      ['System prompt [SYSTEM.md]', 'P'],
      ['Metadata [cwd]', rowText(sections, 'cwd')],
      ['Extension section [addendum]', rowText(sections, 'addendum')],
      ['Extension section [project_context]', rowText(sections, 'project_context')],
    ]);
  });

  // F10: a section a rewrite inserts before <cwd> keeps its place in the row order.
  it('lists a section inserted before <cwd> before the Metadata row', () => {
    const { prompt, sections } = render({
      ...minimal,
      appendSystemPrompt: 'A',
    });
    const inserted = '\n\n<reply_style>\nshort\n</reply_style>';
    const cwd = rowText(sections, 'cwd');
    const result = parseSystemPrompt(prompt.replace(cwd, inserted + cwd), {
      ...minimal,
      appendSystemPrompt: 'A',
    });

    expect(result.sections.map((section) => section.label)).toStrictEqual([
      'System prompt [SYSTEM.md]',
      'Extra system prompt [APPEND_SYSTEM.md]',
      'Extension section [reply_style]',
      'Metadata [cwd]',
    ]);
  });

  // F11: a later section quoting an earlier section's close tag keeps both rows.
  it("keeps both rows when a later section quotes an earlier section's close tag", () => {
    const { result, sections } = parseTagged({
      ...minimal,
      sections: {
        note: 'short',
        guide: 'The previous section ends with:\n</note>\non its own line.',
      },
    });

    expect(rows(result)).toStrictEqual([
      ['System prompt [SYSTEM.md]', 'P'],
      ['Metadata [cwd]', rowText(sections, 'cwd')],
      ['Extension section [note]', rowText(sections, 'note')],
      ['Extension section [guide]', rowText(sections, 'guide')],
    ]);
  });

  // F11: when the text alone cannot decide where a section ends, the span is
  // Unattributed prompt text, never the SYSTEM.md row.
  it('counts a section whose end the text cannot decide as Unattributed', () => {
    const { result, sections } = parseTagged({
      ...minimal,
      sections: { x: 'a\n</x>\n\n<x>\nb' },
    });

    expect(rows(result)).toStrictEqual([
      ['System prompt [SYSTEM.md]', 'P'],
      ['Metadata [cwd]', rowText(sections, 'cwd')],
      ['Unattributed prompt text', rowText(sections, 'x')],
    ]);
    expectPartition(result);
  });

  // F12: legacy markers in the wrong order never give an inverted row or a negative count.
  it.each([
    [
      'a context heading after the footer',
      'P\nCurrent working directory: /r\n\n# Project Context\n## /r/AGENTS.md\nActual rules',
    ],
    [
      'a skills preamble before the context heading',
      'P\n\nThe following skills provide specialized instructions\n<available_skills>\n</available_skills>\n\n# Project Context\n## /r/AGENTS.md\nRules\nCurrent working directory: /r',
    ],
    [
      'a closing tag before the skills preamble',
      'P\n</available_skills>\n\nThe following skills provide specialized instructions\n<available_skills>\n</available_skills>\nCurrent working directory: /r',
    ],
  ])('reconciles %s with no negative row', (_kind, prompt) => {
    const result = parseSystemPrompt(prompt, { cwd: '/r' });

    for (const section of result.sections) {
      expect(section.tokens, section.label).toBeGreaterThanOrEqual(0);
      expect(section.chars, section.label).toBe(section.content?.length);
    }
    expectPartition(result);
  });
});

// Property (review finding Opus F2, extended for closure findings F8-F12): for
// any options Pi renders, including file contents and extension sections that
// quote Pi's own tags or each other's close tags, and rewrites around <cwd>,
// the rows partition the prompt, no count is negative, and every row holds
// exactly its Pi section. Expected rows come from Pi's renderer.
describe('parseSystemPrompt() on generated Pi prompts (property)', () => {
  const piece = fc.constantFrom(
    'a',
    'Rule.',
    ' ',
    '\n',
    '\n\n',
    '- item',
    '# H',
    '<x>',
    '</x>',
    '<rules>',
    '</rules>',
    '<skills>',
    '</skills>',
    '<project_context>',
    '</project_context>',
    '<project_instructions path="/repo/AGENTS.md">',
    '</project_instructions>',
    '<cwd>',
    '</cwd>',
    '<addendum>',
    '</addendum>',
    '/repo',
    'Current working directory: /x',
    'The following skills provide specialized instructions',
    '<available_skills>',
    '## /repo/AGENTS.md',
    '# Project Context',
  );
  const text = fc.array(piece, { maxLength: 12 }).map((pieces) => pieces.join(''));
  const benignText = fc
    .array(fc.constantFrom('a', 'Rule.', ' ', '\n', '- item'), {
      minLength: 1,
      maxLength: 6,
    })
    .map((pieces) => pieces.join(''));
  /** Section names an extension may append after <cwd>, Pi's own names included. */
  const extensionName = fc.constantFrom(
    'mcp_servers',
    'reply_style',
    'note',
    'guide',
    'project_context',
    'skills',
    'addendum',
  );
  /** Extension bodies that quote whole sections and other sections' close tags. */
  const hostileText = fc
    .array(
      fc.oneof(
        piece,
        extensionName.map((name) => `\n</${name}>\n`),
        extensionName.map((name) => `\n\n<${name}>\n`),
        fc.constantFrom('\n</cwd>\n\n<cwd>\n/repo\n</cwd>', '\n\n<cwd>\n/repo\n</cwd>\n'),
      ),
      { minLength: 1, maxLength: 8 },
    )
    .map((pieces) => pieces.join(''));

  const skillArb = fc
    .record({
      name: fc.constantFrom('alpha', 'beta', 'gamma'),
      description: text,
      hidden: fc.boolean(),
    })
    .map(({ name, description, hidden }) => skill(name, description || 'd', hidden));

  const inputArb: fc.Arbitrary<BuildSystemPromptOptions> = fc.record({
    customPrompt: fc.option(text, { nil: undefined }),
    appendSystemPrompt: fc.option(text, { nil: undefined }),
    selectedTools: fc.subarray(['read', 'bash', 'edit', 'write']),
    hiddenTools: fc.subarray(['read', 'bash']),
    toolSnippets: fc.constant({
      read: 'Read file contents',
      bash: 'Execute bash commands',
    }),
    promptGuidelines: fc.array(text, { maxLength: 2 }),
    cwd: fc.constantFrom('/repo', 'C:\\work\\repo', '/a b/c'),
    contextFiles: fc.uniqueArray(
      fc.record({
        path: fc.constantFrom('/home/u/.pi/agent/AGENTS.md', '/repo/AGENTS.md', '/repo/CLAUDE.md'),
        content: text,
      }),
      { selector: (file) => file.path, maxLength: 3 },
    ),
    skills: fc.uniqueArray(skillArb, {
      selector: (entry) => entry.name,
      maxLength: 3,
    }),
  });

  /** Untagged text a rewrite appends after <cwd>. */
  const untaggedRewriteArb = fc.option(
    fc.constantFrom(
      '\n\nUntagged prose a before_agent_start handler appended.',
      '\n\n## Plan mode\n\nDo not edit files.',
      '\n<agent_skills>\nRelative paths resolve from the skill directory.\n</agent_skills>',
      '\n  ',
    ),
    { nil: undefined },
  );

  const inserted = '\n\n<inserted_note>\nA note.\n</inserted_note>';

  /**
   * Render the options with extension sections, keeping only sections Pi
   * appends after <cwd> (a key Pi already renders is replaced in place, which
   * the report's base options cannot know), then apply the rewrites.
   */
  function renderCase(
    input: BuildSystemPromptOptions,
    extraSections: Record<string, string>,
    untaggedRewrite: string | undefined,
    insertBeforeCwd: boolean,
  ): { prompt: string; pi: Record<string, string>; appended: string[] } {
    const baseSections = buildSystemPromptSections(input);
    const sections = Object.fromEntries(
      Object.entries(extraSections).filter(
        ([name, content]) => baseSections[name] === undefined && content.length > 0,
      ),
    );
    const rendered = render({ ...input, sections });
    const cwd = rowText(rendered.sections, 'cwd');
    // Pi's own <cwd> section ends the text Pi renders before the appended sections.
    const appendedLength = Object.keys(sections)
      .map((name) => rowText(rendered.sections, name).length)
      .reduce((sum, length) => sum + length, 0);
    const cwdStart = rendered.prompt.length - appendedLength - cwd.length;
    const prompt =
      (insertBeforeCwd
        ? rendered.prompt.slice(0, cwdStart) + inserted + rendered.prompt.slice(cwdStart)
        : rendered.prompt) + (untaggedRewrite ?? '');
    return { prompt, pi: rendered.sections, appended: Object.keys(sections) };
  }

  /** Rows with the text Pi rendered for them, in prompt order (System prompt first). */
  function expectedRows(
    input: BuildSystemPromptOptions,
    pi: Record<string, string>,
    appended: readonly string[],
    untaggedRewrite: string | undefined,
    insertBeforeCwd: boolean,
  ): [string, string][] {
    const rows: [string, string][] = [
      [
        input.customPrompt ? 'System prompt [SYSTEM.md]' : 'System prompt [built-in SYSTEM.md]',
        ['preamble', 'tools', 'rules', 'docs']
          .map((name) => pi[name])
          .filter((part): part is string => part !== undefined)
          .join('\n\n') + (untaggedRewrite ?? ''),
      ],
    ];
    const optional = (label: string, name: string): void => {
      if (pi[name] !== undefined && !appended.includes(name)) {
        rows.push([label, rowText(pi, name)]);
      }
    };
    optional('Extra system prompt', 'addendum');
    optional('Context files', 'project_context');
    optional('Agent skills', 'skills');
    if (insertBeforeCwd) {
      rows.push(['Extension section [inserted_note]', inserted]);
    }
    rows.push(['Metadata [cwd]', rowText(pi, 'cwd')]);
    for (const name of appended) {
      rows.push([`Extension section [${name}]`, rowText(pi, name)]);
    }
    return rows;
  }

  /** Rows partition the prompt and no row or child has a negative or inconsistent count. */
  function expectSoundCounts(result: ParsedPrompt): void {
    expectPartition(result);
    for (const section of result.sections) {
      expect(section.chars).toBeGreaterThanOrEqual(0);
      expect(section.tokens).toBeGreaterThanOrEqual(0);
      expect(section.content?.length).toBe(section.chars);
      for (const child of section.children ?? []) {
        expect(child.chars).toBeGreaterThanOrEqual(0);
        if (child.content !== undefined) {
          expect(child.content.length).toBe(child.chars);
        }
      }
    }
  }

  /** A row label without its bracketed detail, for rows whose detail varies with the input. */
  function rowKind(label: string): string {
    return /^(?:Context files|Agent skills|Extra system prompt) \[/.test(label)
      ? label.replace(/ \[.*$/, '')
      : label;
  }

  it('partitions the prompt and gives each row exactly its Pi section, in prompt order', () => {
    fc.assert(
      fc.property(
        inputArb,
        fc.dictionary(extensionName, benignText, { maxKeys: 4 }),
        untaggedRewriteArb,
        fc.boolean(),
        (input, extraSections, untaggedRewrite, insertBeforeCwd) => {
          const { prompt, pi, appended } = renderCase(
            input,
            extraSections,
            untaggedRewrite,
            insertBeforeCwd,
          );
          // The report parses with Pi's base options, which carry no run sections.
          const result = parseSystemPrompt(prompt, input);

          expectSoundCounts(result);
          expect(
            result.sections.map((section) => [rowKind(section.label), section.content]),
          ).toStrictEqual(expectedRows(input, pi, appended, untaggedRewrite, insertBeforeCwd));
          expect(findSection(result, 'Extra system prompt')?.label).toBe(
            pi.addendum !== undefined && !appended.includes('addendum')
              ? 'Extra system prompt [APPEND_SYSTEM.md]'
              : undefined,
          );
          expect(result.skillsCatalogPresent).toBe(
            pi.skills !== undefined && !appended.includes('skills'),
          );

          // Context children do not overlap and, with the wrapper row, sum to the parent.
          const context = findSection(result, 'Context files');
          if (context) {
            const children = context.children ?? [];
            let cursor = 0;
            for (const child of children.filter((entry) => entry.editPath)) {
              const at = context.content?.indexOf(child.content ?? '', cursor) ?? -1;
              expect(at).toBeGreaterThanOrEqual(cursor);
              cursor = at + child.chars;
            }
            expect(children.reduce((sum, child) => sum + child.chars, 0)).toBe(context.chars);
            expect(children.reduce((sum, child) => sum + child.tokens, 0)).toBe(context.tokens);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  // Closure findings F10-F12: extension bodies that quote whole sections and
  // other sections' close tags. A row the parser names always holds exactly
  // its Pi text; a span whose end the text cannot decide is Unattributed,
  // never another row.
  it('never gives a row text that is not its Pi section when extension bodies quote tags', () => {
    fc.assert(
      fc.property(
        inputArb,
        fc.dictionary(extensionName, hostileText, { minKeys: 1, maxKeys: 4 }),
        untaggedRewriteArb,
        fc.boolean(),
        (input, extraSections, untaggedRewrite, insertBeforeCwd) => {
          const { prompt, pi, appended } = renderCase(
            input,
            extraSections,
            untaggedRewrite,
            insertBeforeCwd,
          );
          const result = parseSystemPrompt(prompt, input);
          const expected = expectedRows(input, pi, appended, untaggedRewrite, insertBeforeCwd);

          expectSoundCounts(result);
          const named = result.sections.filter(
            (section) => section.label !== 'Unattributed prompt text',
          );
          let cursor = 0;
          for (const section of named) {
            const match = expected.find(
              ([kind, content]) => rowKind(section.label) === kind && content === section.content,
            );
            expect(match, section.label).toBeDefined();
            if (section !== result.sections[0]) {
              const at = prompt.indexOf(section.content ?? '', cursor);
              expect(at, section.label).toBeGreaterThanOrEqual(cursor);
              cursor = at + section.chars;
            }
          }
          // Every expected row the parser did not name lies in the Unattributed row.
          const unattributed = findSection(result, 'Unattributed prompt text')?.content ?? '';
          for (const [kind, content] of expected.slice(1)) {
            if (!named.some((section) => section.content === content)) {
              expect(unattributed, kind).toContain(content);
            }
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  // Closure finding F9: a prompt an extension replaced, which may share a
  // prefix with SYSTEM.md, is attributed to SYSTEM.md only where the prompt
  // holds the whole file and a line break or the end follows it.
  it('labels a replaced prompt SYSTEM.md only with evidence for the end of the file', () => {
    fc.assert(
      fc.property(
        text.filter((value) => value.length > 0),
        fc.oneof(text, fc.constantFrom('lan the trip.', 'x', '\nmore', '\r\nmore')),
        fc.boolean(),
        (customPrompt, tail, sharePrefix) => {
          const forced = sharePrefix ? customPrompt + tail : tail;
          const input = { customPrompt, cwd: '/repo' };
          const prompt = buildSystemPrompt({
            ...input,
            forceSystemPrompt: forced,
          });
          const result = parseSystemPrompt(prompt, input);
          const system = result.sections[0];

          expectSoundCounts(result);
          if (system?.label === 'System prompt [SYSTEM.md]') {
            expect(system.content?.startsWith(customPrompt)).toBeTruthy();
            const next = prompt.slice(customPrompt.length);
            expect(
              next === '' || next.startsWith('\n') || next.startsWith('\r\n'),
              JSON.stringify(next),
            ).toBeTruthy();
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

// Closure finding F12: legacy (untagged) markers in any order. Every row is a
// non-overlapping span in prompt order, no count is negative, and rows sum to
// the prompt's characters and tokens.
describe('parseSystemPrompt() on untagged markers in any order', () => {
  const parts = [
    '\n\n# Project Context\n## /r/AGENTS.md\nR',
    '\n\nThe following skills provide specialized instructions',
    '\n<available_skills>\nx\n</available_skills>',
    '\nCurrent working directory: /r',
    '\n- Always read pi .md files',
    '\n</available_skills>',
    '\n\n<project_context>\nC\n</project_context>',
  ];

  function expectOrderedPartition(prompt: string, result: ParsedPrompt): void {
    expectPartition(result);
    let cursor = 0;
    for (const section of result.sections) {
      expect(section.chars).toBeGreaterThanOrEqual(0);
      expect(section.tokens).toBeGreaterThanOrEqual(0);
      expect(section.content?.length).toBe(section.chars);
      // The System prompt row also absorbs untagged rewrites; Unattributed merges gaps.
      if (
        section.label.startsWith('System prompt') ||
        section.label === 'Unattributed prompt text'
      ) {
        continue;
      }
      const at = prompt.indexOf(section.content ?? '', cursor);
      expect(at, section.label).toBeGreaterThanOrEqual(cursor);
      cursor = at + section.chars;
    }
  }

  // The reviewer's permutations.mts: every ordered subset of five markers.
  it('reconciles every ordered subset of five legacy markers', () => {
    const visit = (suffix: string, remaining: number[]): void => {
      const prompt = `P${suffix}`;
      expectOrderedPartition(prompt, parseSystemPrompt(prompt, { cwd: '/r', customPrompt: 'P' }));
      for (const index of remaining) {
        visit(
          suffix + (parts[index] ?? ''),
          remaining.filter((other) => other !== index),
        );
      }
    };
    visit('', [0, 1, 2, 3, 4]);
  });

  it('reconciles any sequence of legacy markers, with and without options', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...parts, '\nprose', 'P'), { maxLength: 9 }),
        fc.constantFrom(undefined, { cwd: '/r' }, { cwd: '/r', customPrompt: 'P' }),
        (pieces, options) => {
          const prompt = `P${pieces.join('')}`;
          expectOrderedPartition(prompt, parseSystemPrompt(prompt, options));
        },
      ),
      { numRuns: 500 },
    );
  });
});
