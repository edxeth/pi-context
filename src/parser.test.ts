import type { BuildSystemPromptOptions, Skill } from '@earendil-works/pi-coding-agent';

import {
  buildSystemPrompt,
  buildSystemPromptSections,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { ToolEnvelope } from './enums.js';
import {
  estimateTokens,
  parseSystemPrompt,
  buildToolDefinitionsSection,
  toolEnvelopeForModel,
  toolEnvelopeForProvider,
} from './parser.js';
import type { ParsedPrompt } from './parser.js';
import type { PromptSection } from './types.js';
import { getRequiredItem } from './utils.js';

describe('estimateTokens()', () => {
  it('returns 0 for empty string', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('returns real BPE token count for English text', () => {
    // "Read files before editing." is 5 tokens in o200k_base, but ceil(26/4) = 7
    const tokens = estimateTokens('Read files before editing.');
    expect(tokens).toBe(5);
  });

  it('returns real BPE token count for code', () => {
    const code = 'const x = 42;\nconsole.log(x);';
    const tokens = estimateTokens(code);
    expect(tokens).toBe(10);
  });
});

describe('parseSystemPrompt()', () => {
  const basePrompt = [
    'You are an expert coding assistant operating inside pi.',
    '',
    'Available tools:',
    '- read: Read file contents',
    '- bash: Execute bash commands',
    '',
    'Guidelines:',
    '- Be concise',
    '',
    'Pi documentation (read only when the user asks about pi itself):',
    '- Main documentation: /path/to/README.md',
    '- Always read pi .md files completely and follow links to related docs',
  ].join('\n');

  const agentsBlock = [
    '',
    '',
    '# Project Context',
    '',
    'Project-specific instructions and guidelines:',
    '',
    '## /home/user/.pi/agent/AGENTS.md',
    '',
    '# Global Agent Guidelines',
    '',
    '## Before Acting',
    '- Read files before editing.',
    '',
    '## /home/user/project/AGENTS.md',
    '',
    '# Project Rules',
    '',
    '- Follow TDD.',
  ].join('\n');

  const currentProjectContextBlock = [
    '',
    '',
    '<project_context>',
    '',
    'Project-specific instructions and guidelines:',
    '',
    '<project_instructions path="/home/user/.pi/agent/AGENTS.md">',
    '# Global Agent Guidelines',
    '',
    '## Before Acting',
    '- Read files before editing.',
    '</project_instructions>',
    '',
    '<project_instructions path="/home/user/project/AGENTS.md">',
    '# Project Rules',
    '',
    '- Follow TDD.',
    '</project_instructions>',
    '',
    '</project_context>',
  ].join('\n');

  const skillsPreamble = [
    '',
    '',
    'The following skills provide specialized instructions for specific tasks.',
    "Use the read tool to load a skill's file when the task matches its description.",
    'When a skill file references a relative path, resolve it against the skill directory.',
    '',
  ].join('\n');

  const skillsBlock = [
    '<available_skills>',
    '  <skill>',
    '    <name>brainstorming</name>',
    '    <description>Explore user intent before implementation.</description>',
    '    <location>/home/user/skills/brainstorming/SKILL.md</location>',
    '  </skill>',
    '  <skill>',
    '    <name>tdd</name>',
    '    <description>Test-driven development workflow.</description>',
    '    <location>/home/user/skills/tdd/SKILL.md</location>',
    '  </skill>',
    '</available_skills>',
  ].join('\n');

  const metadata =
    '\nCurrent date and time: Thursday, February 26, 2026\nCurrent working directory: /home/user/project';
  const currentMetadata =
    '\nCurrent date: 2026-05-15\nCurrent working directory: /home/user/project';
  const currentCwdMetadata = '\nCurrent working directory: /home/user/project';

  function sectionTokenSum(result: ParsedPrompt): number {
    return result.sections.reduce((sum, section) => sum + section.tokens, 0);
  }

  function childTokenSum(section?: { children?: { tokens: number }[] }): number {
    return section?.children?.reduce((sum, child) => sum + child.tokens, 0) ?? 0;
  }

  function pathChildLabels(section?: { children?: { label: string }[] }): string[] {
    return (
      section?.children?.map((child) => child.label).filter((label) => label.startsWith('/')) ?? []
    );
  }

  it('parses a full system prompt into sections', () => {
    const prompt = basePrompt + agentsBlock + skillsPreamble + skillsBlock + metadata;
    const result: ParsedPrompt = parseSystemPrompt(prompt);

    expect(result.totalChars).toBe(prompt.length);
    expect(result.totalTokens).toBeGreaterThan(0);
    expect(Number.isInteger(result.totalTokens)).toBeTruthy();

    const labels = result.sections.map((s) => s.label);
    expect(labels).toContain('System prompt [built-in]');
    expect(labels).toContain('Context files [AGENTS.md]');
  });

  it('parses a full system prompt with correct section labels', () => {
    const prompt = basePrompt + agentsBlock + skillsPreamble + skillsBlock + metadata;
    const result = parseSystemPrompt(prompt);

    const labels = result.sections.map((s) => s.label);
    expect(labels).toContain('Agent skills [2 total, 2 model-visible]');
    expect(labels).toContain('Metadata [date/time, cwd]');
  });

  it('parses the current pi date footer as metadata', () => {
    const prompt = basePrompt + agentsBlock + skillsPreamble + skillsBlock + currentMetadata;
    const result = parseSystemPrompt(prompt);

    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));
    expect(metadataSection?.content).toContain('Current date: 2026-05-15');
    expect(metadataSection?.content).toContain('Current working directory: /home/user/project');
  });

  it('parses the current pi cwd-only footer as metadata', () => {
    const prompt = basePrompt + agentsBlock + skillsPreamble + skillsBlock + currentCwdMetadata;
    const result = parseSystemPrompt(prompt);

    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));
    const skillsSection = result.sections.find((s) => s.label.startsWith('Agent skills'));

    expect(metadataSection?.content).toBe(currentCwdMetadata);
    expect(skillsSection?.content).not.toContain('Current working directory');
    expect(result.skillsCatalogPresent).toBeTruthy();
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('reports when the Pi prompt contains no skill catalog', () => {
    const prompt = basePrompt + agentsBlock + currentCwdMetadata;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'installed-but-not-in-prompt',
          description: 'Installed skill',
          filePath: '/skills/installed/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    expect(result.skills).toStrictEqual([]);
    expect(result.skillsCatalogPresent).toBeFalsy();
    expect(result.sections.map((section) => section.label)).not.toContain('Skills (0)');
  });

  it('does not include current pi metadata in the final AGENTS.md child', () => {
    const prompt = basePrompt + agentsBlock + currentMetadata;
    const result = parseSystemPrompt(prompt);

    const agentsSection = result.sections.find((s) => s.label.includes('AGENTS.md'));
    const lastChild = agentsSection?.children?.find(
      (child) => child.label === '/home/user/project/AGENTS.md',
    );

    expect(lastChild?.label).toBe('/home/user/project/AGENTS.md');
    expect(agentsSection?.content).not.toContain('Current date: 2026-05-15');
    expect(lastChild?.tokens).toBe(
      estimateTokens('## /home/user/project/AGENTS.md\n\n# Project Rules\n\n- Follow TDD.'),
    );
  });

  it('reconciles section tokens to the total prompt token count', () => {
    const prompt = basePrompt + agentsBlock + skillsPreamble + skillsBlock + currentMetadata;
    const result = parseSystemPrompt(prompt);

    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('bounds base prompt marker detection before project context', () => {
    const agentsWithPiLikeBullet = [
      '',
      '',
      '# Project Context',
      '',
      'Project-specific instructions and guidelines:',
      '',
      '## /home/user/project/AGENTS.md',
      '',
      '# Project Rules',
      '',
      '- Always read pi custom agent rule before acting.',
    ].join('\n');
    const prompt = basePrompt + agentsWithPiLikeBullet + currentMetadata;
    const result = parseSystemPrompt(prompt);
    const baseSection = result.sections.find((s) => s.label === 'System prompt [built-in]');

    expect(baseSection?.content).not.toContain('# Project Context');
    expect(baseSection?.content).not.toContain('custom agent rule');
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('reconciles context child rows to the context section total', () => {
    const prompt = basePrompt + agentsBlock + currentMetadata;
    const result = parseSystemPrompt(prompt);
    const contextSection = result.sections.find((s) => s.label.startsWith('Context files'));

    expect(contextSection).toBeDefined();
    expect(childTokenSum(contextSection)).toBe(contextSection?.tokens);
    expect(
      contextSection?.children?.some((child) => child.label.includes('overhead')),
    ).toBeTruthy();
  });

  it('parses AGENTS.md files into children', () => {
    const prompt = basePrompt + agentsBlock + metadata;
    const result = parseSystemPrompt(prompt);

    const agentsSection = result.sections.find((s) => s.label.includes('AGENTS.md'));
    expect(pathChildLabels(agentsSection)).toStrictEqual([
      '/home/user/.pi/agent/AGENTS.md',
      '/home/user/project/AGENTS.md',
    ]);
  });

  it('parses all pi context file names into children', () => {
    const contextWithAllPiFileNames = [
      '',
      '',
      '# Project Context',
      '',
      'Project-specific instructions and guidelines:',
      '',
      '## /home/user/global/AGENTS.MD',
      '',
      '# Uppercase Agents',
      '',
      '## /home/user/project/CLAUDE.md',
      '',
      '# Claude Rules',
      '',
      '## /home/user/project/nested/CLAUDE.MD',
      '',
      '# Uppercase Claude',
    ].join('\n');
    const prompt = basePrompt + contextWithAllPiFileNames + currentMetadata;
    const result = parseSystemPrompt(prompt);
    const contextSection = result.sections.find((s) => s.label.startsWith('Context files'));

    expect(pathChildLabels(contextSection)).toStrictEqual([
      '/home/user/global/AGENTS.MD',
      '/home/user/project/CLAUDE.md',
      '/home/user/project/nested/CLAUDE.MD',
    ]);
    expect(childTokenSum(contextSection)).toBe(contextSection?.tokens);
  });

  it('parses AGENTS.override.md into a context child', () => {
    const overrideContext = [
      '',
      '',
      '<project_context>',
      '',
      'Project-specific instructions and guidelines:',
      '',
      '<project_instructions path="/home/user/project/AGENTS.override.md">',
      '# Override Rules',
      '',
      '- Use the override.',
      '</project_instructions>',
      '',
      '</project_context>',
    ].join('\n');
    const prompt = basePrompt + overrideContext + currentCwdMetadata;
    const result = parseSystemPrompt(prompt);
    const contextSection = result.sections.find((s) => s.label.startsWith('Context files'));

    expect(pathChildLabels(contextSection)).toStrictEqual([
      '/home/user/project/AGENTS.override.md',
    ]);
    expect(childTokenSum(contextSection)).toBe(contextSection?.tokens);
  });

  it('parses current pi project_context instructions into context children', () => {
    const prompt = basePrompt + currentProjectContextBlock + currentMetadata;
    const result = parseSystemPrompt(prompt);
    const contextSection = result.sections.find((s) => s.label.startsWith('Context files'));

    expect(contextSection).toBeDefined();
    expect(pathChildLabels(contextSection)).toStrictEqual([
      '/home/user/.pi/agent/AGENTS.md',
      '/home/user/project/AGENTS.md',
    ]);
    expect(result.sections.map((section) => section.label)).not.toContain(
      'Extra system prompt [SYSTEM.md / APPEND_SYSTEM.md]',
    );
    expect(childTokenSum(contextSection)).toBe(contextSection?.tokens);
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('does not split AGENTS.md children on internal path-like markdown headings', () => {
    const agentsWithInternalPathHeading = [
      '',
      '',
      '# Project Context',
      '',
      'Project-specific instructions and guidelines:',
      '',
      '## /home/user/project/AGENTS.md',
      '',
      '# Project Rules',
      '',
      '## /not/a/file',
      'This is an internal markdown heading, not an AGENTS file separator.',
      '',
      '## /home/user/project/nested/AGENTS.md',
      '',
      '# Nested Rules',
    ].join('\n');
    const prompt = basePrompt + agentsWithInternalPathHeading + metadata;
    const result = parseSystemPrompt(prompt);

    const agentsSection = result.sections.find((s) => s.label.includes('AGENTS.md'));

    expect(pathChildLabels(agentsSection)).toStrictEqual([
      '/home/user/project/AGENTS.md',
      '/home/user/project/nested/AGENTS.md',
    ]);
    const firstPathChild = agentsSection?.children?.find(
      (child) => child.label === '/home/user/project/AGENTS.md',
    );
    expect(firstPathChild?.tokens).toBe(
      estimateTokens(
        [
          '## /home/user/project/AGENTS.md',
          '',
          '# Project Rules',
          '',
          '## /not/a/file',
          'This is an internal markdown heading, not an AGENTS file separator.',
          '',
        ].join('\n'),
      ),
    );
  });

  it('parses individual skills from XML', () => {
    const prompt = basePrompt + skillsPreamble + skillsBlock + metadata;
    const result = parseSystemPrompt(prompt);

    expect(result.skills).toHaveLength(2);
    expect(getRequiredItem(result.skills, 0).name).toBe('brainstorming');
    expect(getRequiredItem(result.skills, 1).name).toBe('tdd');
    expect(getRequiredItem(result.skills, 0).chars).toBeGreaterThan(0);
  });

  it('includes skill children in skills section', () => {
    const prompt = basePrompt + skillsPreamble + skillsBlock + metadata;
    const result = parseSystemPrompt(prompt);

    const skillsSection = result.sections.find((s) => s.label.startsWith('Agent skills'));
    expect(skillsSection?.children?.map((child) => child.label)).toStrictEqual(
      expect.arrayContaining(['brainstorming', 'tdd']),
    );
  });

  it('reconciles skill child rows to the skills section total', () => {
    const prompt = basePrompt + skillsPreamble + skillsBlock + metadata;
    const result = parseSystemPrompt(prompt);
    const skillsSection = result.sections.find((s) => s.label.startsWith('Agent skills'));

    expect(skillsSection).toBeDefined();
    expect(childTokenSum(skillsSection)).toBe(skillsSection?.tokens);
    expect(skillsSection?.children?.some((child) => child.label.includes('overhead'))).toBeTruthy();
  });

  it('handles a minimal prompt with no optional sections', () => {
    const prompt = `You are a helpful assistant.${metadata}`;
    const result = parseSystemPrompt(prompt);

    expect(result.sections.length).toBeGreaterThanOrEqual(1);
    expect(result.totalChars).toBe(prompt.length);
  });

  it('detects SYSTEM.md / APPEND_SYSTEM.md content between base and project context', () => {
    const appendContent = '\n\nCustom SYSTEM.md instructions here.\nMore custom content.';
    const prompt = basePrompt + appendContent + agentsBlock + metadata;
    const result = parseSystemPrompt(prompt);

    const systemMdSection = result.sections.find((s) => s.label.includes('SYSTEM.md'));
    expect(systemMdSection).toBeDefined();
    expect(systemMdSection?.chars).toBeGreaterThan(0);
  });

  it('populates content for every section', () => {
    const prompt = basePrompt + agentsBlock + skillsPreamble + skillsBlock + metadata;
    const result = parseSystemPrompt(prompt);

    for (const section of result.sections) {
      expect(section.content).toBeDefined();
      expect(section.content?.length).toBe(section.chars);
    }
  });

  it('populates content for SYSTEM.md gap section', () => {
    const appendContent = '\n\nCustom SYSTEM.md instructions here.\nMore custom content.';
    const prompt = basePrompt + appendContent + agentsBlock + metadata;
    const result = parseSystemPrompt(prompt);

    const systemMdSection = result.sections.find((s) => s.label.includes('SYSTEM.md'));
    expect(systemMdSection?.content).toBeDefined();
    expect(systemMdSection?.content?.length).toBe(systemMdSection?.chars);
  });

  it('reconciles section tokens when SYSTEM.md content is present', () => {
    const appendContent = '\n\nCustom SYSTEM.md instructions here.\nMore custom content.';
    const prompt = basePrompt + appendContent + agentsBlock + currentMetadata;
    const result = parseSystemPrompt(prompt);

    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('uses structured prompt options to separate SYSTEM.md and APPEND_SYSTEM.md', () => {
    const customPrompt = 'Custom SYSTEM.md instructions.';
    const appendSystemPrompt = 'Appended APPEND_SYSTEM.md instructions.';
    const prompt = `${customPrompt}\n\n${appendSystemPrompt}${currentCwdMetadata}`;
    const result = parseSystemPrompt(prompt, {
      customPrompt,
      appendSystemPrompt,
      cwd: '/home/user/project',
      contextFiles: [],
      skills: [],
    });

    const systemSection = result.sections.find((s) => s.label.startsWith('System prompt'));
    const appendSection = result.sections.find((s) => s.label.includes('APPEND_SYSTEM.md'));
    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));

    expect(systemSection?.content).toBe(customPrompt);
    expect(appendSection?.content).toBe(`\n\n${appendSystemPrompt}`);
    expect(metadataSection?.content).toBe(currentCwdMetadata);
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('does not mislabel a rewritten prompt when customPrompt no longer prefixes it', () => {
    const customPrompt = 'Custom SYSTEM.md content with a completely different length.';
    const rewrittenPrompt = 'Rewritten by a before_agent_start handler.' + currentCwdMetadata;
    const result = parseSystemPrompt(rewrittenPrompt, {
      customPrompt,
      cwd: '/home/user/project',
      contextFiles: [],
      skills: [],
    });

    const systemSection = result.sections.find((s) => s.label.startsWith('System prompt'));
    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));

    expect(systemSection?.content).toBe('Rewritten by a before_agent_start handler.');
    expect(metadataSection?.content).toBe(currentCwdMetadata);
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('keeps extension-added trailing content out of Metadata', () => {
    const trailing = [
      '',
      '<agent_skills>',
      '  <path_policy>',
      '    Relative file references resolve from the skill directory.',
      '  </path_policy>',
      '</agent_skills>',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt);

    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));
    const systemSection = result.sections.find((s) => s.label.startsWith('System prompt'));

    expect(metadataSection?.content).toBe(currentCwdMetadata);
    expect(metadataSection?.content).not.toContain('agent_skills');
    expect(systemSection?.content).toContain('<agent_skills>');
    expect(
      result.sections.some((s) => s.label.startsWith('Extension prompt additions')),
    ).toBeFalsy();
    expect(result.runtimePromptRewrites).toBeTruthy();
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('splits multiple trailing blocks and ignores footer markers inside them', () => {
    const trailing = [
      '',
      '<agent_skills>',
      '  Current working directory: /fake/inside-block',
      '</agent_skills>',
      '<skills_instructions>',
      'Second block content.',
      '</skills_instructions>',
      'Untagged trailing prose.',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt);

    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));
    const systemSection = result.sections.find((s) => s.label.startsWith('System prompt'));

    expect(metadataSection?.content).toBe(currentCwdMetadata);
    expect(systemSection?.content).toContain('<agent_skills>');
    expect(systemSection?.content).toContain('Current working directory: /fake/inside-block');
    expect(systemSection?.content).toContain('<skills_instructions>');
    expect(systemSection?.content).toContain('Untagged trailing prose.');
    expect(
      result.sections.some((s) => s.label.startsWith('Extension prompt additions')),
    ).toBeFalsy();
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('includes the full legacy two-line footer in Metadata before trailing content', () => {
    const trailing = '\n\n<block>\nTrailing legacy block.\n</block>';
    const prompt = basePrompt + currentMetadata + trailing;
    const result = parseSystemPrompt(prompt);

    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));
    const systemSection = result.sections.find((s) => s.label.startsWith('System prompt'));

    expect(metadataSection?.content).toBe(currentMetadata);
    expect(systemSection?.content).toContain('<block>');
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('does not emit a trailing section when nothing follows the footer', () => {
    const prompt = basePrompt + currentCwdMetadata;
    const result = parseSystemPrompt(prompt);

    expect(
      result.sections.some((s) => s.label.startsWith('Extension prompt additions')),
    ).toBeFalsy();
    expect(result.runtimePromptRewrites).toBeFalsy();
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('carves an injected skill catalog out of the rewrite region', () => {
    const trailing = [
      '',
      '<agent_skills>',
      '  <path_policy>',
      '    Relative file references resolve from the skill directory.',
      '  </path_policy>',
      '</agent_skills>',
      '',
      '<skills_instructions>',
      '### Available skills',
      '- alpha: Do alpha things (file: /home/user/skills/alpha/SKILL.md)',
      '- beta: Do beta things (file: /home/user/skills/beta/SKILL.md)',
      '</skills_instructions>',
      '',
      'Current shell: /usr/bin/zsh; follow its syntax',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'alpha',
          description: 'Do alpha things',
          filePath: '/home/user/skills/alpha/SKILL.md',
          disableModelInvocation: false,
        },
        {
          name: 'beta',
          description: 'Do beta things',
          filePath: '/home/user/skills/beta/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    const skillsSection = result.sections.find((s) => s.label.startsWith('Agent skills ['));
    const systemSection = result.sections.find((s) => s.label.startsWith('System prompt'));
    const metadataSection = result.sections.find((s) => s.label.startsWith('Metadata'));

    expect(skillsSection?.label).toBe('Agent skills [2 total, 2 model-visible]');
    expect(skillsSection?.children?.map((child) => child.label)).toContain('alpha');
    expect(skillsSection?.children?.map((child) => child.label)).toContain('beta');
    expect(skillsSection?.children?.[0]?.editPath).toBe('/home/user/skills/alpha/SKILL.md');
    expect(systemSection?.content).toContain('<agent_skills>');
    expect(systemSection?.content).toContain('Current shell: /usr/bin/zsh');
    expect(systemSection?.content).not.toContain('<skills_instructions>');
    expect(metadataSection?.content).toBe(currentCwdMetadata);
    expect(result.skills.map((skill) => skill.name)).toEqual(['alpha', 'beta']);
    expect(result.skillsCatalogPresent).toBeTruthy();
    expect(result.runtimePromptRewrites).toBeTruthy();
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('keeps prose skill blocks in the System prompt when no skill paths are referenced', () => {
    const trailing = [
      '',
      '<agent_skills>',
      '  <path_policy>',
      '    Relative file references resolve from the skill directory.',
      '  </path_policy>',
      '</agent_skills>',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'alpha',
          description: 'Do alpha things',
          filePath: '/home/user/skills/alpha/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    expect(result.sections.some((s) => s.label.startsWith('Agent skills ['))).toBeFalsy();
    expect(result.sections.find((s) => s.label.startsWith('System prompt'))?.content).toContain(
      '<agent_skills>',
    );
    expect(result.skills).toEqual([]);
    expect(result.skillsCatalogPresent).toBeFalsy();
    expect(result.runtimePromptRewrites).toBeTruthy();
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('absorbs injected catalogs without structured skill metadata', () => {
    const trailing = [
      '',
      '<skills_instructions>',
      '- alpha: Do alpha things (file: /home/user/skills/alpha/SKILL.md)',
      '</skills_instructions>',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt, { cwd: '/home/user/project' });

    expect(result.sections.some((s) => s.label.startsWith('Agent skills ['))).toBeFalsy();
    expect(result.sections.find((s) => s.label.startsWith('System prompt'))?.content).toContain(
      '<skills_instructions>',
    );
    expect(result.skillsCatalogPresent).toBeFalsy();
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('does not double-count a pi-format catalog injected after the footer', () => {
    const nativeFormatCatalog = [
      '',
      '',
      'The following skills provide specialized instructions for specific tasks.',
      "Use the read tool to load a skill's file when the task matches its description.",
      '',
      '<available_skills>',
      '  <skill>',
      '    <name>alpha</name>',
      '    <description>Alpha</description>',
      '    <location>/home/user/skills/alpha/SKILL.md</location>',
      '  </skill>',
      '</available_skills>',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + nativeFormatCatalog;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'alpha',
          description: 'Alpha',
          filePath: '/home/user/skills/alpha/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    const skillsSections = result.sections.filter((s) => s.label.startsWith('Agent skills ['));
    expect(skillsSections.length).toBe(1);
    expect(result.skills.map((skill) => skill.name)).toEqual(['alpha']);
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('consolidates a native catalog and an injected catalog into one section', () => {
    const nativeCatalog = [
      '',
      '',
      'The following skills provide specialized instructions for specific tasks.',
      "Use the read tool to load a skill's file when the task matches its description.",
      '',
      '<available_skills>',
      '  <skill>',
      '    <name>alpha</name>',
      '    <description>Alpha</description>',
      '    <location>/home/user/skills/alpha/SKILL.md</location>',
      '  </skill>',
      '</available_skills>',
    ].join('\n');
    const injectedCatalog = [
      '',
      '<skills_instructions>',
      '### Available skills',
      '- alpha: Alpha (file: /home/user/skills/alpha/SKILL.md)',
      '- beta: Beta (file: /home/user/skills/beta/SKILL.md)',
      '</skills_instructions>',
    ].join('\n');
    const prompt = basePrompt + agentsBlock + nativeCatalog + currentCwdMetadata + injectedCatalog;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'alpha',
          description: 'Alpha',
          filePath: '/home/user/skills/alpha/SKILL.md',
          disableModelInvocation: false,
        },
        {
          name: 'beta',
          description: 'Beta',
          filePath: '/home/user/skills/beta/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    const skillsSections = result.sections.filter((s) => s.label.startsWith('Agent skills ['));
    expect(skillsSections.length).toBe(1);
    expect(skillsSections[0]?.label).toBe('Agent skills [2 total, 2 model-visible]');
    expect(result.skills.map((skill) => skill.name).sort()).toEqual(['alpha', 'beta']);
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });

  it('attributes an entry line to the longest bounded skill path match', () => {
    const trailing = [
      '',
      '<skills_instructions>',
      '- x: X (file: /opt/skills/x/SKILL.md)',
      '</skills_instructions>',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'short',
          description: 'Short',
          filePath: '/skills/x/SKILL.md',
          disableModelInvocation: false,
        },
        {
          name: 'long',
          description: 'Long',
          filePath: '/opt/skills/x/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    const skillsSection = result.sections.find((s) => s.label.startsWith('Agent skills ['));
    expect(skillsSection?.children?.[0]?.editPath).toBe('/opt/skills/x/SKILL.md');
    expect(result.skills[0]?.name).toBe('long');
  });

  it('attributes the full multiline entry span to its skill', () => {
    const multilineEntry = [
      '- simple-english: Write or rewrite technical text with the rules of ASD-STE100 Simplified',
      'Technical English so it is clear, unambiguous, and free of AI slop. Use for',
      'documentation, READMEs, runbooks, procedures, error messages, release notes,',
      'incident reports, and API guides.',
      ' (file: /home/user/skills/simple-english/SKILL.md)',
    ].join('\n');
    const trailing = [
      '',
      '<skills_instructions>',
      '### Available skills',
      multilineEntry,
      '</skills_instructions>',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'simple-english',
          description: 'Write or rewrite technical text.',
          filePath: '/home/user/skills/simple-english/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    const child = result.sections
      .find((s) => s.label.startsWith('Agent skills ['))
      ?.children?.find((childRow) => childRow.label === 'simple-english');
    expect(child?.tokens).toBe(estimateTokens(multilineEntry));
    expect(child?.content).toBe(multilineEntry);
  });

  it('keeps tagged prose that quotes a skill path in the System prompt row', () => {
    const trailing = [
      '',
      '<policy>',
      'Only edit /home/user/skills/alpha/SKILL.md after explicit approval.',
      '</policy>',
    ].join('\n');
    const prompt = basePrompt + currentCwdMetadata + trailing;
    const result = parseSystemPrompt(prompt, {
      cwd: '/home/user/project',
      skills: [
        {
          name: 'alpha',
          description: 'Alpha',
          filePath: '/home/user/skills/alpha/SKILL.md',
          disableModelInvocation: false,
        },
      ],
    });

    expect(result.sections.some((s) => s.label.startsWith('Agent skills ['))).toBeFalsy();
    expect(result.sections.find((s) => s.label.startsWith('System prompt'))?.content).toContain(
      '<policy>',
    );
    expect(result.skills).toEqual([]);
    expect(sectionTokenSum(result)).toBe(result.totalTokens);
  });
});

function toolPayload(tool: { name: string; description: string; parameters: unknown }) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

describe("parseSystemPrompt() on Pi's tagged prompt", () => {
  // Expected spans come from the pinned Pi renderer: buildSystemPrompt joins
  // buildSystemPromptSections with "\n\n", each section after the preamble
  // wrapped in its own tag. A row owns the separator before its section.
  const skill = (name: string): Skill => ({
    name,
    description: `Use ${name} for tasks.`,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: {
      path: `/skills/${name}/SKILL.md`,
      source: 'local',
      scope: 'user',
      origin: 'top-level',
    },
    disableModelInvocation: false,
  });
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

  function parseTagged(input: BuildSystemPromptOptions): {
    result: ParsedPrompt;
    sections: Record<string, string>;
  } {
    const { prompt, sections } = render(input);
    return { result: parseSystemPrompt(prompt, input), sections };
  }

  function findSection(result: ParsedPrompt, prefix: string): PromptSection | undefined {
    return result.sections.find((section) => section.label.startsWith(prefix));
  }

  // Regression: the Context files row ran to the end of the prompt and
  // swallowed the <skills> block, so skills were counted twice.
  it('bounds Context files at </project_context> and measures skills once', () => {
    const { result, sections } = parseTagged(taggedInput);
    const context = findSection(result, 'Context files');
    const skills = findSection(result, 'Agent skills');

    expect(context?.content).toBe(`\n\n${sectionText(sections, 'project_context')}`);
    expect(context?.children?.map((child) => child.label)).toStrictEqual([
      '/home/user/.pi/agent/AGENTS.md',
      '/repo/AGENTS.md',
      'Context wrapper / overhead',
    ]);
    expect(skills?.content).toBe(`\n\n${sectionText(sections, 'skills')}`);
    expect(skills?.children?.map((child) => child.label)).toContain('alpha');
    expect(result.skills.map((entry) => entry.name)).toStrictEqual(['alpha', 'beta']);
    expect(result.skillsCatalogPresent).toBeTruthy();
    expect(result.sections.reduce((sum, section) => sum + section.chars, 0)).toBe(
      result.totalChars,
    );
    expect(result.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(
      result.totalTokens,
    );
  });

  // The <cwd> section is the tagged prompt's metadata footer.
  it('measures the <cwd> section as Metadata', () => {
    const { result, sections } = parseTagged(taggedInput);

    expect(findSection(result, 'Metadata')?.content).toBe(`\n\n${sectionText(sections, 'cwd')}`);
    expect(result.runtimePromptRewrites).toBeFalsy();
  });

  // Text a runtime rewrite appends after <cwd> stays out of Metadata and still counts once.
  it('folds text appended after <cwd> into the System prompt row', () => {
    const { prompt, sections } = render(taggedInput);
    const appended =
      '\n\n<agent_skills>\nRelative paths resolve from the skill directory.\n</agent_skills>';
    const result = parseSystemPrompt(prompt + appended, taggedInput);

    expect(findSection(result, 'Metadata')?.content).toBe(`\n\n${sectionText(sections, 'cwd')}`);
    expect(findSection(result, 'System prompt')?.content?.endsWith(appended)).toBeTruthy();
    expect(result.runtimePromptRewrites).toBeTruthy();
    expect(result.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(
      result.totalTokens,
    );
  });

  // User decision: APPEND_SYSTEM.md (the <addendum> section) gets its own row.
  it('gives the APPEND_SYSTEM.md addendum its own row', () => {
    const { result, sections } = parseTagged(taggedInput);
    const system = findSection(result, 'System prompt');
    const extra = findSection(result, 'Extra system prompt');

    expect(extra?.label).toBe('Extra system prompt [APPEND_SYSTEM.md]');
    expect(extra?.content).toBe(`\n\n${sectionText(sections, 'addendum')}`);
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
    expect(findSection(result, 'Extra system prompt')?.content).toBe(
      `\n\n${sectionText(sections, 'addendum')}`,
    );
    expect(result.sections.reduce((sum, section) => sum + section.tokens, 0)).toBe(
      result.totalTokens,
    );
  });
});

describe('toolEnvelopeForModel()', () => {
  it('maps non-OpenAI pi model APIs to API-specific tool envelopes', () => {
    expect(toolEnvelopeForModel('anthropic-messages', 'openrouter')).toBe(ToolEnvelope.ANTHROPIC);
    expect(toolEnvelopeForModel('bedrock-converse-stream', 'amazon-bedrock')).toBe(
      ToolEnvelope.BEDROCK,
    );
    expect(toolEnvelopeForModel('google-generative-ai', 'openrouter')).toBe(ToolEnvelope.GOOGLE);
    expect(toolEnvelopeForModel('google-vertex', 'google-vertex')).toBe(ToolEnvelope.GOOGLE);
    expect(toolEnvelopeForModel('mistral-conversations', 'openrouter')).toBe(ToolEnvelope.MISTRAL);
  });

  it('maps OpenAI-family pi model APIs to their API-specific envelopes', () => {
    expect(toolEnvelopeForModel('openai-completions', 'openrouter')).toBe(
      ToolEnvelope.OPEN_AI_CHAT,
    );
    expect(toolEnvelopeForModel('openai-responses', 'openrouter')).toBe(
      ToolEnvelope.OPEN_AI_RESPONSES,
    );
    expect(toolEnvelopeForModel('azure-openai-responses', 'azure')).toBe(
      ToolEnvelope.OPEN_AI_RESPONSES,
    );
    expect(toolEnvelopeForModel('openai-codex-responses', 'openai-codex')).toBe(
      ToolEnvelope.OPEN_AI_RESPONSES,
    );
  });

  it('falls back to provider hints for custom APIs', () => {
    expect(toolEnvelopeForModel('custom-anthropic-api', 'anthropic')).toBe(ToolEnvelope.ANTHROPIC);
    expect(toolEnvelopeForProvider('mistral')).toBe(ToolEnvelope.MISTRAL);
  });
});

describe('buildToolDefinitionsSection()', () => {
  it('returns null for empty tools array', () => {
    const result = buildToolDefinitionsSection([]);
    expect(result).toBeNull();
  });

  it('counts only active tools while exposing active and total counts in the label', () => {
    const tools = [
      {
        name: 'read',
        description: 'Read files',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'bash',
        description: 'Run commands',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'write',
        description: 'Write files',
        parameters: { type: 'object', properties: {} },
      },
    ];

    const section = buildToolDefinitionsSection(tools, ['read', 'write']);

    expect(section).not.toBeNull();
    expect(section?.label).toBe('Tools [3 total, 2 active]');
    expect(section?.children?.map((child) => child.label)).toStrictEqual(
      expect.arrayContaining(['read', 'write', 'Tool envelope overhead']),
    );

    expect(section?.tokens).toBe(
      estimateTokens(
        JSON.stringify([
          toolPayload(getRequiredItem(tools, 0)),
          toolPayload(getRequiredItem(tools, 2)),
        ]),
      ),
    );
  });

  it('preserves inactive tool costs as counterfactual data without counting them', () => {
    const tools = [
      {
        name: 'read',
        description: 'Read files',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'bash',
        description: 'Run commands with arguments',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
      },
    ];

    const section = buildToolDefinitionsSection(tools, ['read']);
    const activeContent = JSON.stringify(toolPayload(getRequiredItem(tools, 0)), null, 2);
    const inactiveContent = JSON.stringify(toolPayload(getRequiredItem(tools, 1)), null, 2);
    const activePayload = JSON.stringify(toolPayload(getRequiredItem(tools, 0)));
    const activeEnvelope = JSON.stringify([toolPayload(getRequiredItem(tools, 0))]);
    const inactivePayload = JSON.stringify(toolPayload(getRequiredItem(tools, 1)));

    expect(section).toMatchObject({
      chars: JSON.stringify([toolPayload(getRequiredItem(tools, 0))], null, 2).length,
      tokens: estimateTokens(activeEnvelope),
      tools: {
        active: [
          {
            name: 'read',
            chars: activeContent.length,
            tokens: estimateTokens(activePayload),
            content: activeContent,
          },
        ],
        inactive: [
          {
            name: 'bash',
            chars: inactiveContent.length,
            tokens: estimateTokens(inactivePayload),
            content: inactiveContent,
          },
        ],
      },
    });
  });

  it('counts only the compact LLM-visible tool schema payload', () => {
    const tool = {
      name: 'read',
      description: 'Read files',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      sourceInfo: {
        path: '/home/user/.pi/agent/extensions/example/index.ts',
        source: 'npm:example-extension',
        scope: 'user',
        origin: 'package',
        baseDir: '/home/user/.pi/agent/extensions/example',
      },
    };

    const section = buildToolDefinitionsSection([tool]);
    const llmVisiblePayload = toolPayload(tool);
    const prettyContent = JSON.stringify(llmVisiblePayload, null, 2);

    expect(getRequiredItem(section?.children ?? [], 0).content).toBe(prettyContent);
    expect(getRequiredItem(section?.children ?? [], 0).content).not.toContain('sourceInfo');
    expect(getRequiredItem(section?.children ?? [], 0).tokens).toBe(
      estimateTokens(JSON.stringify(llmVisiblePayload)),
    );
    expect(section?.tokens).toBe(estimateTokens(JSON.stringify([llmVisiblePayload])));
  });

  it('counts a provider-specific active tool envelope when requested', () => {
    const tools = [
      {
        name: 'lookup',
        description: 'Lookup a value',
        parameters: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        },
      },
    ];

    const section = buildToolDefinitionsSection(tools, undefined, ToolEnvelope.OPEN_AI_RESPONSES);
    const openAiResponsesEnvelope = [
      {
        type: 'function',
        name: 'lookup',
        description: 'Lookup a value',
        parameters: getRequiredItem(tools, 0).parameters,
        strict: false,
      },
    ];

    expect(section?.tokens).toBe(estimateTokens(JSON.stringify(openAiResponsesEnvelope)));
  });

  // Pi's Anthropic input_schema keeps additionalProperties (since 1.6.0) and shared definitions.
  it('keeps additionalProperties and $defs in the Anthropic input schema', () => {
    const tools = [
      {
        name: 'lookup',
        description: 'Lookup a value',
        parameters: {
          type: 'object',
          properties: { q: { $ref: '#/$defs/query' } },
          required: ['q'],
          additionalProperties: false,
          $defs: { query: { type: 'string' } },
        },
      },
    ];

    const section = buildToolDefinitionsSection(tools, undefined, ToolEnvelope.ANTHROPIC);
    const anthropicEnvelope = [
      {
        name: 'lookup',
        description: 'Lookup a value',
        input_schema: {
          type: 'object',
          properties: { q: { $ref: '#/$defs/query' } },
          required: ['q'],
          additionalProperties: false,
          $defs: { query: { type: 'string' } },
        },
      },
    ];

    expect(section?.tokens).toBe(estimateTokens(JSON.stringify(anthropicEnvelope)));
  });

  it("matches Bedrock's default tool config without an explicit tool choice", () => {
    const tools = [
      {
        name: 'lookup',
        description: 'Lookup a value',
        parameters: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        },
      },
    ];

    const section = buildToolDefinitionsSection(tools, undefined, ToolEnvelope.BEDROCK);
    const bedrockEnvelope = {
      tools: [
        {
          toolSpec: {
            name: 'lookup',
            description: 'Lookup a value',
            inputSchema: { json: getRequiredItem(tools, 0).parameters },
          },
        },
      ],
    };

    expect(section?.tokens).toBe(estimateTokens(JSON.stringify(bedrockEnvelope)));
  });

  it('counts tool children with the selected per-tool envelope', () => {
    const tools = [
      { name: 'a', description: 'Tool A', parameters: { type: 'object' } },
      {
        name: 'b',
        description: 'Tool B',
        parameters: { type: 'object', properties: { x: { type: 'number' } } },
      },
    ];

    const section = buildToolDefinitionsSection(tools, undefined, ToolEnvelope.OPEN_AI_CHAT);
    const openAiChatEnvelopeForOne = (tool: (typeof tools)[number]) => [
      {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          strict: false,
        },
      },
    ];

    const toolChildren = section?.children?.filter((child) => ['a', 'b'].includes(child.label));
    const openAiChatChildPayload = (tool: (typeof tools)[number]) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: false,
      },
    });

    expect(toolChildren?.map((child) => child.tokens)).toStrictEqual(
      tools.map((tool) => estimateTokens(JSON.stringify(openAiChatChildPayload(tool)))),
    );
    expect(getRequiredItem(toolChildren ?? [], 0).content).toBe(
      JSON.stringify(openAiChatChildPayload(getRequiredItem(tools, 0)), null, 2),
    );
    expect(
      section?.children?.some((child) => child.label === 'Tool envelope overhead'),
    ).toBeTruthy();
    expect(section?.tokens).toBe(
      estimateTokens(
        JSON.stringify([
          ...openAiChatEnvelopeForOne(getRequiredItem(tools, 0)),
          ...openAiChatEnvelopeForOne(getRequiredItem(tools, 1)),
        ]),
      ),
    );
  });

  it('creates a section with correct label and children count', () => {
    const tools = [
      {
        name: 'read',
        description: 'Read files',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'bash',
        description: 'Run commands',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' } },
        },
      },
    ];
    const section = buildToolDefinitionsSection(tools);
    expect(section).not.toBeNull();
    expect(section?.label).toContain('Tools');
    expect(section?.label).toContain('2');
    expect(section?.children?.map((child) => child.label)).toStrictEqual(
      expect.arrayContaining(['read', 'bash']),
    );
  });

  it('labels children by tool name', () => {
    const tools = [
      {
        name: 'read',
        description: 'Read files',
        parameters: { type: 'object' },
      },
      {
        name: 'bash',
        description: 'Run commands',
        parameters: { type: 'object' },
      },
    ];
    const section = buildToolDefinitionsSection(tools);
    expect(getRequiredItem(section?.children ?? [], 0).label).toBe('read');
    expect(getRequiredItem(section?.children ?? [], 1).label).toBe('bash');
  });

  it('counts tokens for each tool based on JSON serialization', () => {
    const tools = [
      {
        name: 'my_tool',
        description: 'Does something useful',
        parameters: {
          type: 'object',
          properties: { input: { type: 'string' } },
        },
      },
    ];
    const section = buildToolDefinitionsSection(tools);
    expect(section).not.toBeNull();
    expect(section?.tokens).toBeGreaterThan(0);
    expect(getRequiredItem(section?.children ?? [], 0).tokens).toBeGreaterThan(0);
  });

  it('matches child token count to compact serialized JSON', () => {
    const tool = {
      name: 'my_tool',
      description: 'Does something useful',
      parameters: { type: 'object', properties: { input: { type: 'string' } } },
    };
    const section = buildToolDefinitionsSection([tool]);
    const serialized = JSON.stringify(toolPayload(tool));
    expect(getRequiredItem(section?.children ?? [], 0).tokens).toBe(estimateTokens(serialized));
  });

  it('counts section tokens from the compact serialized tool array', () => {
    const tools = [
      { name: 'a', description: 'Tool A', parameters: { type: 'object' } },
      {
        name: 'b',
        description: 'Tool B with more text',
        parameters: { type: 'object', properties: { x: { type: 'number' } } },
      },
    ];
    const section = buildToolDefinitionsSection(tools);
    expect(section).not.toBeNull();
    expect(section?.children?.map((child) => child.label)).toStrictEqual(
      expect.arrayContaining(['a', 'b']),
    );
    expect(section?.tokens).toBe(estimateTokens(JSON.stringify(tools.map(toolPayload))));
  });

  it('reconciles active tool children and envelope overhead to the section total', () => {
    const tools = [
      { name: 'a', description: 'Tool A', parameters: { type: 'object' } },
      {
        name: 'b',
        description: 'Tool B with more text',
        parameters: { type: 'object', properties: { x: { type: 'number' } } },
      },
    ];

    for (const envelope of Object.values(ToolEnvelope)) {
      const section = buildToolDefinitionsSection(tools, undefined, envelope);
      const childSum = section?.children?.reduce((sum, child) => sum + child.tokens, 0);

      expect(childSum).toBe(section?.tokens);
      expect(section?.children?.some((child) => child.label.includes('overhead'))).toBeTruthy();
    }
  });
});
