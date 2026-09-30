import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createIsolatedAgentDir, removeIsolatedAgentDir } from './agent-dir.js';
import { TmuxHarness } from './tmux-harness.js';

function sleepMs(ms: number): void {
  execSync(`sleep ${(ms / 1000).toFixed(3)}`);
}

function navigateToToolsView(harness: TmuxHarness): void {
  for (let i = 0; i < 8; i++) {
    const lines = harness.capture();
    const cursorLine = lines.find((l) => l.includes('▸'));
    if (cursorLine?.includes('Tools [')) {
      break;
    }
    harness.sendKeys('Down');
  }

  harness.sendKeys('Enter');
  harness.waitFor(/Active \(/, 5000);
}

describe('overlay rendering', () => {
  let harness: TmuxHarness;
  let agentDir: string;

  beforeEach(() => {
    agentDir = createIsolatedAgentDir();
    harness = new TmuxHarness({ sessionName: 'e2e-overlay', agentDir });
    harness.start();
    harness.waitForReady(15_000);
    harness.sendKeys('/token-burden', 'Enter');
    harness.waitFor('Token Burden', 10_000);
  });

  afterEach(() => {
    harness.stop();
    removeIsolatedAgentDir(agentDir);
  });

  it('should show title, context bar, stacked bar, and section table', () => {
    const lines = harness.capture();
    const text = lines.join('\n');

    expect(text).toContain('Token Burden');
    expect(text).toContain('tokens');
    // Stacked bar legend
    expect(text).toMatch(/System.*%/);
    expect(text).toMatch(/Skills.*%/);
    // Footer hints
    expect(text).toContain('navigate');
    expect(text).toContain('drill-in');
    expect(text).toContain('esc close');
  });

  it('should show the cursor indicator on the first row', () => {
    const lines = harness.capture();
    const cursorLines = lines.filter((l) => l.includes('▸'));
    expect(cursorLines).toHaveLength(1);
  });

  it('should move cursor down and wrap around', () => {
    const before = harness.capture();
    const sectionCount = before.filter((l) => l.includes('▸') || l.includes('·')).length;

    // Move down to last item
    for (let i = 0; i < sectionCount - 1; i++) {
      harness.sendKeys('Down');
    }

    const atBottom = harness.capture();
    const cursorAtBottom = atBottom.filter((l) => l.includes('▸'));
    expect(cursorAtBottom).toHaveLength(1);

    // Move down one more — should wrap to first
    harness.sendKeys('Down');
    const wrapped = harness.capture();
    const cursorWrapped = wrapped.filter((l) => l.includes('▸'));
    expect(cursorWrapped).toHaveLength(1);
  });

  it('should drill into a section with children and return with esc', () => {
    // Navigate to AGENTS.md section which has drillable children
    for (let i = 0; i < 8; i++) {
      const lines = harness.capture();
      const cursorLine = lines.find((l) => l.includes('▸'));
      if (cursorLine?.includes('AGENTS')) {
        break;
      }
      harness.sendKeys('Down');
    }

    harness.sendKeys('Enter');
    const drilled = harness.waitFor('esc to go back', 5000);
    const text = drilled.join('\n');

    expect(text).toContain('esc to go back');
    // Should show AGENTS.md children
    expect(text).toContain('AGENTS.md');

    // Esc to go back to sections
    harness.sendKeys('Escape');
    const back = harness.waitFor('drill-in', 5000);
    expect(back.join('\n')).toContain('drill-in');
  });

  it('should open a dedicated tools view with Active expanded', () => {
    navigateToToolsView(harness);

    const text = harness.capture().join('\n');

    expect(text).toContain('Active (');
    expect(text).toContain(' tok');
    expect(text).toContain('esc to go back');
    expect(text).not.toContain('/ search');
  });

  it('should close the overlay with esc from sections view', () => {
    harness.sendKeys('Escape');
    sleepMs(500);
    const lines = harness.capture();
    const stillOpen = lines.some((l) => l.includes('Token Burden'));
    expect(stillOpen).toBeFalsy();
  });
});

describe('overlay — tools view with inactive tools', () => {
  let harness: TmuxHarness;
  let agentDir: string;

  beforeEach(() => {
    agentDir = createIsolatedAgentDir();
    // Default catalog, no `--tools` allowlist: pi 0.99+ registers only
    // allowlisted tools, so the inactive counterfactual group requires the
    // default launch (4 active built-ins, 6 registered-but-inactive tools).
    harness = new TmuxHarness({
      sessionName: 'e2e-tools-view',
      agentDir,
    });
    harness.start();
    harness.waitForReady(120_000);
    harness.sendKeys('/token-burden', 'Enter');
    harness.waitFor('Token Burden', 10_000);
    navigateToToolsView(harness);
  });

  afterEach(() => {
    harness.stop();
    removeIsolatedAgentDir(agentDir);
  });

  it('should show inactive tools as a collapsed counterfactual group', () => {
    const collapsed = harness.capture().join('\n');
    expect(collapsed).toContain('Inactive (');
    expect(collapsed).toContain('if enabled');
    // Collapsed group: inactive tools must not render as individual rows.
    expect(collapsed).not.toMatch(/[·▸]\s+codemode\s/);
  });

  it('should expand inactive tools after navigating past active tools', () => {
    for (let i = 0; i < 6; i++) {
      const cursorLine = harness.capture().find((l) => l.includes('▸'));
      if (cursorLine?.includes('Inactive (')) {
        break;
      }
      harness.sendKeys('Down');
    }
    harness.sendKeys('Enter');

    const expanded = harness.waitFor('codemode', 5000).join('\n');
    expect(expanded).toMatch(/codemode\s+\+[\d,]+ tok if enabled/);
  });

  it('should disable the selected active tool for the session', () => {
    harness.waitFor(/Active \(4\)/, 5000);
    const selectedLine = harness.capture().find((l) => l.includes('▸'));
    // The first active row is `edit`, the highest-cost built-in schema.
    expect(selectedLine).toContain('edit');

    // Enter on the selected active tool row disables it
    harness.sendKeys('Enter');

    const disabled = harness.waitFor(/Active \(3\)/, 5000).join('\n');
    expect(disabled).toContain('Inactive (7,');
    expect(disabled).not.toMatch(/[·▸]\s+edit\s+\d+ tok/);
  });

  it('should keep the disabled tool deactivated when the overlay is reopened', () => {
    harness.waitFor(/Active \(4\)/, 5000);
    harness.sendKeys('Enter');
    harness.waitFor(/Active \(3\)/, 5000);

    // Close the overlay fully and reopen: the Tools row must reflect the new active set
    harness.sendKeys('Escape');
    harness.waitFor('esc close', 5000); // back to sections view
    harness.sendKeys('Escape');
    sleepMs(500);
    harness.sendKeys('/token-burden', 'Enter');
    harness.waitFor('Token Burden', 10_000);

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
});

describe('overlay — persisted tool activation', () => {
  const defaultPiFlags = ['--no-session', '--provider', 'zai', '--model', 'glm-4.7'];

  function openOverlayAndNavigateToToolsRow(target: TmuxHarness): void {
    target.sendKeys('/token-burden', 'Enter');
    target.waitFor('Token Burden', 10_000);
    for (let i = 0; i < 8; i++) {
      const lines = target.capture();
      const cursorLine = lines.find((l) => l.includes('▸'));
      if (cursorLine?.includes('Tools [')) {
        break;
      }
      target.sendKeys('Down');
    }
  }

  it('keeps a tool disabled across pi restarts', () => {
    const agentDir = createIsolatedAgentDir();
    const first = new TmuxHarness({
      sessionName: 'e2e-tools-persist-1',
      agentDir,
      piFlags: defaultPiFlags,
    });
    try {
      first.start();
      first.waitForReady(120_000);
      openOverlayAndNavigateToToolsRow(first);
      first.sendKeys('Enter');
      const activeLine = first.waitFor(/Active \(\d+\)/, 5000).join('\n');
      const initialActiveCount = Number((activeLine.match(/Active \((\d+)\)/) ?? [])[1] ?? '0');
      expect(initialActiveCount).toBeGreaterThan(0);

      // Disable the first active tool.
      first.sendKeys('Enter');
      first.waitFor(new RegExp(`Active \\(${String(initialActiveCount - 1)}\\)`), 5000);
      first.stop();

      // A fresh pi process over the same agent dir must re-apply the denylist.
      const second = new TmuxHarness({
        sessionName: 'e2e-tools-persist-2',
        agentDir,
        piFlags: defaultPiFlags,
      });
      try {
        second.start();
        second.waitForReady(120_000);
        openOverlayAndNavigateToToolsRow(second);
        const sections = second.capture().join('\n');
        expect(sections).toMatch(
          new RegExp(`Tools \\[\\d+ total, ${String(initialActiveCount - 1)} active\\]`),
        );
      } finally {
        second.stop();
      }
    } finally {
      first.stop();
      removeIsolatedAgentDir(agentDir);
    }
  });

  it('keeps an explicit --tools launch in control of the active set', () => {
    const agentDir = createIsolatedAgentDir();
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ tokenBurdenDisabledTools: ['read'] }),
    );

    const harness = new TmuxHarness({
      sessionName: 'e2e-tools-cli-wins',
      agentDir,
      piFlags: [...defaultPiFlags, '--tools', 'read'],
    });
    try {
      harness.start();
      harness.waitForReady(120_000);
      openOverlayAndNavigateToToolsRow(harness);

      const sections = harness.capture().join('\n');
      // read stays active: the explicit flag wins over the persisted denylist.
      expect(sections).toMatch(/Tools \[\d+ total, 1 active\]/);
      expect(JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))).toMatchObject({
        tokenBurdenDisabledTools: ['read'],
      });
    } finally {
      harness.stop();
      removeIsolatedAgentDir(agentDir);
    }
  });
});

