/**
 * Tool Activation Store.
 *
 * Persists tool names the user disabled in the /token-burden Tools view to
 * `settings.json` under the extension-owned key `tokenBurdenDisabledTools`.
 * The stored list is a denylist: tools not listed stay at their launch
 * default. Names that no longer resolve to registered tools are ignored
 * silently when the list is applied.
 */

import { loadSettings, saveSettings } from './skill-visibility-store.js';

/** settings.json key owned by this extension. */
const DISABLED_TOOLS_KEY = 'tokenBurdenDisabledTools';

/** Persist tool activation state across sessions. */
export class ToolActivationStore {
  private readonly settingsPath: string;

  constructor(settingsPath: string) {
    this.settingsPath = settingsPath;
  }

  /** Read the persisted disabled-tool denylist, ignoring malformed data. */
  static loadDisabledTools(settingsPath: string): string[] {
    const value: unknown = loadSettings(settingsPath)[DISABLED_TOOLS_KEY];
    if (!Array.isArray(value)) {
      return [];
    }
    return [...new Set(value.filter((entry): entry is string => typeof entry === 'string'))];
  }

  /** Record a tool as disabled. */
  disable(toolName: string): void {
    this.write([...ToolActivationStore.loadDisabledTools(this.settingsPath), toolName]);
  }

  /** Remove a tool from the disabled list. Unknown names are a no-op. */
  enable(toolName: string): void {
    this.write(
      ToolActivationStore.loadDisabledTools(this.settingsPath).filter((name) => name !== toolName),
    );
  }

  private write(disabledTools: string[]): void {
    const settings = loadSettings(this.settingsPath);
    settings[DISABLED_TOOLS_KEY] = [...new Set(disabledTools)];
    saveSettings(settings, this.settingsPath);
  }
}
