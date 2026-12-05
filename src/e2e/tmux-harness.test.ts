import { createIsolatedAgentDir, removeIsolatedAgentDir } from './agent-dir.js';
import { TmuxHarness } from './tmux-harness.js';

describe('tmux harness', () => {
  let harness: TmuxHarness;
  let agentDir: string;

  afterEach(() => {
    harness?.stop();
    removeIsolatedAgentDir(agentDir);
  });

  it('should start pi and capture the /context overlay', () => {
    agentDir = createIsolatedAgentDir();
    harness = new TmuxHarness({ sessionName: 'e2e-harness-test', agentDir });
    harness.start();
    harness.waitForReady(15_000);

    harness.sendKeys('/context', 'Enter');
    const lines = harness.waitFor('─ Context ─', 10_000);

    const titleLine = lines.find((l) => l.includes('─ Context ─'));
    expect(titleLine).toBeDefined();
  });
});
