/**
 * Tool Activation Store.
 *
 * Persists tools the user switched off in the /token-burden Tools view to
 * `<agentDir>/pi-token-burden.json` under `tools`, in Pi's `defaultTools` /
 * `--tools` `-name` form (`"tools": ["-bash"]`). The list is a denylist: tools
 * not listed stay at their launch default. The extension subtracts it from the
 * active set at session start; an explicit `--tools` launch wins, and names that
 * no longer resolve to registered tools are ignored.
 */

import { updateTokenBurdenSettings } from './token-burden-settings.js';
import type { TokenBurdenSettings } from './types.js';

/** Persist tool activation state across sessions. */
export class ToolActivationStore {
  private readonly stateFilePath: string;

  constructor(stateFilePath: string) {
    this.stateFilePath = stateFilePath;
  }

  /** Record a tool as disabled. */
  disable(toolName: string): void {
    this.write((tools) => (tools.includes(toolName) ? tools : [...tools, toolName]));
  }

  /** Remove a tool from the disabled list. Unknown names are a no-op. */
  enable(toolName: string): void {
    this.write((tools) => tools.filter((name) => name !== toolName));
  }

  private write(change: (tools: readonly string[]) => readonly string[]): void {
    updateTokenBurdenSettings(this.stateFilePath, (current): TokenBurdenSettings => ({
      ...current,
      disabledTools: change(current.disabledTools),
    }));
  }
}
