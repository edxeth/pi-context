/**
 * Requirement: a skill saved as Disabled is gone from Pi's skills after /reload, for
 * every skill scope Pi loads, and Enabled brings it back with the settings files as
 * they were. Pi's own settings, package manager and resource loader decide, on temp
 * dirs with a temp HOME.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import fc from 'fast-check';

import { DisableMode } from './enums.js';
import { loadSettings, SkillVisibilityStore } from './skill-visibility-store.js';
import { loadAllSkills } from './skills.js';
import type { SkillInfo } from './types.js';

interface Sandbox {
  root: string;
  home: string;
  agentDir: string;
  project: string;
  globalSettingsPath: string;
  projectSettingsPath: string;
  stateFilePath: string;
}

interface SandboxOptions {
  /** Where the project lives: under the temp root (default, with its own .git) or under HOME. */
  project?: 'own-git-root' | 'home' | 'under-home-no-git' | 'under-home-git-at-home';
}

const sandboxes: string[] = [];
let previousHome: string | undefined;
let previousOffline: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousOffline = process.env.PI_OFFLINE;
  // Pi's loader must never try to install a package in these tests.
  process.env.PI_OFFLINE = '1';
});

afterEach(() => {
  process.env.HOME = previousHome;
  if (previousOffline === undefined) {
    delete process.env.PI_OFFLINE;
  } else {
    process.env.PI_OFFLINE = previousOffline;
  }
  for (const root of sandboxes.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function sandbox(options: SandboxOptions = {}): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-scope-')));
  sandboxes.push(root);
  const home = path.join(root, 'home');
  const agentDir = path.join(home, '.pi', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const placement = options.project ?? 'own-git-root';
  let project = path.join(home, 'notes');
  if (placement === 'own-git-root') {
    project = path.join(root, 'project');
    // A git root stops Pi's ancestor walk for .agents/skills at the project.
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  } else if (placement === 'home') {
    project = home;
  } else if (placement === 'under-home-git-at-home') {
    fs.mkdirSync(path.join(home, '.git'), { recursive: true });
  }
  fs.mkdirSync(project, { recursive: true });
  process.env.HOME = home;
  return {
    root,
    home,
    agentDir,
    project,
    globalSettingsPath: path.join(agentDir, 'settings.json'),
    projectSettingsPath: path.join(project, '.pi', 'settings.json'),
    stateFilePath: path.join(agentDir, 'pi-context.json'),
  };
}

function writeSkillDir(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} test skill\n---\n\nBody.\n`,
  );
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function readIfExists(filePath: string): string | undefined {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined;
}

/** The skills Pi loads at /reload, as `name filePath`: its own settings, package manager and loader. */
async function piSkills(s: Sandbox): Promise<string[]> {
  const settingsManager = SettingsManager.create(s.project, s.agentDir, { projectTrusted: true });
  const loader = new DefaultResourceLoader({
    cwd: s.project,
    agentDir: s.agentDir,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await loader.reload();
  return loader
    .getSkills()
    .skills.filter((skill) => skill.name.startsWith('zz-'))
    .map((skill) => `${skill.name} ${skill.filePath}`)
    .toSorted();
}

async function piSkillNames(s: Sandbox): Promise<string[]> {
  return (await piSkills(s)).map((entry) => entry.split(' ')[0] ?? entry);
}

function discover(s: Sandbox): ReturnType<typeof loadAllSkills> {
  return loadAllSkills({ agentDir: s.agentDir, cwd: s.project, projectTrusted: true });
}

function store(s: Sandbox): SkillVisibilityStore {
  return new SkillVisibilityStore(
    s.globalSettingsPath,
    s.stateFilePath,
    s.agentDir,
    s.projectSettingsPath,
  );
}

/** Save one mode the way the overlay does: discover, then apply through the store. */
async function save(s: Sandbox, name: string, mode: DisableMode): Promise<void> {
  const { byName } = await discover(s);
  expect([...byName.keys()]).toContain(name);
  store(s).applyChanges(new Map([[name, mode]]), byName);
}

async function modeOf(s: Sandbox, name: string): Promise<DisableMode | undefined> {
  return (await discover(s)).byName.get(name)?.mode;
}

function settingsTexts(s: Sandbox): { global?: string; project?: string } {
  return {
    global: readIfExists(s.globalSettingsPath),
    project: readIfExists(s.projectSettingsPath),
  };
}

/** Disabled → gone after reload and shown Disabled; Enabled → back, settings files byte for byte. */
async function expectDisableRoundTrip(s: Sandbox, name: string): Promise<void> {
  const before = settingsTexts(s);
  const loaded = await piSkills(s);
  expect(loaded.map((entry) => entry.split(' ')[0])).toContain(name);

  await save(s, name, DisableMode.DISABLED);
  // Only that skill goes.
  expect(await piSkills(s)).toStrictEqual(loaded.filter((entry) => !entry.startsWith(`${name} `)));
  expect(await modeOf(s, name)).toBe(DisableMode.DISABLED);

  await save(s, name, DisableMode.ENABLED);
  expect(await piSkills(s)).toStrictEqual(loaded);
  expect(await modeOf(s, name)).toBe(DisableMode.ENABLED);
  // Re-enabling removes exactly what Disabled wrote, and a file it created goes again.
  expect(settingsTexts(s)).toStrictEqual(before);
}

describe('Disabled takes effect after /reload in every skill scope', () => {
  it('user skill in <agentDir>/skills/<name>/SKILL.md', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.agentDir, 'skills', 'zz-user'), 'zz-user');
    await expectDisableRoundTrip(s, 'zz-user');
  });

  // Found live: a hand-edited settings.json ends with a newline, which a round trip keeps.
  it('keeps the trailing newline of a settings file', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.agentDir, 'skills', 'zz-user'), 'zz-user');
    fs.writeFileSync(s.globalSettingsPath, `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`);
    await expectDisableRoundTrip(s, 'zz-user');
  });

  // Pi loads root .md files in <agentDir>/skills as skills; `-path` must name the file.
  it('user skill as a root .md file in <agentDir>/skills', async () => {
    const s = sandbox();
    fs.mkdirSync(path.join(s.agentDir, 'skills'), { recursive: true });
    fs.writeFileSync(
      path.join(s.agentDir, 'skills', 'zz-root.md'),
      '---\nname: zz-root\ndescription: zz-root test skill\n---\n\nBody.\n',
    );
    await expectDisableRoundTrip(s, 'zz-root');
  });

  it('user skill in ~/.agents/skills', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-home-agents'), 'zz-home-agents');
    await expectDisableRoundTrip(s, 'zz-home-agents');
  });

  // The live finding: the -path went into the user settings, which Pi ignores for project skills.
  it('project skill in <project>/.pi/skills', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, '.pi', 'skills', 'zz-project'), 'zz-project');
    writeJson(s.projectSettingsPath, { theme: 'dark' });
    await expectDisableRoundTrip(s, 'zz-project');
  });

  it('project skill in <project>/.agents/skills', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, '.agents', 'skills', 'zz-agents'), 'zz-agents');
    await expectDisableRoundTrip(s, 'zz-agents');
  });

  it('skill from a path in the project settings `skills` list', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, 'custom-skills', 'zz-project-path'), 'zz-project-path');
    writeJson(s.projectSettingsPath, { skills: ['../custom-skills'] });
    await expectDisableRoundTrip(s, 'zz-project-path');
  });

  it('skill from a package in the user settings', async () => {
    const s = sandbox();
    const pkg = path.join(s.root, 'pkg');
    writeSkillDir(path.join(pkg, 'skills', 'zz-user-pkg'), 'zz-user-pkg');
    writeJson(s.globalSettingsPath, { packages: [pkg] });
    await expectDisableRoundTrip(s, 'zz-user-pkg');
  });

  it('skill from a package in the project settings', async () => {
    const s = sandbox();
    const pkg = path.join(s.root, 'project-pkg');
    writeSkillDir(path.join(pkg, 'skills', 'zz-project-pkg'), 'zz-project-pkg');
    writeJson(s.projectSettingsPath, { packages: [{ source: pkg, prompts: [] }] });
    await expectDisableRoundTrip(s, 'zz-project-pkg');
  });

  // F8: Pi takes project settings paths before the user's auto dirs, so a user skill the
  // project settings list by path is controlled by the project settings.
  it('user skill that the project settings also list by path', async () => {
    const s = sandbox();
    const dir = path.join(s.agentDir, 'skills', 'zz-shared');
    writeSkillDir(dir, 'zz-shared');
    writeJson(s.projectSettingsPath, { skills: [dir] });
    await expectDisableRoundTrip(s, 'zz-shared');
  });
});

// F1 (review R1): Pi drops ~/.agents/skills from the project's ancestor dirs, so a skill
// there is a user skill even when the ancestor walk reaches HOME.
describe('~/.agents/skills when the project ancestor walk reaches HOME', () => {
  for (const placement of ['under-home-no-git', 'home', 'under-home-git-at-home'] as const) {
    it(`stays a user skill (${placement})`, async () => {
      const s = sandbox({ project: placement });
      writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-home-agents'), 'zz-home-agents');
      await expectDisableRoundTrip(s, 'zz-home-agents');
      const { byName } = await discover(s);
      expect(byName.get('zz-home-agents')?.locations.map((l) => l.exclusion)).toStrictEqual([
        { kind: 'settings', scope: 'user', baseDir: path.join(s.home, '.agents') },
      ]);
    });
  }

  it('writes the -path into the user settings for a project under HOME with no .git', async () => {
    const s = sandbox({ project: 'under-home-no-git' });
    writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-home-agents'), 'zz-home-agents');
    await save(s, 'zz-home-agents', DisableMode.DISABLED);
    expect(loadSettings(s.globalSettingsPath).skills).toStrictEqual([
      '-~/.agents/skills/zz-home-agents',
    ]);
    expect(fs.existsSync(s.projectSettingsPath)).toBe(false);
  });
});

// F2 (review R5): a package filter `skills: []` loads none of the package's skills.
describe('package skill filters, read as Pi reads them', () => {
  function packageWithThreeSkills(s: Sandbox): string {
    const pkg = path.join(s.root, 'pkg');
    for (const name of ['zz-a', 'zz-b', 'zz-c']) {
      writeSkillDir(path.join(pkg, 'skills', name), name);
    }
    return pkg;
  }

  it('shows every skill of a `skills: []` package as Disabled and never changes the []', async () => {
    const s = sandbox();
    const pkg = packageWithThreeSkills(s);
    writeJson(s.globalSettingsPath, { packages: [{ source: pkg, skills: [] }] });
    const before = settingsTexts(s);
    expect(await piSkillNames(s)).toStrictEqual([]);
    expect((await discover(s)).skills.map((k) => `${k.name}:${k.mode}`)).toStrictEqual([
      'zz-a:disabled',
      'zz-b:disabled',
      'zz-c:disabled',
    ]);

    await save(s, 'zz-a', DisableMode.DISABLED);
    expect(await piSkillNames(s)).toStrictEqual([]);
    expect(settingsTexts(s)).toStrictEqual(before);

    await expect(save(s, 'zz-a', DisableMode.ENABLED)).rejects.toThrow(/"skills": \[\]/);
    expect(await piSkillNames(s)).toStrictEqual([]);
    expect(settingsTexts(s)).toStrictEqual(before);
  });

  it('takes a skill out of an include-only filter and puts the filter back on Enabled', async () => {
    const s = sandbox();
    const pkg = packageWithThreeSkills(s);
    writeJson(s.globalSettingsPath, {
      packages: [{ source: pkg, skills: ['skills/zz-a', 'skills/zz-b'] }],
    });
    const before = settingsTexts(s);
    expect(await piSkillNames(s)).toStrictEqual(['zz-a', 'zz-b']);
    expect(await modeOf(s, 'zz-c')).toBe(DisableMode.DISABLED);

    await save(s, 'zz-a', DisableMode.DISABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-b']);
    expect(await modeOf(s, 'zz-a')).toBe(DisableMode.DISABLED);

    await save(s, 'zz-a', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-a', 'zz-b']);
    expect(settingsTexts(s)).toStrictEqual(before);
  });

  // In an autoload: false entry the last matching entry decides, so an earlier -path can be overridden.
  it('puts the -path last in an autoload: false entry and takes only that one out', async () => {
    const s = sandbox();
    const pkg = packageWithThreeSkills(s);
    writeJson(s.globalSettingsPath, {
      packages: [{ source: pkg, autoload: false, skills: ['-skills/zz-b', 'skills/*'] }],
    });
    expect(await piSkillNames(s)).toStrictEqual(['zz-a', 'zz-b', 'zz-c']);
    await expectDisableRoundTrip(s, 'zz-b');
  });

  // Found by the property below (seed 1956052431): Pi applies a project autoload: false entry
  // over the user entry of the same package, so the user entry's -path still decides.
  it('enables a skill that the user entry under an autoload: false project entry keeps out', async () => {
    const s = sandbox();
    const pkg = packageWithThreeSkills(s);
    writeJson(s.globalSettingsPath, { packages: [{ source: pkg, skills: ['-skills/zz-b'] }] });
    writeJson(s.projectSettingsPath, {
      packages: [{ source: pkg, autoload: false, skills: ['-skills/zz-b'] }],
    });
    const loadedBefore = await piSkillNames(s);
    expect(loadedBefore).not.toContain('zz-b');

    await save(s, 'zz-b', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual([...loadedBefore, 'zz-b'].toSorted());
    // The user's own settings stay as the user wrote them.
    expect(loadSettings(s.globalSettingsPath).packages).toStrictEqual([
      { source: pkg, skills: ['-skills/zz-b'] },
    ]);

    await save(s, 'zz-b', DisableMode.DISABLED);
    expect(await piSkillNames(s)).toStrictEqual(loadedBefore);
  });

  // Pi matches the two entries by package identity, not by how the source is spelled.
  it('enables it too when the project entry spells the package source differently', async () => {
    const s = sandbox();
    const pkg = packageWithThreeSkills(s);
    const relative = path.relative(path.join(s.project, '.pi'), pkg);
    writeJson(s.globalSettingsPath, { packages: [{ source: pkg, skills: ['-skills/zz-b'] }] });
    writeJson(s.projectSettingsPath, {
      packages: [{ source: relative, autoload: false, skills: ['-skills/zz-b'] }],
    });
    expect(await piSkillNames(s)).toStrictEqual(['zz-a', 'zz-c']);

    await save(s, 'zz-b', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-a', 'zz-b', 'zz-c']);
  });

  // Enabled on a skill a filter leaves out adds the +path `pi config` would, and Disabled takes it out of the load again.
  it('enables a skill an include-only filter leaves out with a +path', async () => {
    const s = sandbox();
    const pkg = packageWithThreeSkills(s);
    writeJson(s.globalSettingsPath, { packages: [{ source: pkg, skills: ['skills/zz-a'] }] });

    await save(s, 'zz-c', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-a', 'zz-c']);
    expect(loadSettings(s.globalSettingsPath).packages).toStrictEqual([
      { source: pkg, skills: ['skills/zz-a', '+skills/zz-c'] },
    ]);

    await save(s, 'zz-c', DisableMode.DISABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-a']);
  });
});

// F5 (review R3): `pi config` writes -skills/<name>/SKILL.md relative to the .agents dir.
describe('entries pi config writes for .agents skills', () => {
  it('user ~/.agents skill: shown Disabled, Enabled removes the entry', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-ha'), 'zz-ha');
    writeJson(s.globalSettingsPath, { theme: 'dark', skills: ['-skills/zz-ha/SKILL.md'] });
    expect(await piSkillNames(s)).toStrictEqual([]);
    expect(await modeOf(s, 'zz-ha')).toBe(DisableMode.DISABLED);

    await save(s, 'zz-ha', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-ha']);
    expect(loadSettings(s.globalSettingsPath)).toStrictEqual({ theme: 'dark' });
  });

  it('project .agents skill: shown Disabled, Enabled removes the entry', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, '.agents', 'skills', 'zz-pa'), 'zz-pa');
    writeJson(s.projectSettingsPath, { theme: 'dark', skills: ['-skills/zz-pa/SKILL.md'] });
    expect(await piSkillNames(s)).toStrictEqual([]);
    expect(await modeOf(s, 'zz-pa')).toBe(DisableMode.DISABLED);

    await save(s, 'zz-pa', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-pa']);
    expect(loadSettings(s.projectSettingsPath)).toStrictEqual({ theme: 'dark' });
  });

  // A !pattern Pi applies is read too: Enabled overrides it with a +path, as pi config does.
  it('Enabled on a skill a !pattern excludes adds a +path, Disabled takes the skill out again', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.agentDir, 'skills', 'zz-x'), 'zz-x');
    writeJson(s.globalSettingsPath, { skills: ['!zz-*'] });
    expect(await modeOf(s, 'zz-x')).toBe(DisableMode.DISABLED);

    await save(s, 'zz-x', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-x']);
    expect(loadSettings(s.globalSettingsPath).skills).toStrictEqual([
      '!zz-*',
      '+~/.pi/agent/skills/zz-x',
    ]);

    await save(s, 'zz-x', DisableMode.DISABLED);
    expect(await piSkillNames(s)).toStrictEqual([]);
  });
});

// F4: entries earlier versions wrote into the user settings for project skills, which Pi ignores.
describe('old user-settings entries for project and package skills', () => {
  it('Enabled removes the old entry for that skill and keeps unrelated entries', async () => {
    const s = sandbox();
    const dir = path.join(s.project, '.pi', 'skills', 'zz-proj');
    writeSkillDir(dir, 'zz-proj');
    writeJson(s.globalSettingsPath, { skills: [`-${dir}`, '-skills/zz-other', 'keep/this'] });
    writeJson(s.projectSettingsPath, { skills: ['-skills/zz-proj'] });
    expect(await modeOf(s, 'zz-proj')).toBe(DisableMode.DISABLED);

    await save(s, 'zz-proj', DisableMode.ENABLED);

    expect(await piSkillNames(s)).toStrictEqual(['zz-proj']);
    expect(loadSettings(s.globalSettingsPath).skills).toStrictEqual([
      '-skills/zz-other',
      'keep/this',
    ]);
    expect(fs.existsSync(s.projectSettingsPath)).toBe(false);
  });
});

// F6: a save leaves nothing in the user's project that was not there before.
describe('no residue in the project', () => {
  it('Manual on a project .agents skill creates no .pi folder', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, '.agents', 'skills', 'zz-pa'), 'zz-pa');
    await save(s, 'zz-pa', DisableMode.MANUAL);
    expect(fs.existsSync(path.join(s.project, '.pi'))).toBe(false);
  });

  it('Disabled then Enabled leaves neither .pi/settings.json nor .pi when they did not exist', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, '.agents', 'skills', 'zz-pa'), 'zz-pa');
    await save(s, 'zz-pa', DisableMode.DISABLED);
    expect(loadSettings(s.projectSettingsPath).skills).toHaveLength(1);
    await save(s, 'zz-pa', DisableMode.ENABLED);
    expect(fs.existsSync(path.join(s.project, '.pi'))).toBe(false);
  });
});

// F9: Pi matches a top-level `skills` list against several base dirs (user: the agent
// dir and ~/.agents; project: .pi and every ancestor .agents), so a relative entry can
// name a skill folder of the same name under another base dir.
describe('a skill folder of the same name under another base dir', () => {
  function userPair(s: Sandbox): void {
    writeSkillDir(path.join(s.agentDir, 'skills', 'review'), 'zz-pi-review');
    writeSkillDir(path.join(s.home, '.agents', 'skills', 'review'), 'zz-agents-review');
  }

  it('user: Disabled on the ~/.agents skill keeps the <agentDir>/skills skill', async () => {
    const s = sandbox();
    userPair(s);
    writeJson(s.globalSettingsPath, { theme: 'dark' });
    expect(await piSkillNames(s)).toStrictEqual(['zz-agents-review', 'zz-pi-review']);

    await expectDisableRoundTrip(s, 'zz-agents-review');
  });

  it('project: Disabled on the .agents skill keeps the .pi/skills skill', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, '.pi', 'skills', 'review'), 'zz-pi-review');
    writeSkillDir(path.join(s.project, '.agents', 'skills', 'review'), 'zz-agents-review');
    expect(await piSkillNames(s)).toStrictEqual(['zz-agents-review', 'zz-pi-review']);

    await expectDisableRoundTrip(s, 'zz-agents-review');
  });

  it('writes the user entry relative to HOME, which Pi expands', async () => {
    const s = sandbox();
    userPair(s);
    await save(s, 'zz-agents-review', DisableMode.DISABLED);
    // Pi expands a leading ~/ in exact entries (normalizePath in Pi's utils/paths.js).
    expect(loadSettings(s.globalSettingsPath).skills).toStrictEqual(['-~/.agents/skills/review']);
  });

  it('user: Enabled on one !pattern-excluded skill loads only that skill', async () => {
    const s = sandbox();
    userPair(s);
    writeJson(s.globalSettingsPath, { skills: ['!review'] });
    expect(await piSkillNames(s)).toStrictEqual([]);

    await save(s, 'zz-agents-review', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-agents-review']);

    await save(s, 'zz-agents-review', DisableMode.DISABLED);
    expect(await piSkillNames(s)).toStrictEqual([]);
  });

  it('user: Enabled through a relative entry that names both keeps the other one out', async () => {
    const s = sandbox();
    userPair(s);
    // The form pi config writes; Pi applies it under both base dirs.
    writeJson(s.globalSettingsPath, { skills: ['-skills/review/SKILL.md'] });
    expect(await piSkillNames(s)).toStrictEqual([]);

    await save(s, 'zz-agents-review', DisableMode.ENABLED);
    expect(await piSkillNames(s)).toStrictEqual(['zz-agents-review']);
    expect(await modeOf(s, 'zz-pi-review')).toBe(DisableMode.DISABLED);
  });

  // The author's own layout: <agentDir>/skills is a symlink to ~/.agents/skills.
  it('user: works when <agentDir>/skills is a symlink to ~/.agents/skills', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-linked'), 'zz-linked');
    writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-other'), 'zz-other');
    fs.symlinkSync(path.join(s.home, '.agents', 'skills'), path.join(s.agentDir, 'skills'));
    writeJson(s.globalSettingsPath, { theme: 'dark' });
    expect(await piSkillNames(s)).toStrictEqual(['zz-linked', 'zz-other']);

    await expectDisableRoundTrip(s, 'zz-linked');
  });
});

// F11: with two skills of the same name, Enabled takes out what Disabled wrote, not an
// entry the user wrote for another copy.
describe('duplicate skill names', () => {
  it('Disabled then Enabled keeps a hand-written -path that excludes another copy', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.project, '.pi', 'skills', 'zz-dup'), 'zz-dup');
    writeSkillDir(path.join(s.agentDir, 'skills', 'zz-dup'), 'zz-dup');
    writeJson(s.projectSettingsPath, { skills: ['-skills/zz-dup'] });
    expect(await piSkills(s)).toStrictEqual([
      `zz-dup ${path.join(s.agentDir, 'skills', 'zz-dup', 'SKILL.md')}`,
    ]);

    await expectDisableRoundTrip(s, 'zz-dup');
  });
});

// ---------------------------------------------------------------------------
// F3: property test over generated starting settings
// ---------------------------------------------------------------------------

/**
 * A fixed layout with skills in every scope Pi reads; the generated settings decide
 * which of them Pi loads.
 */
function propertyLayout(s: Sandbox): { pkgA: string; pkgB: string; userExtra: string } {
  writeSkillDir(path.join(s.agentDir, 'skills', 'zz-u1'), 'zz-u1');
  writeSkillDir(path.join(s.agentDir, 'skills', 'zz-u2'), 'zz-u2');
  fs.writeFileSync(
    path.join(s.agentDir, 'skills', 'zz-uroot.md'),
    '---\nname: zz-uroot\ndescription: zz-uroot test skill\n---\n',
  );
  writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-ha1'), 'zz-ha1');
  writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-ha2'), 'zz-ha2');
  writeSkillDir(path.join(s.project, '.pi', 'skills', 'zz-p1'), 'zz-p1');
  writeSkillDir(path.join(s.project, '.agents', 'skills', 'zz-pa1'), 'zz-pa1');
  writeSkillDir(path.join(s.project, 'custom', 'zz-c1'), 'zz-c1');
  // Same folder name under two base dirs of one settings list, different skills.
  writeSkillDir(path.join(s.home, '.agents', 'skills', 'zz-u2'), 'zz-hpair');
  writeSkillDir(path.join(s.project, '.agents', 'skills', 'zz-p1'), 'zz-ppair');
  // One skill name in the project, the user agent dir and a package.
  writeSkillDir(path.join(s.project, '.pi', 'skills', 'zz-dup'), 'zz-dup');
  writeSkillDir(path.join(s.agentDir, 'skills', 'zz-dup'), 'zz-dup');
  const userExtra = path.join(s.root, 'user-extra');
  writeSkillDir(path.join(userExtra, 'zz-e1'), 'zz-e1');
  const pkgA = path.join(s.root, 'pkg-a');
  const pkgB = path.join(s.root, 'pkg-b');
  for (const name of ['zz-ka', 'zz-kb', 'zz-kc']) {
    writeSkillDir(path.join(pkgA, 'skills', name), name);
  }
  for (const name of ['zz-ma', 'zz-mb', 'zz-dup']) {
    writeSkillDir(path.join(pkgB, 'skills', name), name);
  }
  return { pkgA, pkgB, userExtra };
}

type PackageEntryShape =
  | { form: 'string' }
  | { form: 'object'; skills: string[] | undefined; autoload: boolean | undefined; extra: boolean };

const packageEntryArb = (skillPool: string[]): fc.Arbitrary<PackageEntryShape> =>
  fc.oneof(
    fc.constant<PackageEntryShape>({ form: 'string' }),
    fc.record({
      form: fc.constant<'object'>('object'),
      skills: fc.oneof(
        fc.constant(undefined),
        fc.constant<string[]>([]),
        fc.shuffledSubarray(skillPool, { minLength: 1 }),
      ),
      autoload: fc.constantFrom(undefined, true, false),
      extra: fc.boolean(),
    }),
  );

function packageEntry(source: string, shape: PackageEntryShape): unknown {
  if (shape.form === 'string') {
    return source;
  }
  return {
    source,
    ...(shape.skills === undefined ? {} : { skills: shape.skills }),
    ...(shape.autoload === undefined ? {} : { autoload: shape.autoload }),
    ...(shape.extra ? { prompts: [], note: 'kept' } : {}),
  };
}

const PACKAGE_A_FILTERS = [
  'skills/zz-ka',
  'skills/zz-kb',
  'skills/*',
  '!skills/zz-kc',
  '!zz-ka',
  '-skills/zz-kb',
  '+skills/zz-kc',
];
const PACKAGE_B_FILTERS = [
  'skills/zz-ma',
  '!zz-m*',
  '-skills/zz-mb',
  '+skills/zz-mb',
  '-skills/zz-dup/SKILL.md',
];

/** How a settings file is formatted on disk: Pi's own format, or another one. */
type FileFormat = 'pi' | 'other';

function writeSettingsFile(
  file: string,
  value: Record<string, unknown>,
  format: FileFormat | 'absent',
): void {
  if (format === 'absent') {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    format === 'pi' ? JSON.stringify(value, null, 2) : `${JSON.stringify(value, null, 4)}\n`,
  );
}

/**
 * The settings with the two spellings a Disabled → Enabled round trip does not keep,
 * because after Disabled the store cannot tell them from the common form: a top-level
 * `"skills": []` (Pi reads it as no list) comes back as no key, and a package entry
 * `{ "source": s }` comes back as the string `s`, as `pi config` writes it. Both mean
 * the same to Pi. Undefined when nothing is left, since an emptied file is removed.
 */
function sameMeaningSettings(text: string): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Settings fixture is not an object: ${text}`);
  }
  const next: Record<string, unknown> = { ...parsed };
  if (Array.isArray(next.skills) && next.skills.length === 0) {
    delete next.skills;
  }
  if (Array.isArray(next.packages)) {
    next.packages = next.packages.map((entry: unknown) =>
      typeof entry === 'object' &&
      entry !== null &&
      'source' in entry &&
      Object.keys(entry).length === 1
        ? entry.source
        : entry,
    );
  }
  return Object.keys(next).length === 0 ? undefined : next;
}

