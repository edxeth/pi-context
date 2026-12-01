import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import fc from 'fast-check';

import {
  parseTokenBurdenSettings,
  readTokenBurdenSettings,
  serializeTokenBurdenSettings,
  tokenBurdenSettingsPath,
  updateTokenBurdenSettings,
} from './token-burden-settings.js';
import type { TokenBurdenSettings } from './types.js';

const FILE = '/agent/pi-token-burden.json';

function withTempDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-burden-settings-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function levels(text: string): string[] {
  return parseTokenBurdenSettings(text, FILE).problems.map((problem) => problem.level);
}

describe('token burden settings file', () => {
  it('lives in the agent directory as pi-token-burden.json', () => {
    expect(tokenBurdenSettingsPath('/agent')).toBe(FILE);
  });

  it('decodes the documented shape', () => {
    const { settings, problems } = parseTokenBurdenSettings(
      JSON.stringify({
        skills: { 'disable-model-invocation': { 'pen-design': true, 'evidence-of-work': false } },
        tools: ['-mcpScript'],
      }),
      FILE,
    );

    expect(problems).toStrictEqual([]);
    expect([...settings.skillInvocation]).toStrictEqual([
      ['pen-design', true],
      ['evidence-of-work', false],
    ]);
    expect(settings.disabledTools).toStrictEqual(['mcpScript']);
  });

  it('treats a missing file as no settings and no problem', () => {
    withTempDir((dir) => {
      const result = readTokenBurdenSettings(path.join(dir, 'pi-token-burden.json'));
      expect(result.problems).toStrictEqual([]);
      expect(result.settings.skillInvocation.size).toBe(0);
      expect(result.settings.disabledTools).toStrictEqual([]);
    });
  });

  // Requirement: invalid JSON is an error and nothing from the file applies.
  it('reports invalid JSON as an error and applies nothing', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'pi-token-burden.json');
      fs.writeFileSync(file, '{ "tools": ["-bash"], ');
      const result = readTokenBurdenSettings(file);
      expect(result.problems.map((problem) => problem.level)).toStrictEqual(['error']);
      expect(result.problems[0]?.message).toContain(file);
      expect(result.settings.disabledTools).toStrictEqual([]);
    });
  });

  it('reports a value of the wrong type as an error and applies nothing from the file', () => {
    for (const data of [
      [],
      { skills: [] },
      { skills: { 'disable-model-invocation': ['a'] } },
      { skills: { 'disable-model-invocation': { a: 'true' } }, tools: ['-bash'] },
      { tools: '-bash' },
    ]) {
      const { settings, problems } = parseTokenBurdenSettings(JSON.stringify(data), FILE);
      expect(problems.map((problem) => problem.level)).toContain('error');
      expect(settings.skillInvocation.size).toBe(0);
      expect(settings.disabledTools).toStrictEqual([]);
    }
  });

  // Requirement: an unknown key is a warning, so a misspelled key is visible.
  it('warns about unknown keys and still applies the known ones', () => {
    const text = JSON.stringify({
      skill: {},
      skills: { 'disable-model-invocations': {}, 'disable-model-invocation': { a: true } },
    });
    expect(levels(text)).toStrictEqual(['warning', 'warning']);
    const { problems, settings } = parseTokenBurdenSettings(text, FILE);
    expect(problems.map((problem) => problem.message).join('\n')).toMatch(
      /unknown key "skill"[\s\S]*unknown key "skills.disable-model-invocations"/,
    );
    expect(settings.skillInvocation.get('a')).toBeTruthy();
  });

  // Requirement: only "-name" tool entries are valid; others are a warning and ignored.
  it('ignores tools entries that are not -name with a warning', () => {
    const { settings, problems } = parseTokenBurdenSettings(
      JSON.stringify({ tools: ['bash', '-read', 7, '-', '-read'] }),
      FILE,
    );
    expect(problems.map((problem) => problem.level)).toStrictEqual([
      'warning',
      'warning',
      'warning',
    ]);
    expect(settings.disabledTools).toStrictEqual(['read']);
  });

  it('keeps unknown keys and ignored tools entries when it writes', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'pi-token-burden.json');
      fs.writeFileSync(
        file,
        JSON.stringify({ note: 'mine', skills: { other: 1 }, tools: ['bash', '-read'] }),
      );

      updateTokenBurdenSettings(file, (current) => ({
        skillInvocation: new Map([['pen-design', true]]),
        disabledTools: [...current.disabledTools, 'edit'],
      }));

      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toStrictEqual({
        note: 'mine',
        skills: { other: 1, 'disable-model-invocation': { 'pen-design': true } },
        tools: ['bash', '-read', '-edit'],
      });
    });
  });

  it('creates the file and its directory on the first write', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'nested', 'pi-token-burden.json');
      updateTokenBurdenSettings(file, (current) => ({ ...current, disabledTools: ['bash'] }));
      expect(readTokenBurdenSettings(file).settings.disabledTools).toStrictEqual(['bash']);
    });
  });

  // A file the user is editing must not be replaced while it has an error.
  it('refuses to write over a file that has an error and leaves its bytes', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'pi-token-burden.json');
      fs.writeFileSync(file, '{ broken');
      expect(() => {
        updateTokenBurdenSettings(file, (current) => current);
      }).toThrow(/has an error/);
      expect(fs.readFileSync(file, 'utf8')).toBe('{ broken');
    });
  });

  // F3: concurrent sessions serialize on the lock; a held lock fails the update.
  it('does not write while the settings file lock is held', () => {
    withTempDir((dir) => {
      const file = path.join(dir, 'pi-token-burden.json');
      fs.writeFileSync(file, '{"tools":["-read"]}');
      fs.mkdirSync(`${file}.lock`);
      expect(() => {
        updateTokenBurdenSettings(file, (current) => ({ ...current, disabledTools: ['bash'] }));
      }).toThrow(/Cannot lock/);
      expect(fs.readFileSync(file, 'utf8')).toBe('{"tools":["-read"]}');
    });
  });

  it('round-trips valid settings through serialize and parse', () => {
    const settingsArbitrary: fc.Arbitrary<TokenBurdenSettings> = fc.record({
      skillInvocation: fc
        .uniqueArray(fc.tuple(fc.string(), fc.boolean()), { selector: ([name]) => name })
        .map((entries) => new Map(entries)),
      disabledTools: fc.uniqueArray(fc.string({ minLength: 1 })),
    });

    fc.assert(
      fc.property(settingsArbitrary, (settings) => {
        const parsed = parseTokenBurdenSettings(serializeTokenBurdenSettings(settings), FILE);
        expect(parsed.problems).toStrictEqual([]);
        // Map equality ignores order: JSON objects put integer-like keys first.
        expect(parsed.settings.skillInvocation).toStrictEqual(settings.skillInvocation);
        expect(parsed.settings.disabledTools).toStrictEqual(settings.disabledTools);
      }),
    );
  });
});
