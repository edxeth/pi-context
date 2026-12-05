import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import fsModule from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

import { DisableMode, SettingsScope } from './enums.js';
import { loadSettings, saveSettings, SkillVisibilityStore } from './skill-visibility-store.js';
import { readTokenBurdenSettings } from './token-burden-settings.js';
import type { Settings, SkillInfo } from './types.js';

/** A user skill under the fixture's agent dir, as loadAllSkills reports it. */
function makeSkill(
  f: Fixture,
  name: string,
  filePath: string,
  options: { allPaths?: string[]; mode?: DisableMode } = {},
): SkillInfo {
  const mode = options.mode ?? DisableMode.ENABLED;
  const allPaths = options.allPaths ?? [filePath];
  return {
    name,
    description: `${name} description`,
    filePath,
    locations: allPaths.map((p) => ({
      filePath: p,
      enabled: mode !== DisableMode.DISABLED,
      enabledWithoutExclusions: true,
      exclusion: { kind: 'settings', scope: SettingsScope.USER, baseDir: f.tmpDir },
    })),
    mode,
    tokens: 100,
    hasDuplicates: allPaths.length > 1,
  };
}

/** Save one change as the overlay does: apply it, then commit the skill's saved mode. */
function save(f: Fixture, byName: Map<string, SkillInfo>, name: string, mode: DisableMode): void {
  f.store.applyChanges(new Map([[name, mode]]), byName);
  const skill = byName.get(name);
  if (skill) {
    skill.mode = mode;
  }
}

function isDisableEntry(entry: string): boolean {
  return entry.startsWith('-');
}

interface Fixture {
  tmpDir: string;
  settingsPath: string;
  stateFilePath: string;
  store: SkillVisibilityStore;
}

const fixtures: Fixture[] = [];

function fixture(): Fixture {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'visibility-store-'));
  const settingsPath = path.join(tmpDir, 'settings.json');
  const stateFilePath = path.join(tmpDir, 'pi-token-burden.json');
  const created = {
    tmpDir,
    settingsPath,
    stateFilePath,
    store: new SkillVisibilityStore(settingsPath, stateFilePath, tmpDir),
  };
  fixtures.push(created);
  return created;
}

function writeSkill(f: Fixture, name: string, frontmatterExtra = ''): string {
  const skillDir = path.join(f.tmpDir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(
    skillPath,
    `---\nname: ${name}\ndescription: test\n${frontmatterExtra}---\n\nBody.\n`,
  );
  return skillPath;
}

function invocation(f: Fixture): ReadonlyMap<string, boolean> {
  return readTokenBurdenSettings(f.stateFilePath).settings.skillInvocation;
}

afterEach(() => {
  for (const created of fixtures.splice(0)) {
    fs.rmSync(created.tmpDir, { recursive: true, force: true });
  }
});

describe('loadSettings() / saveSettings()', () => {
  it('returns an empty object when the file does not exist', () => {
    expect(loadSettings(fixture().settingsPath)).toStrictEqual({});
  });

  it('round-trips settings through save and load', () => {
    const { settingsPath } = fixture();
    const original: Settings = { skills: ['-some/path', 'other/path'] };
    saveSettings(original, settingsPath);
    expect(loadSettings(settingsPath)).toStrictEqual(original);
  });

  it('preserves other keys when saving', () => {
    const { settingsPath } = fixture();
    saveSettings({ skills: ['-path'], packages: ['some-package'], theme: 'dark' }, settingsPath);
    const loaded = loadSettings(settingsPath);
    expect(loaded.packages).toStrictEqual(['some-package']);
    expect(loaded.theme).toBe('dark');
  });

  it('discards malformed known fields while preserving other keys', () => {
    const { settingsPath } = fixture();
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ skills: [1, 'valid'], packages: 'invalid', theme: 'dark' }),
    );
    expect(loadSettings(settingsPath)).toStrictEqual({ theme: 'dark' });
  });
});

