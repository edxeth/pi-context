// Live finding (zai/glm-5.3-flash, Chat Completions, replay): a tool turned off and on again
// before the next message moves to the end of Pi's tool list, so Pi's own <tools> section
// changes order while the request's tool declarations keep theirs. The report must measure
// Pi's own prompt in Pi's order: no Extensions change for <tools>, no 0-token Extensions
// child, and no "Not predicted: <tools>" in the next-request estimate.
// Runs a real AgentSession (Pi's tool loadout, renderer, agent loop and pi-ai's Chat
// Completions serializer) against a local stub of the Chat Completions endpoint.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getModel } from '@earendil-works/pi-ai/compat';
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';

import extension from './index.js';
import type { ParsedPrompt } from './types.js';
import { isRecord } from './utils.js';

const REPORTS = vi.hoisted((): ParsedPrompt[] => []);
vi.mock(import('./report-view.js'), async (importOriginal) => {
  const actual = await importOriginal();
  const showReport: typeof actual.showReport = (parsed, ctx, options) => {
    REPORTS.push(parsed);
    return actual.showReport(parsed, ctx, options);
  };
  return { ...actual, showReport };
});

interface Overlay {
  handleInput(data: string): void;
  render(width: number): string[];
}

/** A Chat Completions endpoint that answers every request with "ok", streamed. */
async function startStub(): Promise<{ server: Server; baseUrl: string; bodies: unknown[] }> {
  const bodies: unknown[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    request.on('end', () => {
      bodies.push(JSON.parse(raw));
      const chunk = (delta: object, finish: string | null, usage?: object): string =>
        `data: ${JSON.stringify({
          id: 'stub',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'glm-5.3-flash',
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        chunk({ role: 'assistant', content: 'ok' }, null) +
          chunk({}, 'stop', { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 }) +
          'data: [DONE]\n\n',
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error(`stub server has no port: ${String(address)}`);
  }
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}/v1`, bodies };
}

function tool(name: string, description: string): ToolDefinition {
  return {
    name,
    label: name,
    description,
    promptSnippet: `${name} does its work`,
    // Pi's <rules> lists each tool's guidelines in the order of Pi's tools.
    promptGuidelines: [`Use ${name} for ${name} work`],
    parameters: fromAny({ type: 'object', properties: { value: { type: 'string' } } }),
    execute: () => Promise.resolve({ content: [{ type: 'text', text: 'done' }], details: {} }),
  };
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

/** A session on zai/glm-5.3-flash (Chat Completions), which replays the prompt unless `inPlace`. */
async function mountSession(inPlace: boolean): Promise<{
  session: AgentSession;
  open: () => Promise<Overlay>;
  bodies: readonly unknown[];
}> {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-context-order-'));
  const cwd = join(agentDir, 'project');
  mkdirSync(cwd);
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HOME = agentDir;
  cleanups.push(() => {
    process.env.PI_CODING_AGENT_DIR = saved.dir;
    process.env.HOME = saved.home;
    rmSync(agentDir, { recursive: true, force: true });
  });
  const skillDir = join(agentDir, 'skills', 'alpha');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: alpha\ndescription: Use alpha for alpha work.\n---\n# Alpha\n',
  );
  writeFileSync(
    join(agentDir, 'auth.json'),
    JSON.stringify({ zai: { type: 'api_key', key: 'test' } }),
  );
  const stub = await startStub();
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        stub.server.close(() => {
          resolve();
        });
      }),
  );

  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [extension],
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const model = getModel('zai', 'glm-5.3-flash');
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: {
      ...model,
      baseUrl: stub.baseUrl,
      compat: { ...model.compat, supportsMidConvoSystemMessages: inPlace },
    },
    thinkingLevel: 'off',
    tools: ['read', 'wide_tool', 'small_tool', 'last_tool'],
    customTools: [
      tool('wide_tool', 'A tool with a long description. '.repeat(20)),
      tool('small_tool', 'Small.'),
      tool('last_tool', 'Last.'),
    ],
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
  });
  cleanups.push(() => {
    session.dispose();
  });
  let overlay: Overlay | undefined;
  await session.bindExtensions({
    uiContext: fromPartial({
      custom: (factory: (...args: unknown[]) => Overlay) => {
        overlay = factory(
          { requestRender() {}, terminal: { rows: 200 }, stop() {}, start() {} },
          undefined,
          undefined,
          () => {},
        );
        return Promise.resolve();
      },
      notify: () => {},
    }),
  });
  return {
    session,
    bodies: stub.bodies,
    open: async () => {
      overlay = undefined;
      await session.prompt('/context');
      if (!overlay) {
        throw new Error('no overlay');
      }
      return overlay;
    },
  };
}