/**
 * Enabled on a skill that starts Disabled: Pi then loads it and changes no other skill,
 * and Disabled again gives back the skills Pi loaded at the start. Only a package's
 * `"skills": []` refuses Enabled, and then nothing is written.
 */
async function expectEnabledFromDisabled(
  s: Sandbox,
  chosen: SkillInfo,
  byName: Map<string, SkillInfo>,
  before: { global?: string; project?: string },
  loadedBefore: string[],
): Promise<void> {
  try {
    store(s).applyChanges(new Map([[chosen.name, DisableMode.ENABLED]]), byName);
  } catch (error) {
    expect(String(error)).toMatch(/"skills": \[\]/);
    expect(settingsTexts(s)).toStrictEqual(before);
    return;
  }
  const isChosen = (entry: string): boolean => entry.startsWith(`${chosen.name} `);
  const enabled = await piSkills(s);
  expect(enabled.some(isChosen)).toBe(true);
  expect(enabled.filter((entry) => !isChosen(entry))).toStrictEqual(loadedBefore);
  expect(await modeOf(s, chosen.name)).toBe(DisableMode.ENABLED);

  store(s).applyChanges(new Map([[chosen.name, DisableMode.DISABLED]]), (await discover(s)).byName);
  expect(await piSkills(s)).toStrictEqual(loadedBefore);
}

