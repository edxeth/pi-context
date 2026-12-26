# Changelog

## [Unreleased]

## [0.9.1] - 2026-12-26

### Changed

- Changed the tokenizer to load when `/context` first counts tokens instead of when Pi starts. A session that never opens `/context` uses about 50 MB less memory.

## [0.9.0] - 2026-12-07

### Changed

- Changed the **Tools** view to group MCP server tools (`mcp__*`) in one collapsed `MCP tools (N)` row under **Active** and under **Inactive**, with their total tokens, and inside it one collapsed row per server. Press `Enter` on a row to open it, and `Space` on a server row to turn all of that server's tools off (in **Active**) or on (in **Inactive**).
- Changed **Tools** view rows on a narrow terminal to shorten the token cost (`+182 tok`) and the status (`(on next msg)`) before they cut the tool's name.

### Fixed

- Fixed the bottom of the `/context` overlay, key hints included, being cut off on a terminal too short for it. Lists now show fewer rows, down to 3, and keep the selected row on screen.
- Fixed a tool that Pi refuses to turn on, such as a hidden tool, showing as on in the **Tools** view. The view now follows Pi's live tools after each toggle, and pi-context names the refused tools in a warning.
- Fixed the `↻` mark missing on an **Inactive** tool that another extension turned back on after you switched it off.

## [0.8.0] - 2026-12-05

### Changed

- Changed the `/context` command description to say that it manages tools as well as skills.
- Changed skill rows in the **Agent skills** drill-down to open the skill's file with `e` only when the row's name and path match a skill that Pi loaded. Other skill rows open a read-only copy of their text.

### Fixed

- Fixed the overlay's key-hint row overflowing the overlay on terminals narrower than the hints. The row is now cut to fit and ends in `…`.
- Fixed **Enabled** leaving a package skill out when a project package entry with `autoload: false` sits over a user entry of the same package that holds a `-path` for the skill. Enabled now adds a `+path` to the project entry and leaves your user settings unchanged.
- Fixed a tag block that another extension adds to the prompt being counted in the **Agent skills** row when a line that quotes a skill's file path follows an unrelated list item. Only real catalog entries count now.
- Fixed text that another extension appends after the `<cwd>` section breaking the breakdown when it contains a `Current working directory:` line. The **Context files** row swallowed the skills catalog and `<cwd>`, and the **System prompt** row was labelled as replaced by an extension. Each of Pi's rows is now measured exactly.
- Fixed the **Context files** row including the `<cwd>` section when an extension rewrote both the context files and `<cwd>`. `<cwd>` now shows in its own **Metadata** row.

### Removed

- Removed support for Pi's untagged system prompt from before Pi 0.86, together with the `Extra system prompt [SYSTEM.md / APPEND_SYSTEM.md]` and `Metadata [date/time, cwd]` rows. This extension already requires Pi 1.6 or later, which always sends the tagged prompt.

## v0.7.0

