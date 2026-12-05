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
- **File names:** kebab-case under `src/`, with each test beside its source as `<name>.test.ts`.

## Change boundaries

Get the user's approval before:

- adding a dependency;
- registering a tool that executes shell commands;
- changing lint rules.

Keep TypeScript free of `any`; model values with precise types and TypeBox schemas at runtime boundaries. Keep credentials outside the repository. Generate `CHANGELOG.md` through the package scripts.

When instructions conflict, requirements change, architecture shifts, or project documentation is inaccurate, surface the mismatch and propose the relevant rules or glossary update. Wait for confirmation before making that documentation change.
