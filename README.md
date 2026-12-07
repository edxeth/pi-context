<p align="center">
  <img src="https://raw.githubusercontent.com/edxeth/pi-context/main/assets/banner.png" alt="pi-context banner" width="720" />
</p>

# pi-context

[![CI](https://img.shields.io/github/actions/workflow/status/edxeth/pi-context/check.yml)](https://github.com/edxeth/pi-context/actions)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

See where your system prompt tokens go.

A [pi](https://github.com/earendil-works/pi) extension that parses the assembled
system prompt and shows a token-budget breakdown by section. Run `/context`
to see how much of your context window is consumed by the system prompt,
extra system prompt (APPEND_SYSTEM.md), context files, agent skills, metadata,
changes other extensions make, prompt updates, and tools.

## Install

```bash
pi install git:github.com/edxeth/pi-context
```

To try it for a single session without installing, use
`pi -e git:github.com/edxeth/pi-context`.

### Requirements

- Pi 1.6.0 or later (`@earendil-works/pi-coding-agent`)

## Usage

Type `/context` in any pi session. An overlay appears with a stacked bar
and a drill-down table:

<p align="center">
  <img src="https://raw.githubusercontent.com/edxeth/pi-context/main/assets/screenshot.png" alt="pi-context main view" width="720" />
</p>

The table lists sections in the order the model receives them. Use arrow keys to navigate,
Enter to drill down into children (e.g., individual skills or context files),
and `/` to fuzzy-search items.

**Drill-down views:**

<p align="center">
  <img src="https://raw.githubusercontent.com/edxeth/pi-context/main/assets/screenshot-drilldown-agents.png" alt="Context files drilldown" width="720" />
  <br/><em>Context files with per-file token counts</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/edxeth/pi-context/main/assets/screenshot-drilldown-tools.png" alt="Tool definitions drilldown" width="720" />
  <br/><em>Tools view with per-tool token costs and the collapsed Inactive group</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/edxeth/pi-context/main/assets/screenshot-trace.png" alt="System prompt trace view" width="720" />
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
| `Enter`   | Tools view        | Enable/disable tool; expand/collapse a group   |
| `Space`   | Tools view        | Enable/disable tool or a whole MCP server      |
| `e`       | Tools view        | Open tool JSON definition in `$EDITOR`         |
| `t`       | Sections          | Trace System prompt sources (attribution view) |
| `Enter`   | Skill-toggle      | Cycle skill state (on → manual → disabled)     |
| `Space`   | Skill-toggle      | Cycle skill state (on → manual → disabled)     |
| `e`       | Skill-toggle      | Open the skill's `SKILL.md` in `$EDITOR`       |
| `Ctrl+S`  | Skill-toggle      | Save pending skill changes                     |
| `Esc`     | Skill-toggle      | Go back; ask to discard unsaved changes (y/n)  |
| `Enter`   | Trace view        | Drill into bucket (line-level evidence)        |
| `e`       | Trace view        | Open the bucket's source file in `$EDITOR`     |
| `r`       | Trace view        | Refresh trace                                  |
| `Esc`     | Any               | Go back / close overlay                        |

The editor is `$VISUAL`, then `$EDITOR`, then `vi`.

### System prompt source tracing

Press `t` when the cursor is on the **System prompt** row to run an on-demand
attribution trace. It reads the running session's tools, where each one came
from and the prompt text Pi rendered for it, and matches that against the lines
in the System prompt. It loads no extensions. It shows:

- **Built-in (Pi)** — Pi's own rules and lines from tools that Pi provides (core tools and built-in extensions such as `builtin:codemode`)
- **Extension buckets** — lines contributed by specific extensions
- **Shared (multi-extension)** — lines that several sources declare with the same text
- **Unattributed** — lines that couldn't be matched to any source

The trace reports itself as partial when Pi does not expose per-tool prompt
text, or when you open the overlay during a run: the prompt then may include
per-run changes that Pi's base prompt options do not show.

Press `Enter` on any bucket to see line-level evidence with per-line token counts.

### Tool definitions

Tool definitions are the function schemas sent to the LLM alongside the system prompt. They are not part of the system prompt text, but they still consume context window tokens through the tool-calling API. Before the first message the Tools row estimates Pi's active tool schemas with the active model API's tool envelope, excluding Pi-internal metadata and pretty-printing used only for display, and is labelled _provisional_. After a request it counts everything that request's provider payload sent to declare tools: the declared schemas, tool history that APIs with mid-conversation tool changes keep (earlier declarations, tool additions and removals, OpenAI Responses tool notices) and request framing, in a child row _Tool history and request framing_ when the payload differs from the declared schemas. When pi-context cannot read the payload's shape, the row is labelled _inferred_.

`/context` compares Pi's full registered tool catalog with the current active tool set:

- The top-level Tools row shows total/active inventory, for example ` Tools [11 total, 4 active]`; its tokens are described above.
- Selecting the Tools row opens a dedicated Tools view.
- The `Active (N)` group is always expanded. Active rows show plain token costs such as `182 tok`, sorted by token cost descending, with the MCP tools row last (its servers and their tools are sorted the same way inside it).
- `Inactive` is collapsed by default. Inactive tools remain visible as counterfactual costs such as `+182 tok if enabled`, but they do not affect the stacked bar, section totals, or percentages.
- MCP server tools (Pi names them `mcp__<server>__<tool>`) sit in one collapsed `MCP tools (N)` row at the end of `Active` and of `Inactive`, with their total tokens. Inside it each server has its own collapsed row, such as `chrome-devtools (29)`, which lists its tools without the `mcp__<server>__` prefix. `Space` on a server row turns all of that server's tools in the section to the other side: off in `Active`, on in `Inactive`. These toggles change only which tools Pi declares to the model; they leave `mcp.json` and the servers' exposure settings as they are.
- Press `e` on any tool row to see its full JSON definition in your editor.
- Press `Enter` (or `Space`) on a tool row to enable or disable it. Changes
  apply immediately via Pi's active-tool set and persist across sessions in
  `pi-context.json` (`"tools": ["-name"]`, see
  [Settings file](#settings-file)) wherever this extension is loaded.
  Launching Pi with an explicit `--tools` list ignores the persisted state for
  that session, and persisted tools that no longer exist are ignored. `Enter` on the `Inactive`, `MCP tools` or a server header expands or
  collapses the group.
- After a request, the rows stay as that request declared its tools: a toggled
  tool is marked `(on from next message)` or `(off from next message)`.
- A tool you switched off that another extension turned back on is marked `↻`,
  with the legend `re-enabled by another extension`.

Tool-related guideline text remains accounted under **System prompt**. The **Tools** section is limited to schema payload.

### What each section measures

Pi's prompt rows render in model-facing injection order. **Unattributed prompt text**, **Extensions**, **Prompt updates** and **Tools** follow them in that order. The drill-in rows of **Context files** and **Agent skills** end with an overhead row (`Context wrapper / overhead`, `Skills preamble / catalog wrapper overhead`) for wrapper text and token boundaries, so the rows sum to the section.

| Section                                                  | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **System prompt [built-in SYSTEM.md]** / **[SYSTEM.md]** | Pi's built-in prompt when you have no `SYSTEM.md` (with its tool list, rules and docs reference), or your `SYSTEM.md` when it replaces the default; before the first message it also absorbs untagged text that other extensions append after the `<cwd>` section. After a request, Pi's own rows hold Pi's prompt for that request, and a prompt another extension forced shows under **Extensions** (Pi's prompt not sent, forced prompt sent); before the first message such a prompt reads **System prompt [replaced by extension]** and opens no file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Extra system prompt [APPEND_SYSTEM.md]**               | Your appended system prompt text (Pi's `<addendum>` section)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Context files [AGENTS.md]**                            | Each loaded instruction file, one per directory (the first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`), in Pi's load order: the agent directory first, then each directory from the filesystem root down to the working directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Agent skills [N total, M model-visible]**              | Pi's skill catalog (the `<skills>` section) with per-skill breakdown, as Pi renders it with your Manual/Enabled settings. Before the first message, when an extension injects its own catalog after the `<cwd>` section, the row measures that injected catalog directly (any balanced tag block containing rendered catalog entries — markdown list items or XML skill elements citing known skill file paths — counts, whichever extension wrote it; prose that merely quotes a skill path does not). After a request, a catalog an extension changed or added shows under **Extensions** instead; pi-context's own Manual/Enabled filter is Pi's text, not an extension change. When Pi has re-sent `<skills>` to a model that keeps the first prompt in place and another extension changes the catalog on every run, its change in the first prompt cannot be separated: the row shows the first prompt as sent and its note says so. Skill modes come from your saved settings; a skill saved as Disabled reads "(Disabled takes effect after /reload)" while Pi still has it loaded, and a skill moved out of Disabled reads "(takes effect after /reload)" while Pi has not loaded it. After a skill toggle, the label adds ", injected list not predicted" when an injected catalog stays as measured, or ", change not predicted" when the measured catalog is not Pi's rendering. Pi renders no catalog when neither `read` nor `bash` is selected; the report then shows no skills row and adds no estimate. Toggle predictions use Pi's own catalog text |
| **Metadata [cwd]**                                       | Pi's `<cwd>` section                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Extensions [+added −removed]**                         | After a request: every change other extensions made to Pi's prompt and conversation for that request that pi-context could see, net and counted in the total; the header shows the tokens added and removed, both halves of a replacement included. Drill in for one row per change: `Added <tag>`, `Removed <tag>`, `Replaced <tag>` (Pi's text removed, new text added), a forced prompt (Pi's prompt not sent, forced text sent), system text the provider request adds, and `Added to the conversation (last request)` for every text extensions added to that request's conversation, conditional or not (such as a date note, a reminder, a wrapper around your message or an edited message). Your text, Pi's own text and messages saved in the session (custom messages) are conversation, not counted here; text an extension removes from the conversation is not subtracted. Rows name what changed: Pi does not record which extension made a prompt change. On models that keep the first prompt in place, a Pi section Pi re-sent and another extension changes on every run holds that extension's change in the first prompt inseparably: the note names the section. Changes that extensions loading after pi-context make to the provider request are not seen, and a note says so. Before the first message only Pi's prompt is known, and a note says so                                                                                                                                                                                         |
| **Prompt updates [kept in the conversation]**            | For APIs that keep later system messages in place (for example Anthropic models with mid-conversation system messages): the system messages Pi sends after the session's first prompt, one per change. Pi re-sends a whole section when any part of it changes, so each row says what changed (for example `Updated <skills>: 2 descriptions changed`, with the skills named in the drill-in note, or lines added and removed for other sections) and `e` shows the text sent. When messages come before the first prompt and no extension moves it to the front, Pi sends that prompt as an update too, and its section headers are counted here; the rows above are that first prompt as sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Unattributed prompt text**                             | Prompt text no other row owns because the parser cannot place it with certainty (for example a section whose end the text cannot decide); counted so the rows always sum to the total                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Tools [N total, M active]**                            | Before the first message: active LLM function schemas (_provisional_). After a request: everything its payload sent to declare tools, tool history and framing included (_inferred_ when the payload's shape is unknown). Inactive schemas shown as counterfactual `if enabled` costs; after a request, a tool or skill change leaves the measured rows and total as they are and the overlay shows a **Next request (estimate)** line: the next request as Pi and pi-ai send it (the re-rendered prompt and tools list where the prompt is replayed; the section patch and the tool notice or block where it is kept in place). Tools are declared as the session declared them before, with fields such as constrained sampling that `pi.getAllTools()` does not show. Parts it cannot predict exactly (a section another extension also changes, an unknown tool format, a new tool whose payload form it cannot derive, a tool the session never declared, the declarations a `prepareLoadout` hook such as codemode recomputes when a toggle changes what it sees, a system prompt an extension forces, prompt changes when Pi's prompt options are not available, a toggle that leaves no tool) are left out and named after "Not predicted". The line shows only while a tool or skill change is pending. A skill moved into or out of Disabled stays as Pi has it loaded until `/reload`, so the next request still has it, and the line says "Disabled takes effect after /reload"                                                                           |

### Token estimation

Tokens are counted using [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer)
with the `o200k_base` encoding (used by GPT-4o, o1, o3, and other modern models).
Treat counts as `o200k_base` estimates when using Claude, Gemini, Mistral, or other
models with different tokenizers. They are still exact BPE counts for this encoding,
not character-based approximations.

After a request, a note compares the provider's reported input tokens with this estimate plus the conversation, and gives the difference. A second note appears when pi-context's copy of Pi's prompt renderer does not match the running Pi: Pi's rows and the **Extensions** row may then be inexact.

## Development

```bash
git clone https://github.com/edxeth/pi-context.git
cd pi-context
bun install
bun run test     # unit tests
bun run test:e2e # end-to-end tests (requires tmux)
bun run check    # lint, typecheck, format, dead code, duplicates, unit tests
bun run fix      # apply lint fixes and format
```

Linting is [oxlint](https://oxc.rs/docs/guide/usage/linter), formatting is
[oxfmt](https://oxc.rs/docs/guide/usage/formatter), and dead-code and duplicate
detection is [fallow](https://fallow.tools). `bun run health` prints fallow's
complexity report; it is not part of `check`.

Test locally: `pi -e ./src/index.ts`, then type `/context`.

The e2e suite runs against the bundled pi dev-dependency by default. When your
installed current pi is available (default lookup `~/.bun/bin/pi`, override
with `PI_E2E_CURRENT_BIN`), `src/e2e/current-pi.test.ts` additionally exercises
the overlay against it — tool and skill denylists must be honored by the pi you
actually launch. Those tests skip automatically when the binary is absent.

Development pins the Pi SDK and TUI to 1.8.0 to match the supported host APIs.

### Settings file

The extension keeps its state in `<agentDir>/pi-context.json` (the agent
directory is `~/.pi/agent` unless `PI_CODING_AGENT_DIR` says otherwise):

```json
{
  "skills": {
    "disable-model-invocation": { "pen-design": true, "evidence-of-work": false }
  },
  "tools": ["-mcpScript"]
}
```

- `skills["disable-model-invocation"]` maps a skill name to the value of Pi's
  frontmatter key of the same name. `true` is Manual: the model does not see
  the skill, and `/skill:name` still loads it. `false` shows the skill to the
  model even when its `SKILL.md` ships `disable-model-invocation: true`. A
  name that is absent leaves the decision to the `SKILL.md`.
- `tools` lists tools switched off in the Tools view, in Pi's `-name` form.
  Other entries are ignored with a warning.

A missing file means no settings. An unreadable file, invalid JSON or a value
of the wrong type is an error: nothing from the file applies and the extension
does not write to it until it is fixed. An unknown key is a warning. Each
problem is shown once, not on every message. Writes keep unknown keys.

### Manual skills at runtime

Manual never changes a `SKILL.md`. Before each run the extension sets
`disableModelInvocation` on the run's skill list from the map, and Pi renders
the model's `<available_skills>` from that list, so a change between Manual and
Enabled made in the overlay applies from the next message without a restart.
Any change that moves a skill into or out of Disabled needs `/reload` or a
restart, because Pi applies `-path` entries only when it loads resources. The
`/context` numbers and the overlay show the same state.

The overlay lists skills through Pi's own resolver, so each skill's scope and
Disabled state are the ones Pi applies at `/reload`: a skill that a `!pattern`,
a package's include filter or a package's `"skills": []` leaves out shows as
Disabled. Disabled writes the `-path` entry where Pi reads it for that skill: a
user skill's (`<agentDir>/skills`, `~/.agents/skills`, or a path in the user
settings) goes to `<agentDir>/settings.json`, a project skill's (`.pi/skills`,
`.agents/skills`, or a path in the project's settings) to the project's
`.pi/settings.json`, and a package
skill's to the `skills` filter of that package's entry, as `pi config` does.
Pi loads project skills and reads the project's `.pi/settings.json` only in a
trusted project. The entry names the skill's folder, or the skill file for a skill that is not a
`SKILL.md`. In the user or project settings the entry is that full path (`~/…`
under your home directory, which Pi expands), because Pi matches a relative
entry there against each skill folder of that scope (`<agentDir>` and
`~/.agents` for the user; the project's `.pi` and every `.agents` from the
project up to its Git root, or up to the filesystem root outside a Git
repository, for a project), so it would also catch a folder of
the same name under another of them. In a package filter the entry is relative
to the package. Enabled or Manual removes that entry again. For a skill name
that several files provide, it first removes only the entries Disabled wrote,
so an entry you wrote to keep out another copy stays. A relative entry it
removes that also names another skill's folder is replaced by that folder's
full path, so the other skill stays out. When a pattern or filter would
still leave the skill out, it also adds a `+path` entry, as `pi config` does. A
package's `"skills": []` is never changed: Enabled on one of its skills fails
with a message. A settings file that a save leaves empty is removed.

Precedence, highest first: a Disabled `-path` entry in Pi's settings; a
pi-subagents helper agent's own annotation (`name=auto` or `name=manual` in
`PI_SUBAGENT_SKILL_VISIBILITY`), only for the names it annotates; the map in
`pi-context.json`; the skill's `SKILL.md` frontmatter.

Limit: the map applies only where this extension is loaded. Another Pi without
this extension and other harnesses see each skill as its `SKILL.md` says. So do
pi-subagents helpers launched with `extensions: none` or with an allowlist that
leaves this extension out, apart from the helper's own annotation. A helper
with no `extensions:` line loads all extensions, this one included.
pi-better-skills' `globs` auto-injection reads each skill's globs from
`SKILL.md`, but takes Manual from the run's skill list, so it follows the map.

## Contributing

Contributions are welcome. Please open an issue before starting work on
larger changes.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for release history.

## License

[MIT](LICENSE)
