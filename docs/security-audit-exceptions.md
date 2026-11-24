# Dependency audit exceptions

## Scope

The full development audit is not clean. This document records a specific residual risk; it does not suppress `pnpm audit`, alter lint rules, or accept unrelated future findings.

Development uses `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` 1.6.0. The extension requires the corresponding 1.x host APIs from 1.6.0. Run `pnpm audit --json` after dependency changes and reassess the actual dependency paths.

The production dependency set (`pnpm audit --prod`) has no known vulnerabilities.

## Zod memory exhaustion on oversized arrays

- **Advisory:** [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
- **Affected installed package:** `zod@3.25.76`.
- **Severity:** high.
- **Published patch:** `zod@4.6.6`. The 3.x line has no patched release; 3.25.76 is its latest version.
- **Reviewed:** 2026-11-24.
- **Review due:** 2026-12-24, or earlier if the conditions below change.
- **Owner:** repository maintainer.

### Dependency paths

1. `@factory/eslint-plugin@0.1.0` → `eslint-plugin-react-compiler@19.1.0-rc.2` → `zod@3.25.76`. This is a direct `zod ^3` dependency, and the plugin's latest release still requires it.
2. `@earendil-works/pi-coding-agent@1.6.0` → `@earendil-works/pi-ai@1.6.0` → `@anthropic-ai/sdk` and `openai`, which take `zod` as an optional peer (`^3.25 || ^4.0`). pnpm satisfies the peer with the copy from path 1. A `pnpm.overrides` entry does not change that peer choice, and it would not remove path 1.

The other `zod` copies in the tree are 4.6.7 and are not affected.

### Risk and decision

An attacker who can submit a large array to a Zod array schema without a length limit can make validation allocate one issue per failing element until the process runs out of memory. Both paths are development tooling: lint plugin code, and the Pi SDK that tests and type checks import. The installed extension uses the host Pi, not this copy, and `pnpm audit --prod` is clean. Project commands do not feed external input to these schemas.

Keep the existing lint checks. Accept this residual risk while the lint plugin requires Zod 3. Do not force `zod@4` onto `eslint-plugin-react-compiler` with an override; it and `zod-validation-error@3` are built for the Zod 3 API.

### Reassessment triggers

- `@factory/eslint-plugin` or `eslint-plugin-react-compiler` releases a version that drops Zod 3.
- A patched Zod 3 release appears.
- A tool starts validating externally supplied data with these Zod copies.
- Zod enters the installed extension's production dependency set.
- The review date is reached.

### Verification

- `pnpm audit --json` reports this advisory until remediation is available; there is no ignore list.
- Confirm the version and dependency paths with `pnpm why zod`.
- Confirm ordinary project behavior with `pnpm run check`.
- Confirm the production set with `pnpm audit --prod`.

## Previously reviewed exceptions that no longer apply

- **Braces stack exhaustion** ([GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm), reviewed 2026-10-08): `pnpm audit` no longer reports it for the installed `braces@3.0.3`.
- **Minimatch globparts amplification** ([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)): cleared by refreshing `@typescript-eslint/*` to a release that uses `minimatch@11`.
- **Vitest mocker** advisory: cleared by `vitest@4.1.12`.
- Earlier tooling refreshes removed the Windows Esbuild development-server finding, and the SDK migration removed the old-scope Pi, ZIP-extraction and FTP findings. Any recurrence needs new triage rather than reuse of an old exception.