describe('skill visibility store: Disabled', () => {
  it('adds -path entries for every duplicate path and removes them when re-enabled', () => {
    const f = fixture();
    const firstPath = writeSkill(f, path.join('first', 'dupe'));
    const secondPath = writeSkill(f, path.join('second', 'dupe'));
    const byName = new Map([
      ['dupe', makeSkill(f, 'dupe', firstPath, { allPaths: [firstPath, secondPath] })],
    ]);

    save(f, byName, 'dupe', DisableMode.DISABLED);
    expect(loadSettings(f.settingsPath).skills?.filter(isDisableEntry)).toHaveLength(2);

    save(f, byName, 'dupe', DisableMode.ENABLED);
    // Re-enabling leaves no residue: an emptied `skills` list is removed.
    expect(loadSettings(f.settingsPath)).toStrictEqual({});
  });

  it('removes relative -path entries based on the settings file directory', () => {
    const f = fixture();
    const skillPath = writeSkill(f, path.join('skills', 'my-skill'));
    saveSettings({ skills: ['-skills/my-skill', 'keep/this'] }, f.settingsPath);

    f.store.applyChanges(
      new Map([['my-skill', DisableMode.MANUAL]]),
      new Map([['my-skill', makeSkill(f, 'my-skill', skillPath, { mode: DisableMode.DISABLED })]]),
    );

    expect(loadSettings(f.settingsPath).skills).toStrictEqual(['keep/this']);
  });

  it('drops the Manual entry when the skill becomes Disabled', () => {
    const f = fixture();
    const skillPath = writeSkill(f, 'my-skill');
    const byName = new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]);

    save(f, byName, 'my-skill', DisableMode.MANUAL);
    save(f, byName, 'my-skill', DisableMode.DISABLED);

    expect(invocation(f)).toStrictEqual(new Map());
  });
});

