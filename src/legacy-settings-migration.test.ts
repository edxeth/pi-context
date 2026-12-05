import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import fc from 'fast-check';

import { migrateLegacySettings, removeLegacyManualLine } from './legacy-settings-migration.js';
import { readTokenBurdenSettings } from './token-burden-settings.js';

/**
 * The frontmatter writer of pi-token-burden 0.6.5 (`setFrontmatterField`),
 * verbatim, which wrote the lines the migration removes.
 */
function legacySetFrontmatterField(content: string, key: string, value: string): string {
  if (!content.startsWith('---')) {
    return `---\n${key}: ${value}\n---\n${content}`;
  }

  const endIndex = content.indexOf('\n---', 3);
  if (endIndex === -1) {
    return `---\n${key}: ${value}\n---\n${content}`;
  }

  const frontmatter = content.slice(4, endIndex);
  const rest = content.slice(endIndex + 4);
  const lines = frontmatter.split('\n');

  let found = false;
  for (const [index, line] of lines.entries()) {
    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) {
      continue;
    }

    const lineKey = line.slice(0, colonIndex).trim();
    if (lineKey === key) {
      lines[index] = `${key}: ${value}`;
      found = true;
      break;
    }
  }

  if (!found) {
    lines.push(`${key}: ${value}`);
  }

  return `---\n${lines.join('\n')}\n---${rest}`;
}

function writeLegacyLine(content: string): string {
  return legacySetFrontmatterField(content, 'disable-model-invocation', 'true');
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args],
    { cwd, encoding: 'utf8' },
  );
}

const AUTHOR_SKILL = '---\nname: NAME\ndescription: Author text.\n---\n\n# Body\n';

interface Fixture {
  root: string;
  agentDir: string;
  settingsPath: string;
  stateFilePath: string;
  skillFiles: Map<string, string>;
}

function makeFixture(settings: Record<string, unknown>): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-burden-migration-'));
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const settingsPath = path.join(agentDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  return {
    root,
    agentDir,
    settingsPath,
    stateFilePath: path.join(agentDir, 'pi-token-burden.json'),
    skillFiles: new Map(),
  };
}

/** A skill directory, as a Git checkout when `commit` says what HEAD holds. */
function addSkill(
  fixture: Fixture,
  name: string,
  options: { commit?: 'without-line' | 'with-line'; legacyLine: boolean },
): string {
  const dir = path.join(fixture.root, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'SKILL.md');
  const authored = AUTHOR_SKILL.replace('NAME', name);
  const committed = options.commit === 'with-line' ? writeLegacyLine(authored) : authored;
  fs.writeFileSync(filePath, committed);
  if (options.commit) {
    git(dir, 'init', '-q');
    git(dir, 'add', 'SKILL.md');
    git(dir, 'commit', '-q', '-m', 'skill');
  }
  if (options.legacyLine && options.commit !== 'with-line') {
    fs.writeFileSync(filePath, writeLegacyLine(authored));
  }
  fixture.skillFiles.set(name, filePath);
  return filePath;
}

async function migrate(fixture: Fixture) {
  return migrateLegacySettings({
    settingsPath: fixture.settingsPath,
    stateFilePath: fixture.stateFilePath,
    discoverSkillFiles: () => Promise.resolve(fixture.skillFiles),
  });
}

const fixtures: Fixture[] = [];
function fixture(settings: Record<string, unknown>): Fixture {
  const created = makeFixture(settings);
  fixtures.push(created);
  return created;
}

afterEach(() => {
  for (const created of fixtures.splice(0)) {
    fs.rmSync(created.root, { recursive: true, force: true });
  }
});

