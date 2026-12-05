import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import fc from 'fast-check';

import { DisableMode } from './enums.js';
import { estimateTokens } from './parser.js';
import { parseFrontmatter, loadAllSkills, estimateSkillPromptTokens } from './skills.js';
import type { Settings, SkillInfo } from './types.js';

interface Layout {
  root: string;
  home: string;
  agentDir: string;
  project: string;
}

const layouts: string[] = [];
let previousHome: string | undefined;
let previousOffline: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousOffline = process.env.PI_OFFLINE;
  // Pi's resolver must never try to install a package in these tests.
  process.env.PI_OFFLINE = '1';
});

afterEach(() => {
  process.env.HOME = previousHome;
  if (previousOffline === undefined) {
    delete process.env.PI_OFFLINE;
  } else {
    process.env.PI_OFFLINE = previousOffline;
  }
  for (const root of layouts.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A temp HOME, agent dir and git project; HOME points at the temp home. */
function layout(): Layout {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-load-')));
  layouts.push(root);
  const home = path.join(root, 'home');
  const agentDir = path.join(home, '.pi', 'agent');
  const project = path.join(root, 'project');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  process.env.HOME = home;
  return { root, home, agentDir, project };
}

function writeSkill(dir: string, frontmatter: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'SKILL.md');
  fs.writeFileSync(filePath, `---\n${frontmatter}---\n`);
  return filePath;
}

function writeUserSettings(l: Layout, settings: Settings): void {
  fs.writeFileSync(path.join(l.agentDir, 'settings.json'), JSON.stringify(settings, null, 2));
}

async function discover(
  l: Layout,
  options: { projectTrusted?: boolean; skillInvocation?: ReadonlyMap<string, boolean> } = {},
): Promise<Map<string, SkillInfo>> {
  const { byName } = await loadAllSkills({
    agentDir: l.agentDir,
    cwd: l.project,
    projectTrusted: options.projectTrusted ?? true,
    ...(options.skillInvocation ? { skillInvocation: options.skillInvocation } : {}),
  });
  return byName;
}

// -- parseFrontmatter ---------------------------------------------------------

describe('parseFrontmatter()', () => {
  it('should extract name, description, and disableModelInvocation from valid frontmatter', () => {
    const content = [
      '---',
      'name: my-skill',
      'description: A useful skill',
      'disable-model-invocation: true',
      '---',
      '',
      '# My Skill',
      'Content here.',
    ].join('\n');

    const result = parseFrontmatter(content, 'fallback');

    expect(result.name).toBe('my-skill');
    expect(result.description).toBe('A useful skill');
    expect(result.disableModelInvocation).toBeTruthy();
  });

  it('should fall back to parent dir name when frontmatter has no name', () => {
    const content = ['---', 'description: Some skill', '---', '', '# Content'].join('\n');

    const result = parseFrontmatter(content, 'dir-name');

    expect(result.name).toBe('dir-name');
    expect(result.description).toBe('Some skill');
  });

  it('should return empty description when no frontmatter exists', () => {
    const content = '# Just a markdown file\nNo frontmatter here.';

    const result = parseFrontmatter(content, 'fallback');

    expect(result.name).toBe('fallback');
    expect(result.description).toBe('');
    expect(result.disableModelInvocation).toBeFalsy();
  });

  it('should handle malformed frontmatter (no closing ---)', () => {
    const content = '---\nname: broken\ndescription: oops';

    const result = parseFrontmatter(content, 'fallback');

    expect(result.name).toBe('fallback');
    expect(result.description).toBe('');
  });

  it('should default disableModelInvocation to false when not present', () => {
    const content = '---\nname: test\ndescription: desc\n---\n# Content';

    const result = parseFrontmatter(content, 'fallback');

    expect(result.disableModelInvocation).toBeFalsy();
  });

  it('should parse YAML multiline and quoted frontmatter like pi', () => {
    const content = [
      '---',
      'name: "yaml-skill"',
      'description: |',
      '  First line',
      '  Second line with: colon',
      'disable-model-invocation: true',
      '---',
      '# Content',
    ].join('\n');

    const result = parseFrontmatter(content, 'fallback');

    expect(result).toStrictEqual({
      name: 'yaml-skill',
      description: 'First line\nSecond line with: colon\n',
      disableModelInvocation: true,
    });
  });
});

// -- loadAllSkills ------------------------------------------------------------

describe('loadAllSkills()', () => {
  // Pi reads user skills from <agentDir>/skills and ~/.agents/skills; with
  // PI_CODING_AGENT_DIR set, ~/.pi/agent/skills is not a skill root.
  it('lists the agent dir Pi uses, not ~/.pi/agent/skills, when the agent dir is overridden', async () => {
    const l = layout();
    const agentDir = path.join(l.root, 'custom-agent');
    writeSkill(
      path.join(agentDir, 'skills', 'agent-dir-skill'),
      'name: agent-dir-skill\ndescription: d\n',
    );
    writeSkill(
      path.join(l.home, '.agents', 'skills', 'home-agents-skill'),
      'name: home-agents-skill\ndescription: d\n',
    );
    writeSkill(
      path.join(l.agentDir, 'skills', 'default-dir-skill'),
      'name: default-dir-skill\ndescription: d\n',
    );

    const byName = await discover({ ...l, agentDir });

    expect([...byName.keys()].toSorted()).toEqual(['agent-dir-skill', 'home-agents-skill']);
  });

  // Pi loads .pi/skills and ancestor .agents/skills only from a trusted project.
  it('lists project skills only when the project is trusted', async () => {
    const l = layout();
    writeSkill(path.join(l.agentDir, 'skills', 'user-skill'), 'name: user-skill\ndescription: d\n');
    writeSkill(
      path.join(l.project, '.pi', 'skills', 'project-pi-skill'),
      'name: project-pi-skill\ndescription: d\n',
    );
    writeSkill(
      path.join(l.project, '.agents', 'skills', 'project-agents-skill'),
      'name: project-agents-skill\ndescription: d\n',
    );

    const names = async (projectTrusted: boolean) =>
      [...(await discover(l, { projectTrusted })).keys()].toSorted();

    expect(await names(true)).toEqual(['project-agents-skill', 'project-pi-skill', 'user-skill']);
    expect(await names(false)).toEqual(['user-skill']);
  });

  // Pi's loader skips a SKILL.md whose description is missing or only whitespace
  // (loadSkillFromFile in Pi's skills.js), so the overlay must not list it.
  it('skips skills without a description, as Pi does', async () => {
    const l = layout();
    writeSkill(path.join(l.agentDir, 'skills', 'no-desc'), 'name: no-desc\n');
    writeSkill(
      path.join(l.agentDir, 'skills', 'blank-desc'),
      'name: blank-desc\ndescription: "  "\n',
    );
    writeSkill(
      path.join(l.agentDir, 'skills', 'with-desc'),
      'name: with-desc\ndescription: Does it\n',
    );

    expect([...(await discover(l)).keys()]).toStrictEqual(['with-desc']);
  });

  it('should deduplicate skills by name (first wins)', async () => {
    const l = layout();
    const first = writeSkill(
      path.join(l.project, '.pi', 'skills', 'dupe-skill'),
      'name: dupe-skill\ndescription: First copy\n',
    );
    writeSkill(
      path.join(l.agentDir, 'skills', 'dupe-skill'),
      'name: dupe-skill\ndescription: Second copy\n',
    );

    const dupe = (await discover(l)).get('dupe-skill');

    // Pi puts project skills before user skills.
    expect(dupe?.description).toBe('First copy');
    expect(dupe?.filePath).toBe(first);
    expect(dupe?.locations).toHaveLength(2);
    expect(dupe?.hasDuplicates).toBeTruthy();
  });

  it('should mark skills as disabled when all paths have -path in settings', async () => {
    const l = layout();
    const skillDir = path.join(l.agentDir, 'skills', 'my-skill');
    writeSkill(skillDir, 'name: my-skill\ndescription: Test\n');
    writeUserSettings(l, { skills: [`-${skillDir}`] });

    expect((await discover(l)).get('my-skill')?.mode).toBe(DisableMode.DISABLED);
  });

  it('should mark skills as disabled for relative -path entries based on the agent dir', async () => {
    const l = layout();
    writeSkill(path.join(l.agentDir, 'skills', 'my-skill'), 'name: my-skill\ndescription: Test\n');
    writeUserSettings(l, { skills: ['-skills/my-skill'] });

    expect((await discover(l)).get('my-skill')?.mode).toBe(DisableMode.DISABLED);
  });

  it('should mark skills disabled with pi !pattern overrides', async () => {
    const l = layout();
    for (const name of ['keep-skill', 'excluded-skill']) {
      writeSkill(path.join(l.agentDir, 'skills', name), `name: ${name}\ndescription: Test\n`);
    }
    writeUserSettings(l, { skills: ['!excluded-skill'] });

    const byName = await discover(l);
    expect(byName.get('excluded-skill')?.mode).toBe(DisableMode.DISABLED);
    expect(byName.get('keep-skill')?.mode).toBe(DisableMode.ENABLED);
  });

  it('should not load root markdown files from .agents skills directories', async () => {
    const l = layout();
    const agentsSkillsDir = path.join(l.home, '.agents', 'skills');
    writeSkill(
      path.join(agentsSkillsDir, 'nested-skill'),
      'name: nested-skill\ndescription: Nested\n',
    );
    fs.writeFileSync(
      path.join(agentsSkillsDir, 'root.md'),
      '---\nname: root-md\ndescription: Root md\n---\n',
    );

    const byName = await discover(l);
    expect(byName.has('root-md')).toBeFalsy();
    expect(byName.has('nested-skill')).toBeTruthy();
  });

  it('should mark skills as manual when frontmatter has disable-model-invocation', async () => {
    const l = layout();
    writeSkill(
      path.join(l.agentDir, 'skills', 'manual-skill'),
      'name: manual-skill\ndescription: Manual-only\ndisable-model-invocation: true\n',
    );

    expect((await discover(l)).get('manual-skill')?.mode).toBe(DisableMode.MANUAL);
  });

  // Requirement: /token-burden shows a settings-Manual skill as Manual; Disabled still wins.
  it('should apply the disable-model-invocation map over frontmatter, below Disabled', async () => {
    const l = layout();
    const write = (name: string, extra = ''): string => {
      const dir = path.join(l.agentDir, 'skills', name);
      writeSkill(dir, `name: ${name}\ndescription: Test\n${extra}`);
      return dir;
    };
    write('map-manual');
    write('map-shown', 'disable-model-invocation: true\n');
    const disabledDir = write('map-disabled');
    write('untouched', 'disable-model-invocation: true\n');
    writeUserSettings(l, { skills: [`-${disabledDir}`] });

    const byName = await discover(l, {
      skillInvocation: new Map([
        ['map-manual', true],
        ['map-shown', false],
        ['map-disabled', false],
      ]),
    });

    expect(byName.get('map-manual')?.mode).toBe(DisableMode.MANUAL);
    expect(byName.get('map-shown')?.mode).toBe(DisableMode.ENABLED);
    expect(byName.get('map-disabled')?.mode).toBe(DisableMode.DISABLED);
    expect(byName.get('untouched')?.mode).toBe(DisableMode.MANUAL);
  });

  it('should mark skills as enabled by default and estimate their token cost', async () => {
    const l = layout();
    writeSkill(
      path.join(l.agentDir, 'skills', 'normal-skill'),
      'name: normal-skill\ndescription: A skill for testing token estimation\n',
    );

    const skill = (await discover(l)).get('normal-skill');
    expect(skill?.mode).toBe(DisableMode.ENABLED);
    expect(skill?.tokens).toBeGreaterThan(0);
  });

  it('should discover skills from explicit settings paths', async () => {
    const l = layout();
    const explicitDir = path.join(l.root, 'custom-skills');
    writeSkill(
      path.join(explicitDir, 'explicit-skill'),
      'name: explicit-skill\ndescription: Explicit\n',
    );
    writeUserSettings(l, { skills: [explicitDir] });

    expect((await discover(l)).get('explicit-skill')).toBeDefined();
  });

  it('should discover skills from configured package paths', async () => {
    const l = layout();
    const packageDir = path.join(l.root, 'pkg-skill-source');
    writeSkill(
      path.join(packageDir, 'skills', 'pkg-skill'),
      'name: pkg-skill\ndescription: Package\n',
    );
    writeUserSettings(l, { packages: [packageDir] });

    expect((await discover(l)).get('pkg-skill')).toBeDefined();
  });

  it('should discover skills from npm: package specs via Pi install layout', async () => {
    const l = layout();
    const packageRoot = path.join(l.agentDir, 'npm', 'node_modules', 'test-npm-pkg');
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({ name: 'test-npm-pkg', version: '1.0.0' }),
    );
    writeSkill(
      path.join(packageRoot, 'skills', 'npm-skill'),
      'name: npm-skill\ndescription: npm\n',
    );
    writeUserSettings(l, { packages: ['npm:test-npm-pkg'] });

    expect((await discover(l)).get('npm-skill')).toBeDefined();
  });

  it('should apply configured package skill filters', async () => {
    const l = layout();
    const packageDir = path.join(l.root, 'pkg-skill-source');
    for (const name of ['keep-skill', 'excluded-skill']) {
      writeSkill(path.join(packageDir, 'skills', name), `name: ${name}\ndescription: Package\n`);
    }
    writeUserSettings(l, { packages: [{ source: packageDir, skills: ['!excluded-skill'] }] });

    const byName = await discover(l);
    expect(byName.get('excluded-skill')?.mode).toBe(DisableMode.DISABLED);
    expect(byName.get('keep-skill')?.mode).toBe(DisableMode.ENABLED);
  });

  // Pi loads package skills only from manifest `pi.skills` or a conventional
  // `skills/` directory, never from other folders such as test fixtures.
  it.each([
    ['a manifest that lists only extensions', { pi: { extensions: ['./src/index.ts'] } }],
    ['no pi manifest and no skills directory', { name: 'plain-pkg' }],
  ])(
    'should not list SKILL.md files outside package skill paths with %s',
    async (_label, manifest) => {
      const l = layout();
      const packageDir = path.join(l.root, 'pkg');
      writeSkill(
        path.join(packageDir, 'tests', 'fixtures', 'skill'),
        'name: fixture-skill\ndescription: Test fixture\n',
      );
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(manifest));
      writeUserSettings(l, { packages: [packageDir] });

      expect((await discover(l)).has('fixture-skill')).toBe(false);
    },
  );

  // Pi never installs a missing package while the overlay lists skills.
  it('skips a missing git package instead of installing it', async () => {
    const l = layout();
    delete process.env.PI_OFFLINE;
    writeSkill(path.join(l.agentDir, 'skills', 'user-skill'), 'name: user-skill\ndescription: d\n');
    writeUserSettings(l, { packages: ['git:github.com/example/not-installed'] });

    expect([...(await discover(l)).keys()]).toEqual(['user-skill']);
    expect(fs.existsSync(path.join(l.agentDir, 'git'))).toBe(false);
  });
});

