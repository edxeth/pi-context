import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DisableMode } from './enums.js';
import { loadSettings, SkillVisibilityStore } from './skill-visibility-store.js';
import type { Settings, SkillInfo } from './types.js';

function makeSkill(name: string, filePath: string, allPaths?: string[]): SkillInfo {
  return {
    name,
    description: `${name} description`,
    filePath,
    allPaths: allPaths ?? [filePath],
    mode: DisableMode.ENABLED,
    tokens: 100,
    hasDuplicates: (allPaths?.length ?? 1) > 1,
  };
}

function readSettings(settingsPath: string): Settings {
  return loadSettings(settingsPath);
}

function isDisableEntry(entry: string): boolean {
  return entry.startsWith('-');
}

describe('skill visibility store', () => {
  it('persists duplicate Disabled state and removes it when re-enabled', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'visibility-store-'));
    try {
      const settingsPath = path.join(tmpDir, 'settings.json');
      const firstDir = path.join(tmpDir, 'first', 'dupe');
      const secondDir = path.join(tmpDir, 'second', 'dupe');
      const firstPath = path.join(firstDir, 'SKILL.md');
      const secondPath = path.join(secondDir, 'SKILL.md');
      fs.mkdirSync(firstDir, { recursive: true });
      fs.mkdirSync(secondDir, { recursive: true });
      fs.writeFileSync(firstPath, '---\nname: dupe\ndescription: test\n---\n');
      fs.writeFileSync(secondPath, '---\nname: dupe\ndescription: test\n---\n');

      const store = new SkillVisibilityStore(settingsPath, tmpDir);
      const byName = new Map([['dupe', makeSkill('dupe', firstPath, [firstPath, secondPath])]]);

      store.applyChanges(new Map([['dupe', DisableMode.DISABLED]]), byName);
      const disabledEntries = readSettings(settingsPath).skills?.filter(isDisableEntry);
      expect(disabledEntries).toHaveLength(2);

      store.applyChanges(new Map([['dupe', DisableMode.ENABLED]]), byName);
      expect(readSettings(settingsPath).skills?.filter(Boolean)).toStrictEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('manual-skill desired state', () => {
  function setup(): {
    settingsPath: string;
    skillPath: string;
    store: SkillVisibilityStore;
    byName: Map<string, SkillInfo>;
  } {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-state-'));
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(settingsPath, '{}');
    const skillDir = path.join(tmpDir, 'my-skill');
    fs.mkdirSync(skillDir);
    const skillPath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillPath, '---\nname: my-skill\ndescription: test\n---\n\nBody.\n');
    const store = new SkillVisibilityStore(settingsPath, tmpDir);
    const byName = new Map([['my-skill', makeSkill('my-skill', skillPath)]]);
    return { settingsPath, skillPath, store, byName };
  }

  it('records manual skill names in settings and removes them on enable', () => {
    const { settingsPath, skillPath, store, byName } = setup();
    try {
      store.applyChanges(new Map([['my-skill', DisableMode.MANUAL]]), byName);
      expect(SkillVisibilityStore.loadManualSkills(settingsPath)).toEqual(['my-skill']);
      expect(fs.readFileSync(skillPath, 'utf8')).toContain('disable-model-invocation: true');

      store.applyChanges(new Map([['my-skill', DisableMode.ENABLED]]), byName);
      expect(SkillVisibilityStore.loadManualSkills(settingsPath)).toEqual([]);
    } finally {
      fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
    }
  });

  it('drops the manual claim when the skill becomes disabled', () => {
    const { settingsPath, store, byName } = setup();
    try {
      store.applyChanges(new Map([['my-skill', DisableMode.MANUAL]]), byName);
      store.applyChanges(new Map([['my-skill', DisableMode.DISABLED]]), byName);
      expect(SkillVisibilityStore.loadManualSkills(settingsPath)).toEqual([]);
    } finally {
      fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
    }
  });

  it('re-writes the frontmatter flag when an update clobbered it', () => {
    const { settingsPath, skillPath, store, byName } = setup();
    try {
      store.applyChanges(new Map([['my-skill', DisableMode.MANUAL]]), byName);
      // Simulate `skills update` reinstalling the directory wholesale.
      fs.writeFileSync(
        skillPath,
        '---\nname: my-skill\ndescription: fresh from registry\n---\n\nNew body.\n',
      );

      const healed = SkillVisibilityStore.healManualSkills(['my-skill'], byName);

      expect(healed).toBe(1);
      const content = fs.readFileSync(skillPath, 'utf8');
      expect(content).toContain('disable-model-invocation: true');
      expect(content).toContain('New body.');
      expect(content).toContain('fresh from registry');
    } finally {
      fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
    }
  });

  it('leaves intact files untouched and skips unknown names', () => {
    const { settingsPath, skillPath, store, byName } = setup();
    try {
      store.applyChanges(new Map([['my-skill', DisableMode.MANUAL]]), byName);
      const before = fs.readFileSync(skillPath, 'utf8');

      const healed = SkillVisibilityStore.healManualSkills(['my-skill', 'vanished-skill'], byName);

      expect(healed).toBe(0);
      expect(fs.readFileSync(skillPath, 'utf8')).toBe(before);
    } finally {
      fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true });
    }
  });
});