describe('legacy settings migration', () => {
  it('moves both old keys into pi-token-burden.json and removes them from settings.json', async () => {
    const f = fixture({
      theme: 'dark',
      skills: ['-skills/unused', 'extra/path'],
      tokenBurdenManualSkills: ['pen-design', 'gone'],
      tokenBurdenDisabledTools: ['bash', 'bash', 'mcpScript'],
    });

    const report = await migrate(f);

    expect(report.migrated).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(f.stateFilePath, 'utf8'))).toStrictEqual({
      skills: { 'disable-model-invocation': { 'pen-design': true, gone: true } },
      tools: ['-bash', '-mcpScript'],
    });
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(
      JSON.stringify({ theme: 'dark', skills: ['-skills/unused', 'extra/path'] }, null, 2),
    );
  });

  it('keeps an entry already in pi-token-burden.json', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['pen-design'] });
    fs.writeFileSync(
      f.stateFilePath,
      JSON.stringify({ skills: { 'disable-model-invocation': { 'pen-design': false } } }),
    );

    await migrate(f);

    expect(readTokenBurdenSettings(f.stateFilePath).settings.skillInvocation).toStrictEqual(
      new Map([['pen-design', false]]),
    );
  });

  // Requirement: the old line goes; the author's bytes come back exactly.
  it('removes the old line from a skill outside Git and restores the author bytes', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['plain'] });
    const filePath = addSkill(f, 'plain', { legacyLine: true });

    const report = await migrate(f);

    expect(report.cleanedFiles).toStrictEqual([filePath]);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(AUTHOR_SKILL.replace('NAME', 'plain'));
  });

  it('removes the old line when the Git HEAD version lacks it, leaving a clean tree', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['pen-design'] });
    const filePath = addSkill(f, 'pen-design', { commit: 'without-line', legacyLine: true });
    expect(git(path.dirname(filePath), 'status', '--short')).not.toBe('');

    const report = await migrate(f);

    expect(report.problems).toStrictEqual([]);
    expect(report.cleanedFiles).toStrictEqual([filePath]);
    expect(git(path.dirname(filePath), 'status', '--short')).toBe('');
  });

  // Requirement: an author-shipped flag stays, proven by the committed HEAD version.
  it('leaves the line the Git HEAD version ships, also behind a symlink', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['shipped'] });
    const realFile = addSkill(f, 'shipped', { commit: 'with-line', legacyLine: true });
    const link = path.join(f.root, 'linked-skills');
    fs.symlinkSync(path.dirname(realFile), link);
    f.skillFiles.set('shipped', path.join(link, 'SKILL.md'));
    const before = fs.readFileSync(realFile);

    const report = await migrate(f);

    expect(report.authorShippedFiles).toStrictEqual([path.join(link, 'SKILL.md')]);
    expect(report.cleanedFiles).toStrictEqual([]);
    expect(fs.readFileSync(realFile)).toStrictEqual(before);
    expect(fs.lstatSync(link).isSymbolicLink()).toBeTruthy();
  });

  it('reports a file it cannot clean and still migrates the rest', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['missing', 'plain'] });
    f.skillFiles.set('missing', path.join(f.root, 'nowhere', 'SKILL.md'));
    const filePath = addSkill(f, 'plain', { legacyLine: true });

    const report = await migrate(f);

    expect(report.migrated).toBeTruthy();
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.message).toContain('nowhere');
    expect(report.cleanedFiles).toStrictEqual([filePath]);
  });

  it('does nothing on a second run', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['plain'], tokenBurdenDisabledTools: ['bash'] });
    const filePath = addSkill(f, 'plain', { legacyLine: true });
    await migrate(f);
    const files = [f.settingsPath, f.stateFilePath, filePath];
    const snapshot = files.map((file) => [fs.readFileSync(file), fs.statSync(file).mtimeMs]);

    const report = await migrate(f);

    expect(report).toStrictEqual({
      migrated: false,
      cleanedFiles: [],
      authorShippedFiles: [],
      problems: [],
    });
    expect(files.map((file) => [fs.readFileSync(file), fs.statSync(file).mtimeMs])).toStrictEqual(
      snapshot,
    );
  });

  it('keeps the old keys when pi-token-burden.json has an error', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['plain'] });
    const filePath = addSkill(f, 'plain', { legacyLine: true });
    fs.writeFileSync(f.stateFilePath, '{ broken');
    const settingsBefore = fs.readFileSync(f.settingsPath, 'utf8');
    const skillBefore = fs.readFileSync(filePath, 'utf8');

    const report = await migrate(f);

    expect(report.migrated).toBeFalsy();
    // F9: the file's own error, identical to the session's settings check, plus why keys stay.
    const fileProblems = readTokenBurdenSettings(f.stateFilePath).problems;
    expect(report.problems.slice(0, fileProblems.length)).toStrictEqual(fileProblems);
    expect(
      report.problems.slice(fileProblems.length).map((p) => [p.level, p.message]),
    ).toStrictEqual([
      ['warning', `The old keys stay in ${f.settingsPath} until ${f.stateFilePath} is fixed`],
    ]);
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(settingsBefore);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(skillBefore);
  });
});

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

