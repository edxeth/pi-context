import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { ToolActivationStore } from './tool-activation-store.js';

function createSettingsFile(initial: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-tools-'));
  const settingsPath = join(root, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify(initial, null, 2));
  return settingsPath;
}

function cleanup(settingsPath: string): void {
  rmSync(dirname(settingsPath), { recursive: true, force: true });
}

describe('loadDisabledTools', () => {
  it('returns an empty list when settings do not exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-tools-'));

    expect(ToolActivationStore.loadDisabledTools(join(root, 'settings.json'))).toEqual([]);

    rmSync(root, { recursive: true, force: true });
  });

  it('reads persisted disabled tool names', () => {
    const settingsPath = createSettingsFile({ tokenBurdenDisabledTools: ['bash', 'edit'] });

    expect(ToolActivationStore.loadDisabledTools(settingsPath)).toEqual(['bash', 'edit']);

    cleanup(settingsPath);
  });

  it('ignores malformed values silently', () => {
    const notAnArray = createSettingsFile({ tokenBurdenDisabledTools: 'bash' });
    expect(ToolActivationStore.loadDisabledTools(notAnArray)).toEqual([]);

    const mixedEntries = createSettingsFile({ tokenBurdenDisabledTools: ['bash', 7, null] });
    expect(ToolActivationStore.loadDisabledTools(mixedEntries)).toEqual(['bash']);

    cleanup(notAnArray);
    cleanup(mixedEntries);
  });
});

describe('ToolActivationStore', () => {
  it('persists a disabled tool and creates the settings file when missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-tools-'));
    const settingsPath = join(root, 'nested', 'settings.json');
    const store = new ToolActivationStore(settingsPath);

    store.disable('bash');

    expect(ToolActivationStore.loadDisabledTools(settingsPath)).toEqual(['bash']);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({
      tokenBurdenDisabledTools: ['bash'],
    });

    rmSync(root, { recursive: true, force: true });
  });

  it('removes a tool from the persisted list when enabled', () => {
    const settingsPath = createSettingsFile({ tokenBurdenDisabledTools: ['bash', 'edit'] });
    const store = new ToolActivationStore(settingsPath);

    store.enable('bash');

    expect(ToolActivationStore.loadDisabledTools(settingsPath)).toEqual(['edit']);

    cleanup(settingsPath);
  });

  it('enabling an unknown tool is a silent no-op', () => {
    const settingsPath = createSettingsFile({ tokenBurdenDisabledTools: ['bash'] });
    const store = new ToolActivationStore(settingsPath);

    store.enable('grep');

    expect(ToolActivationStore.loadDisabledTools(settingsPath)).toEqual(['bash']);

    cleanup(settingsPath);
  });

  it('does not duplicate an already-disabled tool', () => {
    const settingsPath = createSettingsFile({ tokenBurdenDisabledTools: ['bash'] });
    const store = new ToolActivationStore(settingsPath);

    store.disable('bash');

    expect(ToolActivationStore.loadDisabledTools(settingsPath)).toEqual(['bash']);

    cleanup(settingsPath);
  });

  it('preserves unrelated settings keys when writing', () => {
    const settingsPath = createSettingsFile({
      theme: 'dark',
      skills: ['-~/skills/unused'],
    });
    const store = new ToolActivationStore(settingsPath);

    store.disable('read');

    const saved: unknown = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(saved).toMatchObject({
      theme: 'dark',
      skills: ['-~/skills/unused'],
      tokenBurdenDisabledTools: ['read'],
    });

    cleanup(settingsPath);
  });
});
