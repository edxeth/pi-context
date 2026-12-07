/**
 * Tool Activation Store.
 *
 * Persists tools the user switched off in the /context Tools view to
 * `<agentDir>/pi-context.json` under `tools`, in Pi's `defaultTools` /
 * `--tools` `-name` form (`"tools": ["-bash"]`). The list is a denylist: tools
 * not listed stay at their launch default. The extension subtracts it from the
 * active set at session start; an explicit `--tools` launch wins, and names that
 * no longer resolve to registered tools are ignored.
 */

import { updateContextSettings } from './context-settings.js';
import type { ContextSettings } from './types.js';

/** Persist tool activation state across sessions. */
export class ToolActivationStore {
  private readonly stateFilePath: string;

  constructor(stateFilePath: string) {
    this.stateFilePath = stateFilePath;
  }

  /** Record tools as disabled, in one write. */
  disable(toolNames: readonly string[]): void {
    this.write((tools) => [...tools, ...toolNames.filter((name) => !tools.includes(name))]);
  }

  /** Remove tools from the disabled list, in one write. Unknown names are a no-op. */
  enable(toolNames: readonly string[]): void {
    this.write((tools) => tools.filter((name) => !toolNames.includes(name)));
  }

  private write(change: (tools: readonly string[]) => readonly string[]): void {
    updateContextSettings(this.stateFilePath, (current): ContextSettings => ({
      ...current,
      disabledTools: change(current.disabledTools),
    }));
  }
}