describe('overlay — open in editor', () => {
  let harness: TmuxHarness;
  let agentDir: string;

  beforeEach(() => {
    agentDir = createIsolatedAgentDir();
    harness = new TmuxHarness({
      sessionName: 'e2e-overlay-edit',
      agentDir,
      env: { VISUAL: '', EDITOR: 'true' },
    });
    harness.start();
    harness.waitForReady(15_000);
    harness.sendKeys('/token-burden', 'Enter');
    harness.waitFor('Token Burden', 10_000);
  });

  afterEach(() => {
    harness.stop();
    removeIsolatedAgentDir(agentDir);
  });

  it("should show 'e edit' hint when drilled into Context files [AGENTS.md]", () => {
    // Navigate to AGENTS.md section and drill in
    for (let i = 0; i < 5; i++) {
      const lines = harness.capture();
      const cursorLine = lines.find((l) => l.includes('▸'));
      if (cursorLine?.includes('AGENTS')) {
        break;
      }
      harness.sendKeys('Down');
    }
    harness.sendKeys('Enter');
    harness.waitFor('esc to go back', 5000);

    const text = harness.capture().join('\n');
    expect(text).toContain('edit');
    expect(text).toContain('AGENTS');
  });

  it("should open editor and recover overlay on 'e' in AGENTS drilldown", () => {
    // Navigate to AGENTS.md section and drill in
    for (let i = 0; i < 5; i++) {
      const lines = harness.capture();
      const cursorLine = lines.find((l) => l.includes('▸'));
      if (cursorLine?.includes('AGENTS')) {
        break;
      }
      harness.sendKeys('Down');
    }
    harness.sendKeys('Enter');
    harness.waitFor('esc to go back', 5000);

    // Press e — fake editor exits immediately
    harness.sendKeys('e');
    sleepMs(1500);

    // Overlay should recover
    const afterLines = harness.waitFor('Token Burden', 10_000);
    const afterText = afterLines.join('\n');
    expect(afterText).toContain('AGENTS');
    expect(afterText).toContain('esc to go back');
  });

  it("should show 'e view' hint in sections mode", () => {
    const text = harness.capture().join('\n');
    expect(text).toContain('view');
  });

  it("should open editor on 'e' in sections mode and recover overlay", () => {
    // Navigate to "System prompt [SYSTEM.md]" row using loop-and-check pattern
    for (let i = 0; i < 5; i++) {
      const lines = harness.capture();
      const cursorLine = lines.find((l) => l.includes('▸'));
      if (cursorLine?.includes('System prompt')) {
        break;
      }
      harness.sendKeys('Down');
    }

    // Press e — fake editor (true) exits immediately
    harness.sendKeys('e');
    sleepMs(1500);

    // Overlay should recover to sections view
    const afterLines = harness.waitFor('Token Burden', 10_000);
    const afterText = afterLines.join('\n');
    expect(afterText).toContain('view');
    expect(afterText).toContain('drill-in');
  });

  it("should open editor on 'e' in tools view and recover overlay", () => {
    navigateToToolsView(harness);

    const beforeText = harness.capture().join('\n');
    expect(beforeText).toContain('view');

    harness.sendKeys('e');
    sleepMs(1500);

    const afterLines = harness.waitFor(/Active \(/, 10_000);
    const afterText = afterLines.join('\n');
    expect(afterText).toContain('Tools');
    expect(afterText).toContain('view');
  });
});
