<p align="center">
  <img src="https://raw.githubusercontent.com/Whamp/pi-token-burden/main/banner.png" alt="pi-token-burden banner" width="720" />
</p>

# pi-token-burden

[![npm version](https://img.shields.io/npm/v/pi-token-burden)](https://www.npmjs.com/package/pi-token-burden)
[![CI](https://img.shields.io/github/actions/workflow/status/Whamp/pi-token-burden/check.yml)](https://github.com/Whamp/pi-token-burden/actions)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

See where your system prompt tokens go.

A [pi](https://github.com/mariozechner/pi) extension that parses the assembled
system prompt and shows a token-budget breakdown by section. Run `/token-burden`
to see how much of your context window is consumed by the system prompt,
extra system prompt (APPEND_SYSTEM.md), context files, agent skills, and tools.

## Install

```bash
pi install npm:pi-token-burden
```

Or from git:

```bash
pi install git:github.com/Whamp/pi-token-burden
```

To try it for a single session without installing, use `pi -e npm:pi-token-burden`.

### Requirements

- Pi 1.6.0 or later (`@earendil-works/pi-coding-agent`)

## Usage

Type `/token-burden` in any pi session. An overlay appears with a stacked bar
and a drill-down table:

<p align="center">
  <img src="https://raw.githubusercontent.com/Whamp/pi-token-burden/main/screenshot.png" alt="pi-token-burden main view" width="720" />
</p>

The table is sorted by token count (descending). Use arrow keys to navigate,
Enter to drill down into children (e.g., individual skills or context files),
and `/` to fuzzy-search items.

**Drill-down views:**

<p align="center">
  <img src="https://raw.githubusercontent.com/Whamp/pi-token-burden/main/screenshot-drilldown-agents.png" alt="Context files drilldown" width="720" />
  <br/><em>AGENTS.md and CLAUDE.md context files with per-file token counts</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/Whamp/pi-token-burden/main/screenshot-drilldown-tools.png" alt="Tool definitions drilldown" width="720" />
  <br/><em>Tool definitions with per-tool JSON schemas and envelope overhead</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/Whamp/pi-token-burden/main/screenshot-trace.png" alt="Base prompt trace view" width="720" />
  <br/><em>System prompt source attribution (press <code>t</code> on the System prompt row)</em>
</p>

### Keyboard shortcuts

| Key       | Context           | Action                                         |
| --------- | ----------------- | ---------------------------------------------- |
| `↑` / `↓` | All modes         | Navigate rows                                  |
| `Enter`   | Sections          | Drill into children or enter skill-toggle      |
| `/`       | Sections/skills   | Fuzzy search                                   |
| `e`       | Sections          | Open the selected section in `$EDITOR`         |
| `e`       | Context drilldown | Open the context file in `$EDITOR`             |
| `Enter`   | Tools view        | Enable/disable tool; expand/collapse Inactive  |
| `e`       | Tools view        | Open tool JSON definition in `$EDITOR`         |
| `t`       | Sections          | Trace System prompt sources (attribution view) |
| `Enter`   | Skill-toggle      | Cycle skill state (on → manual → disabled)     |
| `Ctrl+S`  | Skill-toggle      | Save pending skill changes                     |
| `Enter`   | Trace view        | Drill into bucket (line-level evidence)        |
| `r`       | Trace view        | Refresh trace                                  |
| `Esc`     | Any               | Go back / close overlay                        |

### System prompt source tracing

Press `t` when the cursor is on the **System prompt** row to run an on-demand
attribution trace. It reads the running session's tools, where each one came
from and the prompt text Pi rendered for it, and matches that against the lines
in the System prompt. It loads no extensions. It shows:

- **Built-in (Pi)** — Pi's own rules and lines from tools that Pi provides (core tools and built-in extensions such as `builtin:codemode`)
- **Extension buckets** — lines contributed by specific extensions
- **Shared** — lines that several sources declare with the same text
- **Unattributed** — lines that couldn't be matched to any source

The trace reports itself as partial when Pi does not expose per-tool prompt
text, or when you open the overlay during a run: the prompt then may include
per-run changes that Pi's base prompt options do not show.

Press `Enter` on any bucket to see line-level evidence with per-line token counts.

### Tool definitions

Tool definitions are the function schemas sent to the LLM alongside the system prompt. They are not part of the system prompt text, but they still consume context window tokens through the tool-calling API. Counts use the active model API's tool envelope when Pi exposes it, excluding Pi-internal metadata and pretty-printing used only for display.

`/token-burden` compares Pi's full registered tool catalog with the current active tool set:

- The top-level Tools row counts only active tool schemas and shows total/active inventory, for example `Tools [11 total, 4 active]`.
- Selecting the Tools row opens a dedicated Tools view.
- `Active` is expanded by default. Active rows show plain token costs such as `182 tok`, sorted by token cost descending.
- `Inactive` is collapsed by default. Inactive tools remain visible as counterfactual costs such as `+182 tok if enabled`, but they do not affect the stacked bar, section totals, or percentages.
- Press `e` on any tool row to see its full JSON definition in your editor.
- Press `Enter` (or `Space`) on a tool row to enable or disable it. Changes
  apply immediately via Pi's active-tool set and persist across sessions in
  `settings.json` (`tokenBurdenDisabledTools`) wherever this extension is
  loaded. Launching Pi with an explicit `--tools` list ignores the persisted
  state for that session, and persisted tools that no longer exist are
  ignored. `Enter` on the `Inactive` header still expands or collapses the
  group.

Tool-related guideline text remains accounted under **System prompt**. The **Tools** section is limited to schema payload.

### What each section measures

Sections render in model-facing injection order.

| Section                                     | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **System prompt [SYSTEM.md]**               | Pi's built-in prompt, or your `SYSTEM.md` when it replaces the default; also absorbs runtime-appended prompt text (for example blocks added by extensions)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Extra system prompt [APPEND_SYSTEM.md]**  | Your appended system prompt text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Context files [AGENTS.md]**               | Each loaded instruction file (`AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md`), in Pi's load order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Agent skills [N total, M model-visible]** | Pi's skill catalog with per-skill breakdown; when an extension injects its own catalog after Pi's footer, the row measures that injected catalog directly (any balanced tag block containing rendered catalog entries — markdown list items or XML skill elements citing known skill file paths — counts, whichever extension wrote it; prose that merely quotes a skill path does not); when Pi renders no catalog and none was injected (no `read` tool active), the row estimates the native catalog cost; the estimate is omitted only when injected content exists but no catalog block could be identified |
| **Metadata [date/time, cwd]**               | The footer lines (`Current working directory:`, date lines on older Pi)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Tools [N total, M active]**               | Active LLM function schemas; inactive schemas shown as counterfactual `if enabled` costs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### Token estimation

Tokens are counted using [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer)
with the `o200k_base` encoding (used by GPT-4o, o1, o3, and other modern models).
Treat counts as `o200k_base` estimates when using Claude, Gemini, Mistral, or other
models with different tokenizers. They are still exact BPE counts for this encoding,
not character-based approximations.

## Development

```bash
git clone https://github.com/Whamp/pi-token-burden.git
cd pi-token-burden
pnpm install
pnpm run test     # 166 unit tests
pnpm run test:e2e # 34 e2e tests (requires tmux)
pnpm run check    # lint, typecheck, format, dead code, duplicates, tests
```

Test locally: `pi -e ./src/index.ts`, then type `/token-burden`.

The e2e suite runs against the bundled pi dev-dependency by default. When your
installed current pi is available (default lookup `~/.bun/bin/pi`, override
with `PI_E2E_CURRENT_BIN`), `src/e2e/current-pi.test.ts` additionally exercises
the overlay against it — tool and skill denylists must be honored by the pi you
actually launch. Those tests skip automatically when the binary is absent.

### Update-proof Manual skills

The Manual state edits the skill's own `SKILL.md`, which makes it vulnerable to
skill managers that reinstall skill directories (for example Vercel's `skills`
CLI wipes the directory on every update). To keep Manual durable, the extension
also records manual skill names in `settings.json` under
`tokenBurdenManualSkills` and re-asserts `disable-model-invocation: true` at
every session start (`/reload` included). The settings list is desired state:
remove Manual through the overlay, not by hand-editing the frontmatter, or the
flag returns on the next start. Skills renamed by an update need Manual set
once more.

Development pins the Pi SDK and TUI to 1.6.0 to match the supported host APIs.
See [dependency audit exceptions](docs/security-audit-exceptions.md) for the
remaining development-tooling advisory and its review conditions.

## Contributing

Contributions are welcome. Please open an issue before starting work on
larger changes.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for release history.

## License

[MIT](LICENSE)
