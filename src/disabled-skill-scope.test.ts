/**
 * Requirement: a skill saved as Disabled is gone from Pi's skills after /reload, for
 * every skill scope Pi loads, and Enabled brings it back with the settings files as
 * they were. Pi's own resource loader and settings decide, on temp dirs.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';

import { DisableMode } from './enums.js';
import { loadSettings, SkillVisibilityStore } from './skill-visibility-store.js';
import { loadAllSkills } from './skills.js';

interface Sandbox {
  root: string;
  home: string;
  agentDir: string;
  project: string;
  globalSettingsPath: string;
  projectSettingsPath: string;
  stateFilePath: string;
}

const sandboxes: string[] = [];
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
});

afterEach(() => {
  process.env.HOME = previousHome;
  for (const root of sandboxes.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function sandbox(): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-scope-')));
  sandboxes.push(root);
  const home = path.join(root, 'home');
  const agentDir = path.join(home, '.pi', 'agent');
  const project = path.join(root, 'project');
  fs.mkdirSync(agentDir, { recursive: true });
  // A git root stops Pi's ancestor walk for .agents/skills at the project.
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  process.env.HOME = home;
  return {
    root,
    home,
    agentDir,
    project,
    globalSettingsPath: path.join(agentDir, 'settings.json'),
    projectSettingsPath: path.join(project, '.pi', 'settings.json'),
    stateFilePath: path.join(agentDir, 'pi-token-burden.json'),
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

/** The skills Pi loads at /reload: its own settings, package manager and resource loader. */
async function piSkillNames(s: Sandbox): Promise<string[]> {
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
    .skills.map((skill) => skill.name)
    .filter((name) => name.startsWith('zz-'))
    .toSorted();
}

function discover(s: Sandbox): ReturnType<typeof loadAllSkills> {
  return loadAllSkills(loadSettings(s.globalSettingsPath), {
    agentDir: s.agentDir,
    cwd: s.project,
    projectTrusted: true,
    projectSettings: loadSettings(s.projectSettingsPath),
  });
}

/** Save one mode the way the overlay does: discover, then apply through the store. */
function save(s: Sandbox, name: string, mode: DisableMode): void {
  const { byName } = discover(s);
  expect([...byName.keys()]).toContain(name);
  new SkillVisibilityStore(
    s.globalSettingsPath,
    s.stateFilePath,
    s.agentDir,
    s.projectSettingsPath,
  ).applyChanges(new Map([[name, mode]]), byName);
}

/** Disabled → gone after reload and shown Disabled; Enabled → back, settings as before. */
async function expectDisableRoundTrip(s: Sandbox, name: string): Promise<void> {
  const before = {
    global: readIfExists(s.globalSettingsPath),
    project: readIfExists(s.projectSettingsPath),
  };
  expect(await piSkillNames(s)).toContain(name);

  save(s, name, DisableMode.DISABLED);
  expect(await piSkillNames(s)).not.toContain(name);
  expect(discover(s).byName.get(name)?.mode).toBe(DisableMode.DISABLED);

  save(s, name, DisableMode.ENABLED);
  expect(await piSkillNames(s)).toContain(name);
  expect(discover(s).byName.get(name)?.mode).toBe(DisableMode.ENABLED);
  // Re-enabling removes exactly what Disabled wrote.
  for (const [file, text] of [
    [s.globalSettingsPath, before.global],
    [s.projectSettingsPath, before.project],
  ] as const) {
    const disableEntries = (loadSettings(file).skills ?? []).filter((e) => e.startsWith('-'));
    if (text === undefined) {
      expect(disableEntries).toStrictEqual([]);
    } else {
      expect(loadSettings(file)).toStrictEqual(JSON.parse(text));
    }
  }
}

describe('Disabled takes effect after /reload in every skill scope', () => {
  it('user skill in <agentDir>/skills/<name>/SKILL.md', async () => {
    const s = sandbox();
    writeSkillDir(path.join(s.agentDir, 'skills', 'zz-user'), 'zz-user');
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
    expect(loadSettings(s.globalSettingsPath).skills ?? []).toStrictEqual([]);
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
});