describe('property: Disabled removes only that skill, Enabled restores the settings', () => {
  it('holds for generated user, project and package settings', async () => {
    const s = sandbox();
    const { pkgA, pkgB, userExtra } = propertyLayout(s);
    const userPool = [
      '-skills/zz-u1',
      '+skills/zz-u2',
      '!zz-u*',
      '!skills/zz-u2',
      '-skills/zz-ha1/SKILL.md',
      '!zz-ha*',
      '+skills/zz-ha2',
      '-skills/zz-uroot.md',
      '-skills/zz-u2/SKILL.md',
      '-skills/zz-dup',
      userExtra,
      '!zz-e1',
      `+${path.join(userExtra, 'zz-e1')}`,
    ];
    const projectPool = [
      '-skills/zz-p1',
      '!zz-p*',
      '+skills/zz-p1',
      '-skills/zz-pa1',
      '!zz-pa1',
      '-skills/zz-dup',
      '!zz-dup',
      '../custom',
      '!zz-c*',
      '+../custom/zz-c1',
    ];

    await fc.assert(
      fc.asyncProperty(
        fc.record({
          userSkills: fc.option(fc.shuffledSubarray(userPool), { nil: undefined }),
          projectSkills: fc.option(fc.shuffledSubarray(projectPool), { nil: undefined }),
          userPackageA: fc.option(packageEntryArb(PACKAGE_A_FILTERS), { nil: undefined }),
          projectPackageB: fc.option(packageEntryArb(PACKAGE_B_FILTERS), { nil: undefined }),
          projectPackageA: fc.option(packageEntryArb(PACKAGE_A_FILTERS), { nil: undefined }),
          userFormat: fc.constantFrom<FileFormat | 'absent'>('pi', 'other', 'absent'),
          projectFormat: fc.constantFrom<FileFormat | 'absent'>('pi', 'other', 'absent'),
          pick: fc.nat(),
          reopenBeforeEnabled: fc.boolean(),
        }),
        async (input) => {
          const user: Record<string, unknown> = { theme: 'dark' };
          if (input.userSkills) {
            user.skills = input.userSkills;
          }
          if (input.userPackageA) {
            user.packages = [packageEntry(pkgA, input.userPackageA)];
          }
          const project: Record<string, unknown> = {};
          if (input.projectSkills) {
            project.skills = input.projectSkills;
          }
          const projectPackages = [
            ...(input.projectPackageB ? [packageEntry(pkgB, input.projectPackageB)] : []),
            ...(input.projectPackageA ? [packageEntry(pkgA, input.projectPackageA)] : []),
          ];
          if (projectPackages.length > 0) {
            project.packages = projectPackages;
          }
          const absentWhenEmpty = (value: Record<string, unknown>, format: FileFormat | 'absent') =>
            Object.keys(value).length === 0 ? 'absent' : format;
          writeSettingsFile(
            s.globalSettingsPath,
            user,
            input.userFormat === 'absent' ? 'pi' : input.userFormat,
          );
          writeSettingsFile(
            s.projectSettingsPath,
            project,
            absentWhenEmpty(project, input.projectFormat),
          );
          fs.rmSync(s.stateFilePath, { force: true });
          const before = settingsTexts(s);
          const loadedBefore = await piSkills(s);

          const opened = await discover(s);
          const chosen: SkillInfo | undefined = opened.skills[input.pick % opened.skills.length];
          if (!chosen) {
            throw new Error('The property layout has no skills');
          }
          // Discovery agrees with Pi on what loads.
          expect(
            opened.skills.filter((skill) => skill.mode !== DisableMode.DISABLED).map((k) => k.name),
          ).toStrictEqual(
            [...new Set(loadedBefore.map((entry) => entry.split(' ')[0] ?? entry))].toSorted(
              (a, b) => a.localeCompare(b),
            ),
          );

          if (chosen.mode === DisableMode.DISABLED) {
            await expectEnabledFromDisabled(s, chosen, opened.byName, before, loadedBefore);
            return;
          }

          store(s).applyChanges(new Map([[chosen.name, DisableMode.DISABLED]]), opened.byName);
          expect(await piSkills(s)).toStrictEqual(
            loadedBefore.filter((entry) => !entry.startsWith(`${chosen.name} `)),
          );

          const byNameForEnabled = input.reopenBeforeEnabled
            ? (await discover(s)).byName
            : (() => {
                // The overlay keeps its discovery and commits the saved mode.
                chosen.mode = DisableMode.DISABLED;
                return opened.byName;
              })();
          store(s).applyChanges(new Map([[chosen.name, DisableMode.ENABLED]]), byNameForEnabled);
          expect(await piSkills(s)).toStrictEqual(loadedBefore);

          const after = settingsTexts(s);
          // Pi's own format comes back byte for byte, another format as the same JSON, both
          // up to the two spellings the store cannot tell apart (see sameMeaningSettings).
          for (const key of ['global', 'project'] as const) {
            const original = before[key];
            const restored = after[key];
            if (original === undefined || restored === original) {
              expect(restored).toBe(original);
              continue;
            }
            const format = key === 'global' ? input.userFormat : input.projectFormat;
            if (format === 'pi') {
              // Pi's format changes only where the original used one of those spellings.
              expect(sameMeaningSettings(original)).not.toStrictEqual(JSON.parse(original));
            }
            expect(
              restored === undefined ? undefined : sameMeaningSettings(restored),
            ).toStrictEqual(sameMeaningSettings(original));
          }
        },
      ),
      { numRuns: 300 },
    );
  }, 240_000);
});