[compare changes](https://github.com/edxeth/pi-context/compare/v0.6.5...v0.7.0)

### 🚀 Enhancements

- Add Sandcastle AFK workflow ([e7bae1f](https://github.com/edxeth/pi-context/commit/e7bae1f))
- Preserve Sandcastle failure repro logs ([7acde0d](https://github.com/edxeth/pi-context/commit/7acde0d))
- **parser:** Match Pi 0.84 prompt shape and reorder sections ([be211d8](https://github.com/edxeth/pi-context/commit/be211d8))
- **ui:** Count estimated skills catalog in overlay totals ([7f35113](https://github.com/edxeth/pi-context/commit/7f35113))
- Add tool toggling with persistence and update-proof manual skills ([64e1247](https://github.com/edxeth/pi-context/commit/64e1247))
- **parser:** Carve injected skill catalogs into a measured section ([27d2e85](https://github.com/edxeth/pi-context/commit/27d2e85))
- **tools:** Flag active tools re-enabled by another extension ([2a2dcec](https://github.com/edxeth/pi-context/commit/2a2dcec))
- **skills:** Apply Manual at runtime from the extension's settings file ([c3a463a](https://github.com/edxeth/pi-context/commit/c3a463a))
- **report:** Measure the last request and group extension changes in one Extensions row ([a7b9b5b](https://github.com/edxeth/pi-context/commit/a7b9b5b))

### 🩹 Fixes

- Address standards pilot review findings ([d1f5b64](https://github.com/edxeth/pi-context/commit/d1f5b64))
- Harden Sandcastle live runtime ([7f248c5](https://github.com/edxeth/pi-context/commit/7f248c5))
- Repair missing Sandcastle result blocks ([f027429](https://github.com/edxeth/pi-context/commit/f027429))
- Align Sandcastle continuation contracts ([8086ca4](https://github.com/edxeth/pi-context/commit/8086ca4))
- Validate Sandcastle output repairs ([98de161](https://github.com/edxeth/pi-context/commit/98de161))
- Pin sandbox pnpm runtime ([e135c61](https://github.com/edxeth/pi-context/commit/e135c61))
- Reject contradictory review verdicts ([1afffba](https://github.com/edxeth/pi-context/commit/1afffba))
- Verify published research artifacts ([4fcaecb](https://github.com/edxeth/pi-context/commit/4fcaecb))
- Keep raw failure logs out of Git ([ecde686](https://github.com/edxeth/pi-context/commit/ecde686))
- Keep validator output out of reports ([79023d6](https://github.com/edxeth/pi-context/commit/79023d6))
- Disclose terminal failures safely ([7b41ffd](https://github.com/edxeth/pi-context/commit/7b41ffd))
- Bind research artifacts to committed content ([c3d8e59](https://github.com/edxeth/pi-context/commit/c3d8e59))
- Isolate raw validation logs ([1ea94fa](https://github.com/edxeth/pi-context/commit/1ea94fa))
- Compare research artifact blob identities ([17d4a21](https://github.com/edxeth/pi-context/commit/17d4a21))
- Retain validator logs on runner host ([b7eeb42](https://github.com/edxeth/pi-context/commit/b7eeb42))
- Publish durable artifact links ([156cbf4](https://github.com/edxeth/pi-context/commit/156cbf4))
- Regenerate trusted report artifacts ([78ed0c6](https://github.com/edxeth/pi-context/commit/78ed0c6))
- Keep runner host logs private ([87dbab3](https://github.com/edxeth/pi-context/commit/87dbab3))
- Route ready issues without kind labels ([0aa5691](https://github.com/edxeth/pi-context/commit/0aa5691))
- **skills:** Discover npm-installed package skills via Pi layout ([ad31f6b](https://github.com/edxeth/pi-context/commit/ad31f6b))
- **ui:** Render counterfactual rows with self-inclusive percentages ([d2cb946](https://github.com/edxeth/pi-context/commit/d2cb946))
- **skills:** Drop catalog estimate when runtime rewrites inject content ([06484a0](https://github.com/edxeth/pi-context/commit/06484a0))
- **pi:** Restore extension compatibility with pi 0.99.2 ([7b24f10](https://github.com/edxeth/pi-context/commit/7b24f10))
- Skip Git hook setup for production installs ([3daf9cb](https://github.com/edxeth/pi-context/commit/3daf9cb))
- Patch critical development dependency paths ([a75db7e](https://github.com/edxeth/pi-context/commit/a75db7e))
- Refresh vulnerable tooling dependencies ([e35c16e](https://github.com/edxeth/pi-context/commit/e35c16e))
- Migrate to the current Pi SDK and record residual audit risk ([1434199](https://github.com/edxeth/pi-context/commit/1434199))
- **parser:** Keep additionalProperties and $defs in Anthropic tool schemas ([6f656d6](https://github.com/edxeth/pi-context/commit/6f656d6))
- **trace:** Load the extension set Pi resolves from settings ([79bed26](https://github.com/edxeth/pi-context/commit/79bed26))
- **trace:** Attribute from the live session instead of reloading extensions ([9404ac0](https://github.com/edxeth/pi-context/commit/9404ac0))
- **trace:** Attribute by source identity and the declared tool snapshot ([fc9f8ee](https://github.com/edxeth/pi-context/commit/fc9f8ee))
- **skills:** Find user skills in Pi's agent dir, not ~/.pi/agent ([66bce6f](https://github.com/edxeth/pi-context/commit/66bce6f))
- **skills:** List project skills only for a trusted project ([fddad07](https://github.com/edxeth/pi-context/commit/fddad07))
- **skills:** List package skills only from paths Pi loads ([1b1c1f3](https://github.com/edxeth/pi-context/commit/1b1c1f3))
- **parser:** Split Pi's tagged prompt into its own rows ([4a4fb34](https://github.com/edxeth/pi-context/commit/4a4fb34))
- **parser:** Anchor Pi's tagged sections on the text Pi renders ([606b724](https://github.com/edxeth/pi-context/commit/606b724))
- **parser:** Resolve prompt sections from coherent outer boundaries ([907cffb](https://github.com/edxeth/pi-context/commit/907cffb))
- **report:** Measure against Pi's base prompt, payload tools and live tool toggles ([23bc051](https://github.com/edxeth/pi-context/commit/23bc051))
- **report-view:** Wrap drill-in notes and mark re-enabled tools from the live set ([f36136b](https://github.com/edxeth/pi-context/commit/f36136b))
- **report:** Freeze the request snapshot and keep the measured request after toggles ([6c08295](https://github.com/edxeth/pi-context/commit/6c08295))
- **report-view:** Keep hidden tools selected in the next-request estimate ([816dd25](https://github.com/edxeth/pi-context/commit/816dd25))
- **parser:** Label Pi's own prompt [built-in SYSTEM.md] when no SYSTEM.md replaces it ([fde435c](https://github.com/edxeth/pi-context/commit/fde435c))
- **request-report:** Measure the kept head and each patch on in-place models ([f570c97](https://github.com/edxeth/pi-context/commit/f570c97))
- **request-report:** Find the kept head after earlier messages and say what each patch changed ([bd646e9](https://github.com/edxeth/pi-context/commit/bd646e9))
- **next-request:** Predict the next request after tool and skill changes as Pi and pi-ai send it ([a2fec61](https://github.com/edxeth/pi-context/commit/a2fec61))
- **next-request:** Declare tools as Pi does, name loadout recomputes and keep Disabled skills until /reload ([7743423](https://github.com/edxeth/pi-context/commit/7743423))
- **request-report:** Measure Pi's <tools> and <rules> in Pi's tool order ([8edf8aa](https://github.com/edxeth/pi-context/commit/8edf8aa))
- **skills:** Write Disabled where Pi reads it for each skill scope ([36bd2a3](https://github.com/edxeth/pi-context/commit/36bd2a3))
- **skills:** List skills through Pi's resolver and keep Disabled writes exact ([1d57bfe](https://github.com/edxeth/pi-context/commit/1d57bfe))
- **skills:** Write exact Disabled entries that name one skill folder ([f548938](https://github.com/edxeth/pi-context/commit/f548938))

### 💅 Refactors

- ⚠️  Rename extension to pi-context ([c68ac46](https://github.com/edxeth/pi-context/commit/c68ac46))

### 📖 Documentation

- Point links at edxeth/pi-context and keep history truthful ([2cb534c](https://github.com/edxeth/pi-context/commit/2cb534c))
- Update banner for pi-context rename ([6408602](https://github.com/edxeth/pi-context/commit/6408602))
- Add agent skills configuration ([3146d93](https://github.com/edxeth/pi-context/commit/3146d93))
- Record TypeScript standards pilot evidence ([c77aba9](https://github.com/edxeth/pi-context/commit/c77aba9))
- Remove per-test confirmation gate ([3a5da07](https://github.com/edxeth/pi-context/commit/3a5da07))
- Simplify agent verification guidance ([b6dcb21](https://github.com/edxeth/pi-context/commit/b6dcb21))
- Preserve Sandcastle runtime research ([dc6a6be](https://github.com/edxeth/pi-context/commit/dc6a6be))
- Make Sandcastle evidence durable ([2c366a0](https://github.com/edxeth/pi-context/commit/2c366a0))
- Pin GitHub permission evidence ([b4d58a9](https://github.com/edxeth/pi-context/commit/b4d58a9))
- Archive GitHub permission sources ([9a984f2](https://github.com/edxeth/pi-context/commit/9a984f2))
- Preserve combined taxonomy decisions ([30adbdb](https://github.com/edxeth/pi-context/commit/30adbdb))
- **domain:** Rename CONTEXT.md to GLOSSARY.md ([1c7400f](https://github.com/edxeth/pi-context/commit/1c7400f))
- **glossary:** Describe runtime Manual and the extension's settings file ([3df7986](https://github.com/edxeth/pi-context/commit/3df7986))
- Describe the Request Snapshot and the Extensions row ([3d097a8](https://github.com/edxeth/pi-context/commit/3d097a8))
- Describe the last-request conversation rule and the frozen Request Snapshot ([fe1b15b](https://github.com/edxeth/pi-context/commit/fe1b15b))
- Describe Prompt updates as the patches Pi sends after the first prompt ([706aaed](https://github.com/edxeth/pi-context/commit/706aaed))
- **glossary:** Disabled writes to the settings of the skill's own scope ([6b792d6](https://github.com/edxeth/pi-context/commit/6b792d6))
- **glossary:** Disabled and Enabled follow Pi's resolver per skill scope ([4d2bae9](https://github.com/edxeth/pi-context/commit/4d2bae9))

### 🏡 Chore

- Adopt TypeScript 7 coding standards ([fa3ffd8](https://github.com/edxeth/pi-context/commit/fa3ffd8))
- Apply resolved standards feedback ([3041bdc](https://github.com/edxeth/pi-context/commit/3041bdc))
- Add Sandcastle reports for issue 28 ([a2a8cd5](https://github.com/edxeth/pi-context/commit/a2a8cd5))
- Use GPT-5.6 Sol for Sandcastle ([d8baf79](https://github.com/edxeth/pi-context/commit/d8baf79))
- Set Sandcastle ZAI fallback ([6c2e9b4](https://github.com/edxeth/pi-context/commit/6c2e9b4))
- Raise Sandcastle Sol thinking ([b4c2214](https://github.com/edxeth/pi-context/commit/b4c2214))
- Remove the unused Sandcastle runner ([3a96c78](https://github.com/edxeth/pi-context/commit/3a96c78))
- Drop references to the removed skills-persistence module ([f5f0808](https://github.com/edxeth/pi-context/commit/f5f0808))

### ✅ Tests

- Replace SMOKE_PENDING with SMOKE_VERIFIED ([ea7754b](https://github.com/edxeth/pi-context/commit/ea7754b))
- **tooling:** Give lint contract cases a 30 s budget ([bae03bd](https://github.com/edxeth/pi-context/commit/bae03bd))

#### ⚠️ Breaking Changes

- ⚠️  Rename extension to pi-context ([c68ac46](https://github.com/edxeth/pi-context/commit/c68ac46))

### ❤️ Contributors

- Edxeth
- Will Hampson
- Sandcastle AFK

## v0.6.5

compare changes (v0.6.4...v0.6.5)

### 🩹 Fixes

- Reconcile prompt token drilldowns (8869297)
- Harden token budget accuracy (a3dc36e)

### 💅 Refactors

- Deepen skill management modules (a5a559b)
- Extract skill visibility store (b3264a2)
- Extract source trace report (af8a3a4)

### 📖 Documentation

- Migrate agent memory to napkin (a021f52)

### ❤️ Contributors

- Test ([@songkang666](https://github.com/songkang666))

## v0.6.4

compare changes (v0.6.3...v0.6.4)

### 🩹 Fixes

- Count compact LLM-visible tool schemas (#8)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.6.2...main

compare changes (v0.6.2...main)

### 📖 Documentation

- Document active tool accounting (c23c979)

### ❤️ Contributors

- Test ([@songkang666](https://github.com/songkang666))

## v0.6.1...main

compare changes (v0.6.1...main)

### 🩹 Fixes

- Use npm-renderable README image URLs (93b94a7)

### ❤️ Contributors

- Test ([@songkang666](https://github.com/songkang666))

## v0.6.0...main

compare changes (v0.6.0...main)

### 🩹 Fixes

- Publish README image assets (ebe04d7)

### ❤️ Contributors

- Test ([@songkang666](https://github.com/songkang666))

## v0.5.0...main

compare changes (v0.5.0...main)

### 🚀 Enhancements

- Respect active tool state in the token budget (07357de)

### 🩹 Fixes

- Restore tools view interactions (eedd3ce)

### 📖 Documentation

- Update screenshots for v0.5.0 features (8ee6027)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.4.0...main

compare changes (v0.4.0...main)

### 🚀 Enhancements

- **trace:** Add on-demand Base prompt source tracing (fced41e)
- Show tool definition tokens in budget breakdown (3ee59b3)
- Open tool definitions in editor via 'e' key (575639f)

### 🩹 Fixes

- Shorten 'Tool definitions' to 'Tools' in stacked bar legend (fc0872d)
- Pad stacked bar legend to fill available width (2b9c88f)
- Apply dim styling to legend padding for consistent background (97c8959)
- **legend:** Remove redundant manual padding (29758b0)

### 📖 Documentation

- **plan:** Add skill-editor walkthrough and sync memory state (c09d9d7)
- Update AGENTS.md and README for trace feature (1de4610)
- Update README and CHANGELOG for v0.5.0 features (d426c28)

### 🏡 Chore

- Update memory with tool definitions feature and test count (30c35a0)

### ✅ Tests

- **e2e:** Add trace mode tests and fix overlay drilldown (aff1565)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.4.0...main

compare changes (v0.4.0...main)

### 🚀 Enhancements

- **trace:** Add on-demand Base prompt source tracing (fced41e)
- Show tool definition tokens in budget breakdown (3ee59b3)
- Open tool definitions in editor via 'e' key (575639f)

### 🩹 Fixes

- Shorten 'Tool definitions' to 'Tools' in stacked bar legend (fc0872d)
- Pad stacked bar legend to fill available width (2b9c88f)
- Apply dim styling to legend padding for consistent background (97c8959)
- **legend:** Remove redundant manual padding (29758b0)

### 📖 Documentation

- **plan:** Add skill-editor walkthrough and sync memory state (c09d9d7)
- Update AGENTS.md and README for trace feature (1de4610)

### 🏡 Chore

- Update memory with tool definitions feature and test count (30c35a0)

### ✅ Tests

- **e2e:** Add trace mode tests and fix overlay drilldown (aff1565)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.3.0...main

compare changes (v0.3.0...main)

### 🚀 Enhancements

- View any section in editor from sections mode (7bd4138)

### 🩹 Fixes

- Drop md files from lint-staged oxfmt rule (f0dc971)
- Don't delete temp file after editor exits (bf6406f)

### 🏡 Chore

- Update memory state (0879333)
- Update memory state (6884b9f)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.1.3...main

compare changes (v0.1.3...main)

### 🚀 Enhancements

- Replace heuristic with BPE tokenization via gpt-tokenizer (6366044)
- Replace heuristic with BPE tokenization via gpt-tokenizer (#1)
- Add skill toggle types and fast-check dependency (876b334)
- Add skill discovery module with filesystem scanning (7fddba3)
- Add skill persistence module with settings and frontmatter support (ad9f3b2)
- Add skill-toggle mode to BudgetOverlay (80182cb)
- Wire skill discovery into the report command (bdd19b6)
- Add tmux e2e harness, vitest e2e config, and test:e2e script (250e904)
- E2e TUI tests via tmux (#skill-toggle) (86e7aaa)
- Add getEditor() helper (83147ea)
- Open skill in editor with 'e' key in skill-toggle mode (f755f1f)
- Support 'e' to edit AGENTS.md files in drilldown mode (8c89ace)

### 🩹 Fixes

- **ci:** Specify pnpm version in package.json and ignore scripts dir (1237674)
- **ci:** Ignore gpt-tokenizer in knip and fix gitleaks path (8b32b66)
- Resolve disable paths from settings base dir, add rollback and package discovery (b0bac61)
- Address code review findings (P1 nav bounds, P2 persistence/settings/scan) (4409611)
- Update skill modes after successful save to prevent UI snap-back (be38683)
- Scope lint ignore to src/e2e/ instead of all test files (091eb58)

### 📖 Documentation

- Add skill toggle integration plan (3a4ac1a)
- Add e2e TUI tests implementation plan (2b6df7e)
- Update AGENTS.md with e2e test commands and file map (bcb86bf)
- Add open-skill-in-editor implementation plan (8128dca)

### 📦 Build

- Move gpt-tokenizer to dependencies (f1120e5)

### 🏡 Chore

- Migrate agent memory from .gcc to .memory (d6c96b4)
- Update memory state (de7676e)

### ✅ Tests

- Update estimateTokens tests for BPE tokenization (0d861fc)
- Relax totalTokens assertion to work with BPE (974756b)
- Add e2e overlay rendering and navigation tests (7fa96e7)
- Add e2e skill-toggle mode tests (9e9a969)
- Add failing tests for getEditor() (f5a0d23)
- Add e2e tests for open-skill-in-editor (8336717)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.1.3...main

compare changes (v0.1.3...main)

### 🚀 Enhancements

- Replace heuristic with BPE tokenization via gpt-tokenizer (6366044)
- Replace heuristic with BPE tokenization via gpt-tokenizer (#1)

### 🩹 Fixes

- **ci:** Specify pnpm version in package.json and ignore scripts dir (1237674)
- **ci:** Ignore gpt-tokenizer in knip and fix gitleaks path (8b32b66)

### 📦 Build

- Move gpt-tokenizer to dependencies (f1120e5)

### ✅ Tests

- Update estimateTokens tests for BPE tokenization (0d861fc)
- Relax totalTokens assertion to work with BPE (974756b)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.1.2...main

compare changes (v0.1.2...main)

### 📖 Documentation

- Add banner image to README (e6205c0)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.1.1...main

compare changes (v0.1.1...main)

### 📖 Documentation

- Document changelog workflow in AGENTS.md and README.md (b07eb9a)
- Improve README structure, add badges and contributing section (d64d5db)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.1.0...main

compare changes (v0.1.0...main)

### 🏡 Chore

- Add changelog with changelogen automation (733e203)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>

## v0.1.0

### 🚀 Enhancements

- Add system prompt parser with section breakdown (b44950e)
- Add report formatter for parsed prompt sections (1869f66)
- Add TUI report view component for context budget (3edf37d)
- Register /context-budget command (1e2b236)
- Redesign report UI with overlay, visualization bars, and drill-down table (20a9903)

### 📖 Documentation

- Add context budget analyzer implementation plan (b5185da)
- Add README and MIT license (1a31edb)
- Add report UI redesign plan (174689a)

### 🏡 Chore

- Remove unused pi-ai dependency (2861629)
- Pass all checks — fix lint, typecheck, dead code (49a8176)
- Declare pi runtime deps as peerDependencies (d302264)
- Rename the project (336a782)
- Remove private flag (845ecdc)
- Move pi packages to peerDependencies, skip devDeps on install (45f4787)
- Skip peer dep auto-install for pi install (db835ad)
- Suppress husky not-found noise on install (2c018c3)
- Remove prepare script to silence npm install output (4b49e81)
- Add husky to knip ignoreDependencies (9ca396a)

### ❤️ Contributors

- Will Hampson <will@ggl.slmail.me>
