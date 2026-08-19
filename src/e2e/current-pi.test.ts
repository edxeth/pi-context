import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { TmuxHarness } from './tmux-harness.js';

/**
 * Drift protection: these tests run the overlay against the user's installed
 * current pi (default: ~/.bun/bin/pi, override with PI_E2E_CURRENT_BIN) so the
 * suite validates the pi people actually launch, not only the bundled
 * dev-dependency copy. They skip when that binary is absent (for example CI).
 */
const CURRENT_PI = process.env.PI_E2E_CURRENT_BIN ?? join(homedir(), '.bun', 'bin', 'pi');
const currentPiAvailable = existsSync(CURRENT_PI);

describe.skipIf(!currentPiAvailable)('overlay — current pi', () => {
  let root: string;
  let agentDir: string;
  let home: string;
  let harness: TmuxHarness;

  beforeEach(() => {
    root = mkdtempSync(join('/tmp', 'e2e-current-pi-'));
    // Realistic split layout: agent dir separate from HOME, mirroring
    // ~/.pi/agent vs ~/.agents on a real machine.
    agentDir = join(root, 'agent');
    home = join(root, 'home');
    mkdirSync(join(agentDir, 'skills', 'fixture-agent-skill'), { recursive: true });
    mkdirSync(join(agentDir, 'skills', 'fixture-clobbered-skill'), { recursive: true });
    mkdirSync(join(agentDir, 'skills', 'fixture-visible-skill'), { recursive: true });
    mkdirSync(join(home, '.agents', 'skills', 'fixture-home-skill'), { recursive: true });
    writeFileSync(
      join(agentDir, 'skills', 'fixture-agent-skill', 'SKILL.md'),
      '---\nname: fixture-agent-skill\ndescription: Agent-dir fixture for current-pi e2e.\n---\n\nBody.\n',
    );
    writeFileSync(
      join(home, '.agents', 'skills', 'fixture-home-skill', 'SKILL.md'),
      '---\nname: fixture-home-skill\ndescription: Home fixture for current-pi e2e.\n---\n\nBody.\n',
    );
    writeFileSync(
      join(agentDir, 'skills', 'fixture-visible-skill', 'SKILL.md'),
      '---\nname: fixture-visible-skill\ndescription: Visible fixture for current-pi e2e.\n---\n\nBody.\n',
    );
    // Simulates a `skills update` reinstall that wiped the manual flag.
    writeFileSync(
      join(agentDir, 'skills', 'fixture-clobbered-skill', 'SKILL.md'),
      '---\nname: fixture-clobbered-skill\ndescription: Fresh from registry.\n---\n\nNew body.\n',
    );

    harness = new TmuxHarness({
      sessionName: 'e2e-current-pi',
      agentDir,
      homeDir: home,
      piBin: CURRENT_PI,
      piFlags: ['--no-session', '--provider', 'zai', '--model', 'glm-5-turbo'],
    });
  });

  afterEach(() => {
    harness.stop();
    rmSync(root, { recursive: true, force: true });
  });

  function writeSettings(settings: Record<string, unknown>): void {
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(settings, null, 2));
  }

  function startHarness(): void {
    harness.start();
    harness.waitForReady(120_000, /glm-5-turbo/);
    harness.sendKeys('/token-burden', 'Enter');
    harness.waitFor('Token Burden', 10_000);
  }

  it('renders the overlay and honors the persisted tool denylist', () => {
    writeSettings({ tokenBurdenDisabledTools: ['read'] });
    startHarness();

    for (let i = 0; i < 8; i++) {
      const lines = harness.capture();
      const cursorLine = lines.find((l) => l.includes('▸'));
      if (cursorLine?.includes('Tools [')) {
        break;
      }
      harness.sendKeys('Down');
    }

    const sections = harness.capture().join('\n');
    expect(sections).toMatch(/Tools \[\d+ total, 3 active\]/);
  });

  it('honors disabled skills from settings across both skill locations', () => {
    writeSettings({
      skills: [
        '-skills/fixture-agent-skill',
        '-skills/fixture-clobbered-skill',
        `-${join(home, '.agents', 'skills', 'fixture-home-skill')}`,
      ],
    });
    startHarness();

    const sections = harness.capture().join('\n');
    // Catalog-driven label: pi's model-facing catalog holds exactly the one
    // visible skill. If current pi ignored the settings denylist, both denied
    // fixtures would appear here as visible.
    expect(sections).toMatch(/Agent skills \[1 total, 1 model-visible\]/);
  });

  it('heals a clobbered manual skill back to disable-model-invocation at startup', () => {
    const clobberedPath = join(agentDir, 'skills', 'fixture-clobbered-skill', 'SKILL.md');
    writeSettings({ tokenBurdenManualSkills: ['fixture-clobbered-skill'] });
    expect(readFileSync(clobberedPath, 'utf8')).not.toContain('disable-model-invocation');

    harness.start();
    harness.waitForReady(120_000, /glm-5-turbo/);
    execSync('sleep 2');

    const healed = readFileSync(clobberedPath, 'utf8');
    expect(healed).toContain('disable-model-invocation: true');
    expect(healed).toContain('New body.');
    expect(healed).toContain('Fresh from registry.');
  });
});
