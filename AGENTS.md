# pi-context

A pi extension that measures model-facing prompt and tool-schema tokens and presents the breakdown in the `/context` TUI.

## Verification

- Inspect the nearest tests before changing behavior and add or adjust coverage appropriate to the change.
- Run focused checks while working, then run `pnpm run check` before committing.
- For user-visible extension changes, also run `pi -e ./src/index.ts` and exercise the changed flow.
- For documentation-only changes, verify every path, command, and claim against the repository.

Work is complete when each requirement is backed by passing command output or an exercised interface.

When blocked, use **1-3-1**: state one problem, three options, and one recommendation, then wait for the user before implementing an option.

## Context pointers

- **Domain language:** use the vocabulary in `GLOSSARY.md` when you name things or introduce terminology.
- **Commands:** `pnpm run test:e2e` requires tmux and is not part of `pnpm run check`; run it after a change to the overlay.
- **File names:** kebab-case under `src/`. A unit test sits beside its source as `<name>.test.ts`; a test that spans modules is named for the behavior it covers, as `src/disabled-skill-scope.test.ts` is.

## Change boundaries

Get the user's approval before:

- adding a dependency;
- registering a tool that executes shell commands;
- changing lint rules.

Keep TypeScript free of `any`; model values with precise types, and check data at runtime boundaries with hand-written type guards, as `src/system-prompt-options.ts` does. Keep credentials outside the repository. Write `CHANGELOG.md` entries by hand under `## [Unreleased]`, in the format of its newest section; sections below `## v0.7.0` are older generated history and stay as they are.

When instructions conflict, requirements change, architecture shifts, or project documentation is inaccurate, surface the mismatch and propose the relevant rules or glossary update. Wait for confirmation before making that documentation change.
