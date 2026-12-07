import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import fc from 'fast-check';

import { readContextSettings } from './context-settings.js';
import { ToolActivationStore } from './tool-activation-store.js';

function loadDisabledTools(stateFilePath: string): readonly string[] {
  return readContextSettings(stateFilePath).settings.disabledTools;
}

function createStateFile(initial: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'pi-context-tools-'));
  const stateFilePath = join(root, 'pi-context.json');
  writeFileSync(stateFilePath, JSON.stringify(initial, null, 2));
  return stateFilePath;
}

function cleanup(stateFilePath: string): void {
  rmSync(dirname(stateFilePath), { recursive: true, force: true });
}

describe('loadDisabledTools', () => {
  it('returns an empty list when the settings file does not exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-context-tools-'));

    expect(loadDisabledTools(join(root, 'pi-context.json'))).toEqual([]);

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
    const root = mkdtempSync(join(tmpdir(), 'pi-context-tools-'));
    const stateFilePath = join(root, 'nested', 'pi-context.json');
    const store = new ToolActivationStore(stateFilePath);

    store.disable(['bash']);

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

    store.enable(['bash']);

    expect(loadDisabledTools(stateFilePath)).toEqual(['edit']);

    cleanup(stateFilePath);
  });

  it('enabling an unknown tool is a silent no-op', () => {
    const stateFilePath = createStateFile({ tools: ['-bash'] });
    const store = new ToolActivationStore(stateFilePath);

    store.enable(['grep']);

    expect(loadDisabledTools(stateFilePath)).toEqual(['bash']);

    cleanup(stateFilePath);
  });

  it('does not duplicate an already-disabled tool', () => {
    const stateFilePath = createStateFile({ tools: ['-bash'] });
    const store = new ToolActivationStore(stateFilePath);

    store.disable(['bash']);

    expect(loadDisabledTools(stateFilePath)).toEqual(['bash']);

    cleanup(stateFilePath);
  });

  it('preserves the skills map when writing', () => {
    const stateFilePath = createStateFile({
      skills: { 'disable-model-invocation': { 'pen-design': true } },
    });
    const store = new ToolActivationStore(stateFilePath);

    store.disable(['read']);

    expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toStrictEqual({
      skills: { 'disable-model-invocation': { 'pen-design': true } },
      tools: ['-read'],
    });

    cleanup(stateFilePath);
  });
});

describe('ToolActivationStore — batch changes', () => {
  // Requirement: after any sequence of batch enables and disables, the saved list holds each
  // disabled tool once, in the order it was first disabled, and other settings stay as they were.
  it('keeps the saved list equal to a set model', () => {
    const names = fc.constantFrom<string>(
      'read',
      'bash',
      'mcp__docs__a',
      'mcp__docs__b',
      'mcp__web__c',
    );
    const change = fc.record({
      disable: fc.boolean(),
      tools: fc.array(names, { maxLength: 4 }),
    });
    fc.assert(
      fc.property(fc.array(change, { maxLength: 12 }), (changes) => {
        const stateFilePath = createStateFile({
          skills: { 'disable-model-invocation': { 'pen-design': true } },
        });
        try {
          const store = new ToolActivationStore(stateFilePath);
          let model: string[] = [];
          for (const { disable, tools } of changes) {
            if (disable) {
              store.disable(tools);
              model = [
                ...model,
                ...tools.filter((name, i) => !model.includes(name) && tools.indexOf(name) === i),
              ];
            } else {
              store.enable(tools);
              model = model.filter((name) => !tools.includes(name));
            }
            expect(loadDisabledTools(stateFilePath)).toEqual(model);
            expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toMatchObject({
              tools: model.map((name) => `-${name}`),
            });
          }
          expect(JSON.parse(readFileSync(stateFilePath, 'utf8'))).toMatchObject({
            skills: { 'disable-model-invocation': { 'pen-design': true } },
          });
        } finally {
          cleanup(stateFilePath);
        }
      }),
      { numRuns: 100 },
    );
  });
});