describe('skill visibility store: Manual and Enabled', () => {
  // Requirement: setting Manual through the overlay leaves the SKILL.md bytes unchanged.
  it('records Manual in pi-token-burden.json and leaves SKILL.md and settings.json alone', () => {
    const f = fixture();
    const skillPath = writeSkill(f, 'my-skill');
    const before = fs.readFileSync(skillPath);
    const byName = new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]);

    f.store.applyChanges(new Map([['my-skill', DisableMode.MANUAL]]), byName);

    expect(invocation(f)).toStrictEqual(new Map([['my-skill', true]]));
    expect(fs.readFileSync(skillPath)).toStrictEqual(before);
    expect(fs.existsSync(f.settingsPath)).toBeFalsy();

    f.store.applyChanges(new Map([['my-skill', DisableMode.ENABLED]]), byName);

    expect(invocation(f)).toStrictEqual(new Map());
    expect(fs.readFileSync(skillPath)).toStrictEqual(before);
  });

  // Requirement: `false` shows an author-Manual skill without touching its file.
  it('records Enabled as false over an author-shipped flag and leaves the file', () => {
    const f = fixture();
    const skillPath = writeSkill(f, 'shipped', 'disable-model-invocation: true\n');
    const before = fs.readFileSync(skillPath);
    const byName = new Map([['shipped', makeSkill(f, 'shipped', skillPath)]]);

    f.store.applyChanges(new Map([['shipped', DisableMode.ENABLED]]), byName);
    expect(invocation(f)).toStrictEqual(new Map([['shipped', false]]));

    f.store.applyChanges(new Map([['shipped', DisableMode.MANUAL]]), byName);
    expect(invocation(f)).toStrictEqual(new Map([['shipped', true]]));
    expect(fs.readFileSync(skillPath)).toStrictEqual(before);
  });

  it('keeps unrelated entries and keys in pi-token-burden.json', () => {
    const f = fixture();
    fs.writeFileSync(
      f.stateFilePath,
      JSON.stringify({ skills: { 'disable-model-invocation': { other: true } }, tools: ['-bash'] }),
    );
    const skillPath = writeSkill(f, 'my-skill');

    f.store.applyChanges(
      new Map([['my-skill', DisableMode.MANUAL]]),
      new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]),
    );

    expect(JSON.parse(fs.readFileSync(f.stateFilePath, 'utf8'))).toStrictEqual({
      skills: { 'disable-model-invocation': { other: true, 'my-skill': true } },
      tools: ['-bash'],
    });
  });

  // F3: the settings.json -path write runs under Pi's lock; on failure the map change is undone.
  it('fails while Pi holds the settings.json lock and restores the earlier map entry', () => {
    const f = fixture();
    const skillPath = writeSkill(f, 'my-skill');
    fs.writeFileSync(
      f.stateFilePath,
      JSON.stringify({ skills: { 'disable-model-invocation': { 'my-skill': true, other: true } } }),
    );
    saveSettings({ theme: 'dark' }, f.settingsPath);
    fs.mkdirSync(`${f.settingsPath}.lock`);

    expect(() => {
      f.store.applyChanges(
        new Map([['my-skill', DisableMode.DISABLED]]),
        new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]),
      );
    }).toThrow(/Cannot lock .*settings\.json/);
    expect(loadSettings(f.settingsPath)).toStrictEqual({ theme: 'dark' });
    expect(invocation(f)).toStrictEqual(
      new Map([
        ['my-skill', true],
        ['other', true],
      ]),
    );
  });

  // F3a: a failed save never undoes a change another session made meanwhile; the
  // whole save holds the pi-token-burden.json lock, so the other writer waits.
  it('does not roll back a map change another process made during a failed save', async () => {
    const f = fixture();
    const skillPath = writeSkill(f, 'my-skill');
    saveSettings({ theme: 'dark' }, f.settingsPath);
    fs.mkdirSync(`${f.settingsPath}.lock`);
    const lock = `${f.stateFilePath}.lock`;
    // The other session: after 300 ms, take the lock (waiting for it) and set my-skill to false.
    const other = spawn(process.execPath, [
      '-e',
      `const fs = require('node:fs');
       const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
       sleep(300);
       for (let i = 0; ; i++) { try { fs.mkdirSync(${JSON.stringify(lock)}); break; } catch { if (i > 400) process.exit(2); sleep(10); } }
       fs.writeFileSync(${JSON.stringify(f.stateFilePath)}, JSON.stringify({ skills: { 'disable-model-invocation': { 'my-skill': false } } }));
       fs.rmSync(${JSON.stringify(lock)}, { recursive: true });`,
    ]);
    const exited = new Promise<number | null>((resolve) => {
      other.on('exit', resolve);
    });

    expect(() => {
      f.store.applyChanges(
        new Map([['my-skill', DisableMode.MANUAL]]),
        new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]),
      );
    }).toThrow(/Cannot lock/);
    expect(await exited).toBe(0);

    expect(invocation(f)).toStrictEqual(new Map([['my-skill', false]]));
  });

  // F3a: two overlay saves never interleave; a Manual save and a Disabled save of the
  // same skill end in one of those two states, never in Enabled.
  it('serializes a Disabled save that starts while a Manual save is under way', () => {
    const f = fixture();
    const skillPath = writeSkill(f, 'my-skill');
    const byName = new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]);
    const settingsLock = `${f.settingsPath}.lock`;
    const realMkdir = fsModule.mkdirSync;
    let otherSave: 'not-run' | 'running' | 'saved' | 'refused' = 'not-run';
    // The other save runs when the Manual save goes for the settings.json lock.
    fsModule.mkdirSync = (
      target: fs.PathLike,
      options?: fs.Mode | fs.MakeDirectoryOptions | null,
    ): string | undefined => {
      if (String(target) === settingsLock && otherSave === 'not-run') {
        otherSave = 'running';
        try {
          f.store.applyChanges(new Map([['my-skill', DisableMode.DISABLED]]), byName);
          otherSave = 'saved';
        } catch (error) {
          expect(String(error)).toMatch(/Cannot lock .*pi-token-burden\.json/);
          otherSave = 'refused';
        }
      }
      return realMkdir(target, options);
    };
    syncBuiltinESMExports();
    try {
      f.store.applyChanges(new Map([['my-skill', DisableMode.MANUAL]]), byName);
    } finally {
      fsModule.mkdirSync = realMkdir;
      syncBuiltinESMExports();
    }

    expect(['saved', 'refused']).toContain(otherSave);
    const disabledEntries = (loadSettings(f.settingsPath).skills ?? []).filter(isDisableEntry);
    const manual = { map: [['my-skill', true]], disabledEntries: 0 };
    const disabled = { map: [], disabledEntries: 1 };
    expect([manual, disabled]).toContainEqual({
      map: [...invocation(f)],
      disabledEntries: disabledEntries.length,
    });
  });

  it('fails without writing anything when pi-token-burden.json has an error', () => {
    const f = fixture();
    fs.writeFileSync(f.stateFilePath, '{ broken');
    const skillPath = writeSkill(f, 'my-skill');

    expect(() => {
      f.store.applyChanges(
        new Map([['my-skill', DisableMode.MANUAL]]),
        new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]),
      );
    }).toThrow(/has an error/);
    expect(fs.readFileSync(f.stateFilePath, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(f.settingsPath)).toBeFalsy();
  });
});