/** Put a git wrapper first on PATH for one test; `script` runs before the real git. */
function withGitWrapper(root: string, script: string): () => void {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${script}\nexec "${REAL_GIT}" "$@"\n`, {
    mode: 0o755,
  });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved ?? ''}`;
  return () => {
    process.env.PATH = saved;
  };
}

describe('legacy settings migration: failure and concurrency boundaries', () => {
  // F1: a Git failure other than a proven absence leaves the file alone and is reported.
  it('leaves the file and reports when Git cannot read the HEAD version', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['shipped'] });
    const filePath = addSkill(f, 'shipped', { commit: 'with-line', legacyLine: true });
    const before = fs.readFileSync(filePath);
    const restore = withGitWrapper(
      f.root,
      'case " $* " in *" cat-file blob "*) echo "fatal: simulated" >&2; exit 2;; esac',
    );
    try {
      const report = await migrate(f);
      expect(report.cleanedFiles).toStrictEqual([]);
      expect(report.problems.map((problem) => problem.message).join()).toContain('simulated');
      expect(fs.readFileSync(filePath)).toStrictEqual(before);
    } finally {
      restore();
    }
  });

  // F1 (owner decision): only a readable HEAD commit without the path proves absence;
  // an unborn branch proves nothing, so that file is skipped and reported.
  it('treats a file as not in HEAD only when a readable HEAD commit proves it', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['untracked', 'unborn'] });
    const tracked = addSkill(f, 'untracked', { commit: 'without-line', legacyLine: true });
    const untracked = path.join(path.dirname(tracked), 'nested', 'SKILL.md');
    fs.mkdirSync(path.dirname(untracked));
    fs.writeFileSync(untracked, writeLegacyLine(AUTHOR_SKILL.replace('NAME', 'untracked')));
    f.skillFiles.set('untracked', untracked);
    const unborn = addSkill(f, 'unborn', { legacyLine: true });
    git(path.dirname(unborn), 'init', '-q');
    const unbornBefore = fs.readFileSync(unborn);

    const report = await migrate(f);

    expect(report.cleanedFiles).toStrictEqual([untracked]);
    expect(report.problems.map((problem) => problem.message)).toStrictEqual([
      expect.stringMatching(new RegExp(`^${unborn}.*\\bHEAD\\b`)),
    ]);
    expect(fs.readFileSync(unborn)).toStrictEqual(unbornBefore);
  });

  // F1: HEAD names a commit whose object is missing; that proves nothing about the
  // author's line, so the file stays and the reason is reported.
  it('leaves the file and reports when the HEAD commit object is missing', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['shipped'] });
    const filePath = addSkill(f, 'shipped', { commit: 'with-line', legacyLine: true });
    const dir = path.dirname(filePath);
    const head = git(dir, 'rev-parse', 'HEAD').trim();
    fs.rmSync(path.join(dir, '.git', 'objects', head.slice(0, 2), head.slice(2)));
    const before = fs.readFileSync(filePath);

    const report = await migrate(f);

    expect(report.cleanedFiles).toStrictEqual([]);
    expect(report.authorShippedFiles).toStrictEqual([]);
    expect(report.problems.map((problem) => problem.message)).toStrictEqual([
      expect.stringMatching(new RegExp(`^${filePath}.*\\bHEAD\\b`)),
    ]);
    expect(fs.readFileSync(filePath)).toStrictEqual(before);
  });

  // F2: an edit saved while Git runs is never overwritten with the stale snapshot.
  it('skips and reports a file that changed while the migration ran', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['pen-design'] });
    const filePath = addSkill(f, 'pen-design', { commit: 'without-line', legacyLine: true });
    const restore = withGitWrapper(
      f.root,
      `[ -e "${filePath}.done" ] || { printf 'editor save\\n' >> "${filePath}"; touch "${filePath}.done"; }`,
    );
    try {
      const report = await migrate(f);
      expect(report.cleanedFiles).toStrictEqual([]);
      expect(report.problems.map((problem) => problem.message).join()).toContain('conflict');
      expect(fs.readFileSync(filePath, 'utf8')).toMatch(
        /disable-model-invocation: true[\s\S]*editor save\n$/,
      );
    } finally {
      restore();
    }
  });

  // F3: the final settings.json read-modify-write takes Pi's lock or does not happen.
  it('keeps the old keys and reports while Pi holds the settings.json lock', async () => {
    const f = fixture({ theme: 'dark', tokenBurdenDisabledTools: ['bash'] });
    const before = fs.readFileSync(f.settingsPath, 'utf8');
    fs.mkdirSync(`${f.settingsPath}.lock`);

    const report = await migrate(f);

    expect(report.migrated).toBeFalsy();
    expect(report.problems.map((problem) => problem.message).join()).toMatch(/Cannot lock/);
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(before);
  });
});

