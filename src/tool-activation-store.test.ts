import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { readTokenBurdenSettings } from './token-burden-settings.js';
import { ToolActivationStore } from './tool-activation-store.js';

function loadDisabledTools(stateFilePath: string): readonly string[] {
  return readTokenBurdenSettings(stateFilePath).settings.disabledTools;
}

function createStateFile(initial: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-tools-'));
  const stateFilePath = join(root, 'pi-token-burden.json');
  writeFileSync(stateFilePath, JSON.stringify(initial, null, 2));
  return stateFilePath;
}

function cleanup(stateFilePath: string): void {
  rmSync(dirname(stateFilePath), { recursive: true, force: true });
}

describe('loadDisabledTools', () => {
  it('returns an empty list when the settings file does not exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-tools-'));

    expect(loadDisabledTools(join(root, 'pi-token-burden.json'))).toEqual([]);

    rmSync(root, { recursive: true, force: true });
  });

  it('reads the -name entries of tools', () => {
    const stateFilePath = createStateFile({ tools: ['-bash', '-edit'] });

    expect(loadDisabledTools(stateFilePath)).toEqual(['bash', 'edit']);

    cleanup(stateFilePath);
  });

  it('applies nothing from a file with a wrong type', () => {
    const notAnArray = createStateFile({ tools: '-bash' });
    expect(loadDisabledTools(notAnArray)).toEqual([]);

    cleanup(notAnArray);
  });
});

describe('ToolActivationStore', () => {
  it('persists a disabled tool and creates the settings file when missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-token-burden-tools-'));
    const stateFilePath = join(root, 'nested', 'pi-token-burden.json');
    const store = new ToolActivationStore(stateFilePath);

    store.disable('bash');

    expect(loadDisabledTools(stateFilePath)).toEqual(['bash']);
    expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toEqual({
      skills: { 'disable-model-invocation': {} },
      tools: ['-bash'],
    });

    rmSync(root, { recursive: true, force: true });
  });

  it('removes a tool from the persisted list when enabled', () => {
    const stateFilePath = createStateFile({ tools: ['-bash', '-edit'] });
    const store = new ToolActivationStore(stateFilePath);

    store.enable('bash');

    expect(loadDisabledTools(stateFilePath)).toEqual(['edit']);

    cleanup(stateFilePath);
  });

  it('enabling an unknown tool is a silent no-op', () => {
    const stateFilePath = createStateFile({ tools: ['-bash'] });
    const store = new ToolActivationStore(stateFilePath);

    store.enable('grep');

    expect(loadDisabledTools(stateFilePath)).toEqual(['bash']);

    cleanup(stateFilePath);
  });

  it('does not duplicate an already-disabled tool', () => {
    const stateFilePath = createStateFile({ tools: ['-bash'] });
    const store = new ToolActivationStore(stateFilePath);

    store.disable('bash');

    expect(loadDisabledTools(stateFilePath)).toEqual(['bash']);

    cleanup(stateFilePath);
  });

  it('preserves the skills map when writing', () => {
    const stateFilePath = createStateFile({
      skills: { 'disable-model-invocation': { 'pen-design': true } },
    });
    const store = new ToolActivationStore(stateFilePath);

    store.disable('read');

    expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toStrictEqual({
      skills: { 'disable-model-invocation': { 'pen-design': true } },
      tools: ['-read'],
    });

    cleanup(stateFilePath);
  });
});
