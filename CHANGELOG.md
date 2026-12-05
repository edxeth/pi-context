# Changelog


## v0.7.0

[compare changes](https://github.com/edxeth/pi-context/compare/v0.6.5...v0.7.0)

### 🚀 Enhancements

- Add Sandcastle AFK workflow ([5f0bcd1](https://github.com/edxeth/pi-context/commit/5f0bcd1))
- Preserve Sandcastle failure repro logs ([dbcf0c0](https://github.com/edxeth/pi-context/commit/dbcf0c0))
- **parser:** Match Pi 0.84 prompt shape and reorder sections ([65f464b](https://github.com/edxeth/pi-context/commit/65f464b))
- **ui:** Count estimated skills catalog in overlay totals ([6eac7bc](https://github.com/edxeth/pi-context/commit/6eac7bc))
- Add tool toggling with persistence and update-proof manual skills ([bcaa809](https://github.com/edxeth/pi-context/commit/bcaa809))
- **parser:** Carve injected skill catalogs into a measured section ([23444df](https://github.com/edxeth/pi-context/commit/23444df))
- **tools:** Flag active tools re-enabled by another extension ([de150df](https://github.com/edxeth/pi-context/commit/de150df))
- **skills:** Apply Manual at runtime from the extension's settings file ([17131d1](https://github.com/edxeth/pi-context/commit/17131d1))
- **report:** Measure the last request and group extension changes in one Extensions row ([03cef9a](https://github.com/edxeth/pi-context/commit/03cef9a))

### 🩹 Fixes

- Address standards pilot review findings ([58f19b3](https://github.com/edxeth/pi-context/commit/58f19b3))
- Harden Sandcastle live runtime ([3341b44](https://github.com/edxeth/pi-context/commit/3341b44))
- Repair missing Sandcastle result blocks ([24328c2](https://github.com/edxeth/pi-context/commit/24328c2))
- Align Sandcastle continuation contracts ([6b1411d](https://github.com/edxeth/pi-context/commit/6b1411d))
- Validate Sandcastle output repairs ([9613276](https://github.com/edxeth/pi-context/commit/9613276))
- Pin sandbox pnpm runtime ([edc0b65](https://github.com/edxeth/pi-context/commit/edc0b65))
- Reject contradictory review verdicts ([c04e2c3](https://github.com/edxeth/pi-context/commit/c04e2c3))
- Verify published research artifacts ([d694e94](https://github.com/edxeth/pi-context/commit/d694e94))
- Keep raw failure logs out of Git ([462894c](https://github.com/edxeth/pi-context/commit/462894c))
- Keep validator output out of reports ([ae180dd](https://github.com/edxeth/pi-context/commit/ae180dd))
- Disclose terminal failures safely ([05d7104](https://github.com/edxeth/pi-context/commit/05d7104))
- Bind research artifacts to committed content ([3a1b987](https://github.com/edxeth/pi-context/commit/3a1b987))
- Isolate raw validation logs ([b2f0a2c](https://github.com/edxeth/pi-context/commit/b2f0a2c))
- Compare research artifact blob identities ([1f2fcc1](https://github.com/edxeth/pi-context/commit/1f2fcc1))
- Retain validator logs on runner host ([efb1616](https://github.com/edxeth/pi-context/commit/efb1616))
- Publish durable artifact links ([ca7f440](https://github.com/edxeth/pi-context/commit/ca7f440))
- Regenerate trusted report artifacts ([9c8448d](https://github.com/edxeth/pi-context/commit/9c8448d))
- Keep runner host logs private ([bfb1d51](https://github.com/edxeth/pi-context/commit/bfb1d51))
- Route ready issues without kind labels ([e1a5bfb](https://github.com/edxeth/pi-context/commit/e1a5bfb))
- **skills:** Discover npm-installed package skills via Pi layout ([10c3713](https://github.com/edxeth/pi-context/commit/10c3713))
- **ui:** Render counterfactual rows with self-inclusive percentages ([d05c193](https://github.com/edxeth/pi-context/commit/d05c193))
- **skills:** Drop catalog estimate when runtime rewrites inject content ([f2612b0](https://github.com/edxeth/pi-context/commit/f2612b0))
- **pi:** Restore extension compatibility with pi 0.99.2 ([b8101e0](https://github.com/edxeth/pi-context/commit/b8101e0))
- Skip Git hook setup for production installs ([a20d24a](https://github.com/edxeth/pi-context/commit/a20d24a))
- Patch critical development dependency paths ([103cb92](https://github.com/edxeth/pi-context/commit/103cb92))
- Refresh vulnerable tooling dependencies ([4adf7f6](https://github.com/edxeth/pi-context/commit/4adf7f6))
- Migrate to the current Pi SDK and record residual audit risk ([93821fc](https://github.com/edxeth/pi-context/commit/93821fc))
- **parser:** Keep additionalProperties and $defs in Anthropic tool schemas ([a66d131](https://github.com/edxeth/pi-context/commit/a66d131))
- **trace:** Load the extension set Pi resolves from settings ([9fd252b](https://github.com/edxeth/pi-context/commit/9fd252b))
- **trace:** Attribute from the live session instead of reloading extensions ([64c66e1](https://github.com/edxeth/pi-context/commit/64c66e1))
- **trace:** Attribute by source identity and the declared tool snapshot ([c494fe0](https://github.com/edxeth/pi-context/commit/c494fe0))
- **skills:** Find user skills in Pi's agent dir, not ~/.pi/agent ([196245c](https://github.com/edxeth/pi-context/commit/196245c))
- **skills:** List project skills only for a trusted project ([7517932](https://github.com/edxeth/pi-context/commit/7517932))
- **skills:** List package skills only from paths Pi loads ([63e1204](https://github.com/edxeth/pi-context/commit/63e1204))
- **parser:** Split Pi's tagged prompt into its own rows ([1110da0](https://github.com/edxeth/pi-context/commit/1110da0))
- **parser:** Anchor Pi's tagged sections on the text Pi renders ([4b265a3](https://github.com/edxeth/pi-context/commit/4b265a3))
- **parser:** Resolve prompt sections from coherent outer boundaries ([ab8c69a](https://github.com/edxeth/pi-context/commit/ab8c69a))
- **report:** Measure against Pi's base prompt, payload tools and live tool toggles ([e7c4b6b](https://github.com/edxeth/pi-context/commit/e7c4b6b))
- **report-view:** Wrap drill-in notes and mark re-enabled tools from the live set ([4421ff4](https://github.com/edxeth/pi-context/commit/4421ff4))
- **report:** Freeze the request snapshot and keep the measured request after toggles ([4b36e0b](https://github.com/edxeth/pi-context/commit/4b36e0b))
- **report-view:** Keep hidden tools selected in the next-request estimate ([1745114](https://github.com/edxeth/pi-context/commit/1745114))
- **parser:** Label Pi's own prompt [built-in SYSTEM.md] when no SYSTEM.md replaces it ([9d91b15](https://github.com/edxeth/pi-context/commit/9d91b15))
- **request-report:** Measure the kept head and each patch on in-place models ([4cf10ee](https://github.com/edxeth/pi-context/commit/4cf10ee))
- **request-report:** Find the kept head after earlier messages and say what each patch changed ([b9a01a1](https://github.com/edxeth/pi-context/commit/b9a01a1))
- **next-request:** Predict the next request after tool and skill changes as Pi and pi-ai send it ([ec4d7d4](https://github.com/edxeth/pi-context/commit/ec4d7d4))
- **next-request:** Declare tools as Pi does, name loadout recomputes and keep Disabled skills until /reload ([25cf914](https://github.com/edxeth/pi-context/commit/25cf914))
- **request-report:** Measure Pi's <tools> and <rules> in Pi's tool order ([8b8b903](https://github.com/edxeth/pi-context/commit/8b8b903))
- **skills:** Write Disabled where Pi reads it for each skill scope ([6005f0e](https://github.com/edxeth/pi-context/commit/6005f0e))
- **skills:** List skills through Pi's resolver and keep Disabled writes exact ([7db9c95](https://github.com/edxeth/pi-context/commit/7db9c95))
- **skills:** Write exact Disabled entries that name one skill folder ([6d0b389](https://github.com/edxeth/pi-context/commit/6d0b389))

### 💅 Refactors

- ⚠️  Rename extension to pi-context ([36709a8](https://github.com/edxeth/pi-context/commit/36709a8))

### 📖 Documentation

- Point links at edxeth/pi-context and keep history truthful ([b48b1bc](https://github.com/edxeth/pi-context/commit/b48b1bc))
- Update banner for pi-context rename ([1409b3c](https://github.com/edxeth/pi-context/commit/1409b3c))
- Add agent skills configuration ([8b8bc4e](https://github.com/edxeth/pi-context/commit/8b8bc4e))
- Record TypeScript standards pilot evidence ([7a84901](https://github.com/edxeth/pi-context/commit/7a84901))
- Remove per-test confirmation gate ([c9346c9](https://github.com/edxeth/pi-context/commit/c9346c9))
- Simplify agent verification guidance ([82769a7](https://github.com/edxeth/pi-context/commit/82769a7))
- Preserve Sandcastle runtime research ([97d0dd3](https://github.com/edxeth/pi-context/commit/97d0dd3))
- Make Sandcastle evidence durable ([98759ff](https://github.com/edxeth/pi-context/commit/98759ff))
- Pin GitHub permission evidence ([b525490](https://github.com/edxeth/pi-context/commit/b525490))
- Archive GitHub permission sources ([565d86b](https://github.com/edxeth/pi-context/commit/565d86b))
- Preserve combined taxonomy decisions ([c04ff1b](https://github.com/edxeth/pi-context/commit/c04ff1b))
- **domain:** Rename CONTEXT.md to GLOSSARY.md ([3218fad](https://github.com/edxeth/pi-context/commit/3218fad))
- **glossary:** Describe runtime Manual and the extension's settings file ([4e777e5](https://github.com/edxeth/pi-context/commit/4e777e5))
- Describe the Request Snapshot and the Extensions row ([8dca2c4](https://github.com/edxeth/pi-context/commit/8dca2c4))
- Describe the last-request conversation rule and the frozen Request Snapshot ([f95eaef](https://github.com/edxeth/pi-context/commit/f95eaef))
- Describe Prompt updates as the patches Pi sends after the first prompt ([b8d46e6](https://github.com/edxeth/pi-context/commit/b8d46e6))
- **glossary:** Disabled writes to the settings of the skill's own scope ([358c69f](https://github.com/edxeth/pi-context/commit/358c69f))
- **glossary:** Disabled and Enabled follow Pi's resolver per skill scope ([dd1055a](https://github.com/edxeth/pi-context/commit/dd1055a))

### 🏡 Chore

- Adopt TypeScript 7 coding standards ([473705f](https://github.com/edxeth/pi-context/commit/473705f))
- Apply resolved standards feedback ([d5fca5d](https://github.com/edxeth/pi-context/commit/d5fca5d))
- Add Sandcastle reports for issue 28 ([2e10fe6](https://github.com/edxeth/pi-context/commit/2e10fe6))
- Use GPT-5.6 Sol for Sandcastle ([afa7781](https://github.com/edxeth/pi-context/commit/afa7781))
- Set Sandcastle ZAI fallback ([28b3b05](https://github.com/edxeth/pi-context/commit/28b3b05))
- Raise Sandcastle Sol thinking ([4a2c449](https://github.com/edxeth/pi-context/commit/4a2c449))
- Remove the unused Sandcastle runner ([c4b5bea](https://github.com/edxeth/pi-context/commit/c4b5bea))
- Drop references to the removed skills-persistence module ([367c843](https://github.com/edxeth/pi-context/commit/367c843))

### ✅ Tests

- Replace SMOKE_PENDING with SMOKE_VERIFIED ([f294edf](https://github.com/edxeth/pi-context/commit/f294edf))
- **tooling:** Give lint contract cases a 30 s budget ([f0a3c4e](https://github.com/edxeth/pi-context/commit/f0a3c4e))

#### ⚠️ Breaking Changes

- ⚠️  Rename extension to pi-context ([36709a8](https://github.com/edxeth/pi-context/commit/36709a8))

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