describe('skill visibility store: scope files', () => {
  function projectSkill(f: Fixture, name: string, mode = DisableMode.ENABLED): SkillInfo {
    const skillPath = writeSkill(f, path.join('project', '.pi', 'skills', name));
    return {
      ...makeSkill(f, name, skillPath, { mode }),
      locations: [
        {
          filePath: skillPath,
          enabled: mode !== DisableMode.DISABLED,
          enabledWithoutExclusions: true,
          exclusion: {
            kind: 'settings',
            scope: SettingsScope.PROJECT,
            baseDir: path.join(f.tmpDir, 'project', '.pi'),
          },
        },
      ],
    };
  }

  // Pi reads .pi/settings.json only in a trusted project: never write it otherwise.
  it('refuses a project skill without a trusted project settings file and writes nothing', () => {
    const f = fixture();
    const skill = projectSkill(f, 'proj');

    expect(() => {
      f.store.applyChanges(new Map([['proj', DisableMode.DISABLED]]), new Map([['proj', skill]]));
    }).toThrow(/trusted project/);
    expect(fs.existsSync(f.settingsPath)).toBeFalsy();
    expect(fs.existsSync(path.join(f.tmpDir, 'project', '.pi', 'settings.json'))).toBeFalsy();
  });

  // A settings file Pi cannot parse is never replaced by a save.
  it('fails without overwriting a settings file that is not valid JSON', () => {
    const f = fixture();
    fs.writeFileSync(f.settingsPath, '{ "theme": "dark", ');
    const skillPath = writeSkill(f, 'my-skill');

    expect(() => {
      f.store.applyChanges(
        new Map([['my-skill', DisableMode.DISABLED]]),
        new Map([['my-skill', makeSkill(f, 'my-skill', skillPath)]]),
      );
    }).toThrow(/not valid JSON/);
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe('{ "theme": "dark", ');
  });

  // One save, two files: when the project file cannot be written, the user file is put back.
  it('restores the user settings when writing the project settings fails', () => {
    const f = fixture();
    const skill = projectSkill(f, 'proj', DisableMode.DISABLED);
    const projectSettingsPath = path.join(f.tmpDir, 'project', '.pi', 'settings.json');
    const legacy = `-${path.dirname(skill.filePath)}`;
    saveSettings({ skills: [legacy, 'keep/this'] }, f.settingsPath);
    const userBefore = fs.readFileSync(f.settingsPath, 'utf8');
    // Another key keeps the file from being emptied, which would remove it instead.
    fs.writeFileSync(projectSettingsPath, JSON.stringify({ skills: [legacy], theme: 'dark' }));
    fs.chmodSync(projectSettingsPath, 0o444);
    const store = new SkillVisibilityStore(
      f.settingsPath,
      f.stateFilePath,
      f.tmpDir,
      projectSettingsPath,
    );

    try {
      expect(() => {
        store.applyChanges(new Map([['proj', DisableMode.ENABLED]]), new Map([['proj', skill]]));
      }).toThrow(/Failed to save settings/);
    } finally {
      fs.chmodSync(projectSettingsPath, 0o644);
    }
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(userBefore);
  });

  // F7: a write that fails after truncating its file (disk full) must not leave it truncated.
  it.each(['user', 'project'] as const)(
    'restores every settings file when the %s settings write truncates and fails',
    (failing) => {
      const f = fixture();
      const skill = projectSkill(f, 'proj', DisableMode.DISABLED);
      const projectSettingsPath = path.join(f.tmpDir, 'project', '.pi', 'settings.json');
      const legacy = `-${path.dirname(skill.filePath)}`;
      saveSettings({ skills: [legacy, 'keep/this'] }, f.settingsPath);
      fs.writeFileSync(
        projectSettingsPath,
        JSON.stringify({ skills: ['-skills/proj'], theme: 'dark' }),
      );
      fs.writeFileSync(
        f.stateFilePath,
        JSON.stringify({ skills: { 'disable-model-invocation': { proj: true } } }),
      );
      const before = [f.settingsPath, projectSettingsPath, f.stateFilePath].map((file) =>
        fs.readFileSync(file, 'utf8'),
      );
      const failingPath = failing === 'user' ? f.settingsPath : projectSettingsPath;
      const store = new SkillVisibilityStore(
        f.settingsPath,
        f.stateFilePath,
        f.tmpDir,
        projectSettingsPath,
      );
      const realWrite = fsModule.writeFileSync;
      let failed = false;
      fsModule.writeFileSync = (...args: Parameters<typeof fs.writeFileSync>): void => {
        if (!failed && String(args[0]) === failingPath) {
          failed = true;
          realWrite(failingPath, '');
          throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
            code: 'ENOSPC',
          });
        }
        realWrite(...args);
      };
      syncBuiltinESMExports();
      try {
        expect(() => {
          store.applyChanges(new Map([['proj', DisableMode.ENABLED]]), new Map([['proj', skill]]));
        }).toThrow(/Failed to save settings: ENOSPC/);
      } finally {
        fsModule.writeFileSync = realWrite;
        syncBuiltinESMExports();
      }
      expect(failed).toBe(true);
      expect(
        [f.settingsPath, projectSettingsPath, f.stateFilePath].map((file) =>
          fs.readFileSync(file, 'utf8'),
        ),
      ).toStrictEqual(before);
    },
  );
});