function screen(overlay: Overlay): string {
  return stripTerminalSequences(overlay.render(160).join('\n'));
}

const UP = '\u001B[A';
const DOWN = '\u001B[B';
const ENTER = '\r';
const ESC = '\u001B';
const SAVE = '\u0013';

function totalTokens(view: string): number {
  const total = /([\d,]+) \/ [\d,]+ o200k-base tokens est\./.exec(view)?.[1];
  if (total === undefined) {
    throw new Error(`no total in:\n${view}`);
  }
  return Number(total.replaceAll(',', ''));
}

/** The tool names of Pi's latest <tools> section in a Chat Completions body's system text. */
function promptToolOrder(body: unknown): string[] {
  const messages: unknown[] = isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
  const system = messages
    .flatMap((message) =>
      isRecord(message) && message.role === 'system' && typeof message.content === 'string'
        ? [message.content]
        : [],
    )
    .join('\n');
  const tools = [...system.matchAll(/<tools>\n([\s\S]*?)\n<\/tools>/g)].at(-1)?.[1] ?? '';
  return [...tools.matchAll(/^- (\w+):/gm)].map((match) => match[1] ?? '');
}

/** The tool names a Chat Completions body declares, in its order. */
function declaredToolOrder(body: unknown): string[] {
  const declared = isRecord(body) && Array.isArray(body.tools) ? body.tools : [];
  return declared.flatMap((entry: unknown) =>
    isRecord(entry) && isRecord(entry.function) && typeof entry.function.name === 'string'
      ? [entry.function.name]
      : [],
  );
}

describe("Pi's own tool order after a tool is turned off and on again", () => {
  it.each([
    { api: 'replaying the prompt', inPlace: false },
    { api: 'keeping system messages in place', inPlace: true },
  ])("measures Pi's <tools> and <rules> in Pi's order, $api", async ({ inPlace }) => {
    const { session, open, bodies } = await mountSession(inPlace);
    await session.prompt('one');

    // Turn the largest tool (the first row) off and on again before the next message.
    const tools = await open();
    for (const key of [UP, ENTER, ENTER, ENTER, ESC, ESC]) {
      tools.handleInput(key);
    }
    // Pi keeps the order of tools that stay and appends a tool turned on: wide_tool moves
    // to the end of Pi's prompt, while the transcript declares no tool change.
    expect(session.getActiveToolNames()).toStrictEqual([
      'read',
      'small_tool',
      'last_tool',
      'wide_tool',
    ]);
    await session.prompt('two');
    expect(promptToolOrder(bodies.at(-1))).toStrictEqual([
      'read',
      'small_tool',
      'last_tool',
      'wide_tool',
    ]);
    expect(declaredToolOrder(bodies.at(-1))).toStrictEqual([
      'read',
      'wide_tool',
      'small_tool',
      'last_tool',
    ]);

    // No extension changes the prompt here: the Extensions row has no change, so none
    // shows with 0 tokens either.
    const measured = await open();
    expect
      .soft(REPORTS.at(-1)?.sections.find((row) => row.label.startsWith('Extensions')))
      .toMatchObject({ tokens: 0, children: [] });
    expect.soft(screen(measured)).not.toContain('Other extensions change');

    // A skill set to Manual: the estimate predicts <tools> and equals the next request.
    for (const key of [DOWN, ENTER, ENTER, SAVE, ESC]) {
      measured.handleInput(key);
    }
    const view = screen(measured).replaceAll(/[│\s]+/g, ' ');
    expect.soft(view).not.toContain('Not predicted');
    const estimate = /Next request \(estimate\): ([\d,]+) tokens/.exec(view)?.[1];
    expect(estimate).toBeDefined();
    measured.handleInput(ESC);
    await session.prompt('three');
    const next = await open();
    expect(totalTokens(screen(next))).toBe(Number(estimate?.replaceAll(',', '')));
  });
});