// -- estimateSkillPromptTokens ------------------------------------------------

describe('estimateSkillPromptTokens()', () => {
  it('should estimate tokens for the XML skill entry that would appear in the prompt', () => {
    const tokens = estimateSkillPromptTokens({
      name: 'my-skill',
      description: 'A useful skill for doing things',
      filePath: '/home/user/.pi/agent/skills/my-skill/SKILL.md',
    });

    expect(tokens).toBeGreaterThan(0);
  });

  it("should match pi's escaped XML prompt entry", () => {
    const skill = {
      name: 'api-helper',
      description: 'Use A&B < C > D "quoted" and \'single\'',
      filePath: '/home/user/.pi/agent/skills/api-helper/SKILL.md',
    };
    const expectedXml = [
      '  <skill>',
      '    <name>api-helper</name>',
      '    <description>Use A&amp;B &lt; C &gt; D &quot;quoted&quot; and &apos;single&apos;</description>',
      '    <location>/home/user/.pi/agent/skills/api-helper/SKILL.md</location>',
      '  </skill>',
    ].join('\n');

    expect(estimateSkillPromptTokens(skill)).toBe(estimateTokens(expectedXml));
  });
});

// -- Property-based tests -----------------------------------------------------

describe('property-based', () => {
  it('should roundtrip: written name matches discovered name', async () => {
    const l = layout();
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z][a-z0-9-]{0,10}[a-z0-9]$/), async (name) => {
        const skillsDir = path.join(l.agentDir, 'skills');
        fs.rmSync(skillsDir, { recursive: true, force: true });
        writeSkill(path.join(skillsDir, name), `name: ${name}\ndescription: test skill\n`);

        expect((await discover(l)).get(name)?.name).toBe(name);
      }),
      { numRuns: 50 },
    );
  });

  it('should satisfy involution: toggling state three times returns to original', () => {
    const cycleMap: Record<DisableMode, DisableMode> = {
      [DisableMode.ENABLED]: DisableMode.MANUAL,
      [DisableMode.MANUAL]: DisableMode.DISABLED,
      [DisableMode.DISABLED]: DisableMode.ENABLED,
    };

    fc.assert(
      fc.property(
        fc.constantFrom(DisableMode.ENABLED, DisableMode.MANUAL, DisableMode.DISABLED),
        (startMode) => {
          const after3 = cycleMap[cycleMap[cycleMap[startMode]]];
          expect(after3).toBe(startMode);
        },
      ),
    );
  });
});