describe('legacy settings migration: lock order (F3a)', () => {
  // F3a: the final settings.json write holds the pi-token-burden.json lock first,
  // then the settings.json lock, like an overlay save; otherwise it does not happen.
  it('keeps the old keys while another session holds the pi-token-burden.json lock', async () => {
    const f = fixture({ theme: 'dark', tokenBurdenManualSkills: ['pen-design'] });
    addSkill(f, 'pen-design', { commit: 'without-line', legacyLine: true });
    const stateLock = `${f.stateFilePath}.lock`;
    // Another session takes the lock while the migration is checking Git.
    const restore = withGitWrapper(f.root, `mkdir "${stateLock}" 2>/dev/null || true`);
    try {
      const before = fs.readFileSync(f.settingsPath, 'utf8');

      const report = await migrate(f);

      expect(report.migrated).toBeFalsy();
      expect(report.problems.map((problem) => problem.message).join()).toMatch(
        /Cannot lock .*pi-token-burden\.json/,
      );
      expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(before);
      expect(fs.existsSync(`${f.settingsPath}.lock`)).toBeFalsy();
    } finally {
      restore();
    }
  });
});

describe('legacy settings migration: CRLF skills (F4)', () => {
  const CRLF_SKILL = '---\r\nname: crlf\r\ndescription: Author text.\r\n---\r\n\r\n# Body\r\n';

  it('restores the exact HEAD bytes when HEAD proves the file is the old writer output', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['crlf'] });
    const dir = path.join(f.root, 'skills', 'crlf');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'SKILL.md');
    fs.writeFileSync(filePath, CRLF_SKILL);
    git(dir, 'init', '-q');
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'add', 'SKILL.md');
    git(dir, 'commit', '-q', '-m', 'skill');
    fs.writeFileSync(filePath, writeLegacyLine(CRLF_SKILL));
    f.skillFiles.set('crlf', filePath);

    const report = await migrate(f);

    expect(report.cleanedFiles).toStrictEqual([filePath]);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(CRLF_SKILL);
    expect(git(dir, 'status', '--short')).toBe('');
  });

  it('skips and reports a CRLF file Git cannot vouch for', async () => {
    const f = fixture({ tokenBurdenManualSkills: ['crlf'] });
    const dir = path.join(f.root, 'skills', 'crlf');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'SKILL.md');
    const written = writeLegacyLine(CRLF_SKILL);
    fs.writeFileSync(filePath, written);
    f.skillFiles.set('crlf', filePath);

    const report = await migrate(f);

    expect(report.cleanedFiles).toStrictEqual([]);
    expect(report.problems.map((problem) => problem.message).join()).toContain('CRLF');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(written);
  });
});

describe('removeLegacyManualLine', () => {
  it('leaves other values of the key and files without frontmatter', () => {
    const quoted = "---\nname: a\ndisable-model-invocation: 'true'\n---\n";
    expect(removeLegacyManualLine(quoted)).toBe(quoted);
    expect(removeLegacyManualLine('# no frontmatter')).toBe('# no frontmatter');
  });

  it('undoes the 0.6.5 writer exactly for any frontmatter without the key', () => {
    const line = fc
      .string({ unit: fc.constantFrom('a', 'b', ':', ' ', '-', 'x') })
      .filter((text) => !text.includes('disable-model-invocation'));
    fc.assert(
      fc.property(fc.array(line, { maxLength: 6 }), fc.string(), (lines, body) => {
        const frontmatter = lines.filter((text) => !text.startsWith('---')).join('\n');
        const original = `---\n${frontmatter}\n---${body}`;
        fc.pre(original.indexOf('\n---', 3) === 4 + frontmatter.length);
        expect(removeLegacyManualLine(writeLegacyLine(original))).toBe(original);
      }),
    );
  });
});
