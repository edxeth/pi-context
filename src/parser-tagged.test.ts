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
    { path: '/home/user/.pi/agent/AGENTS.md', content: '# Global\n\n- Read before editing.' },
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
    expect(result.runtimePromptRewrites).toBeFalsy();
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
    expect(result.runtimePromptRewrites).toBeFalsy();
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
    expect(result.runtimePromptRewrites).toBeTruthy();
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
  it('labels the base row [built-in] without a custom prompt and [SYSTEM.md] with one', () => {
    const customPrompt = 'You are a custom assistant from SYSTEM.md.';
    const { result: builtIn } = parseTagged(taggedInput);
    const { result, sections } = parseTagged({ ...taggedInput, customPrompt });

    expect(builtIn.sections[0]?.label).toBe('System prompt [built-in]');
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
    const { result, sections } = parseTagged({ ...minimal, contextFiles: [file] });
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
    const result = parseSystemPrompt(`prefix\n${prompt}`, { ...minimal, customPrompt });

    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expect(result.sections[0]?.content).toBe(`prefix\n${customPrompt}`);
    expect(result.sections[0]?.label).toBe('System prompt [replaced by extension]');
    expectPartition(result);
  });

  // Astra F3: Pi renders systemPromptOptions.sections after <cwd>; a Pi row
  // name there gets its Pi row, and none of them is a runtime rewrite.
  it('gives a project_context section rendered after <cwd> the Context files row', () => {
    const input = { ...minimal, sections: { project_context: 'C' } };
    const { result, sections } = parseTagged(input);

    expect(result.sections[0]?.content).toBe('P');
    expect(findSection(result, 'Context files')?.content).toBe(
      rowText(sections, 'project_context'),
    );
    expect(findSection(result, 'Metadata')?.content).toBe(rowText(sections, 'cwd'));
    expect(result.runtimePromptRewrites).toBeFalsy();
    expectPartition(result);
  });

  it('parses a skills section rendered after <cwd> as the Agent skills row', () => {
    const catalog =
      '<available_skills>\n  <skill>\n    <name>s</name>\n    <description>D</description>\n    <location>/s/SKILL.md</location>\n  </skill>\n</available_skills>';
    const { result, sections } = parseTagged({ ...minimal, sections: { skills: catalog } });

    expect(findSection(result, 'Agent skills')?.content).toBe(rowText(sections, 'skills'));
    expect(result.skills.map((entry) => entry.name)).toStrictEqual(['s']);
    expect(result.skillsCatalogPresent).toBeTruthy();
    expect(result.runtimePromptRewrites).toBeFalsy();
  });

  // GLM F1 and user decision: Pi's MCP extension adds <mcp_servers> during a
  // run; it is one row named by its tag, and a SYSTEM.md row keeps only the file.
  it.each([
    ['the built-in prompt', taggedInput],
    ['a SYSTEM.md prompt', { ...taggedInput, customPrompt: 'Custom SYSTEM.md prompt.' }],
  ])('gives <mcp_servers> its own row on %s', (_kind, base) => {
    const mcp = 'Server "docs" tools are available through codemode.';
    const { prompt, sections } = render({ ...base, sections: { mcp_servers: mcp } });
    const { prompt: basePrompt } = render(base);
    // The report parses with Pi's base options, which lack the run's sections.
    const result = parseSystemPrompt(prompt, base);
    const expectedBase = parseSystemPrompt(basePrompt, base);

    expect(findSection(result, 'Extension section [mcp_servers]')?.content).toBe(
      rowText(sections, 'mcp_servers'),
    );
    expect(result.sections[0]).toStrictEqual(expectedBase.sections[0]);
    expect(result.runtimePromptRewrites).toBeFalsy();
    expectPartition(result);
  });

  it('names any other section after <cwd> by its tag', () => {
    const { result, sections } = parseTagged({ ...minimal, sections: { reply_style: 'short' } });

    expect(findSection(result, 'Extension section [reply_style]')?.content).toBe(
      rowText(sections, 'reply_style'),
    );
    expect(result.runtimePromptRewrites).toBeFalsy();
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
    expect(result.runtimePromptRewrites).toBeFalsy();
    expectPartition(result);
  });

  // Astra F6: a prompt an extension replaced is not attributed to SYSTEM.md or Pi.
  it.each([
    ['with a custom prompt', minimal],
    ['without a custom prompt', { cwd: '/r' }],
  ])('labels a forced prompt as replaced by an extension (%s)', (_kind, input) => {
    const prompt = buildSystemPrompt({ ...input, forceSystemPrompt: 'New prompt.' });
    const result = parseSystemPrompt(prompt, input);

    expect(result.sections.map((section) => section.label)).toStrictEqual([
      'System prompt [replaced by extension]',
    ]);
    expect(result.sections[0]?.content).toBe('New prompt.');
  });

  // Astra F7: a "## <path>" line inside a tagged context file is file content.
  it('gives a tagged context file one child even when it starts with its own path heading', () => {
    const file = { path: '/r/AGENTS.md', content: `## /r/AGENTS.md\n${'X'.repeat(100)}` };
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

// Property (review finding Opus F2): for any options Pi renders, including file
// contents that quote Pi's own tags and rewrites around <cwd>, the rows
// partition the prompt and each row holds exactly Pi's section text.
// Precondition: a section rendered after <cwd> never quotes its own closing tag
// on a line of its own. The parser cannot tell where such a section ends from
// the text and declines it (the text joins the System prompt row).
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
    .array(fc.constantFrom('a', 'Rule.', ' ', '\n', '- item'), { minLength: 1, maxLength: 6 })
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
    toolSnippets: fc.constant({ read: 'Read file contents', bash: 'Execute bash commands' }),
    promptGuidelines: fc.array(text, { maxLength: 2 }),
    cwd: fc.constantFrom('/repo', 'C:\\work\\repo', '/a b/c'),
    contextFiles: fc.uniqueArray(
      fc.record({
        path: fc.constantFrom('/home/u/.pi/agent/AGENTS.md', '/repo/AGENTS.md', '/repo/CLAUDE.md'),
        content: text,
      }),
      { selector: (file) => file.path, maxLength: 3 },
    ),
    skills: fc.uniqueArray(skillArb, { selector: (entry) => entry.name, maxLength: 3 }),
  });

  /** Sections Pi renders after <cwd>; a Pi row name only where Pi has no such row yet. */
  const extraSectionsArb = fc.dictionary(
    fc.constantFrom('mcp_servers', 'reply_style', 'project_context', 'skills', 'addendum'),
    benignText,
    { maxKeys: 3 },
  );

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

  it('partitions the prompt and gives each row exactly its Pi section', () => {
    fc.assert(
      fc.property(
        inputArb,
        extraSectionsArb,
        untaggedRewriteArb,
        fc.boolean(),
        (input, extraSections, untaggedRewrite, insertBeforeCwd) => {
          const baseSections = buildSystemPromptSections(input);
          const sections = Object.fromEntries(
            Object.entries(extraSections).filter(([name]) => baseSections[name] === undefined),
          );
          const rendered = render({ ...input, sections });
          // A rewrite may also insert a tagged section before <cwd>.
          const inserted = '\n\n<inserted_note>\nA note.\n</inserted_note>';
          const cwd = rowText(rendered.sections, 'cwd');
          const cwdStart = rendered.prompt.lastIndexOf(cwd);
          const prompt =
            (insertBeforeCwd
              ? rendered.prompt.slice(0, cwdStart) + inserted + rendered.prompt.slice(cwdStart)
              : rendered.prompt) + (untaggedRewrite ?? '');
          // The report parses with Pi's base options, which carry no run sections.
          const result = parseSystemPrompt(prompt, input);
          const row = (prefix: string) => findSection(result, prefix)?.content;
          const pi = rendered.sections;
          const optional = (name: string) =>
            pi[name] === undefined ? undefined : rowText(pi, name);

          expectPartition(result);
          expect(row('System prompt')).toBe(
            ['preamble', 'tools', 'rules', 'docs']
              .map((name) => pi[name])
              .filter((part): part is string => part !== undefined)
              .join('\n\n') + (untaggedRewrite ?? ''),
          );
          expect(result.sections[0]?.label).toBe(
            input.customPrompt ? 'System prompt [SYSTEM.md]' : 'System prompt [built-in]',
          );
          expect(row('Extra system prompt')).toBe(optional('addendum'));
          expect(row('Context files')).toBe(optional('project_context'));
          expect(row('Agent skills')).toBe(optional('skills'));
          expect(row('Metadata')).toBe(cwd);
          for (const name of ['mcp_servers', 'reply_style']) {
            expect(row(`Extension section [${name}]`)).toBe(optional(name));
          }
          expect(row('Extension section [inserted_note]')).toBe(
            insertBeforeCwd ? inserted : undefined,
          );
          expect(row('Unattributed prompt text')).toBeUndefined();
          expect(result.skillsCatalogPresent).toBe(pi.skills !== undefined);
          expect(result.runtimePromptRewrites).toBe((untaggedRewrite ?? '').trim().length > 0);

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
});
