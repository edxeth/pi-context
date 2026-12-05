# pi-token-burden Context

This context names the project-specific concepts used when discussing token-budget analysis and skill management in `pi-token-burden`.

## Language

**Token Budget Pipeline**:
The flow that turns pi's assembled prompt and tool schemas into measured budget sections.
_Avoid_: parser flow, reporting pipeline

**Budget Section**:
A measured part of the model-facing context, such as Combined System Prompt, Combined Tool Definitions, Project Instructions, Skill Catalog, Session Metadata, or Prompt Boundary Overhead.
_Avoid_: component, bucket, Base prompt

**Combined System Prompt**:
The effective literal system/developer prompt text assembled from pi core, user config, active tool prompt text, project instructions, skills, metadata, and extension contributions.
_Avoid_: Base prompt, preamble, core instructions

**Prompt Boundary Overhead**:
The counted reconciliation row under Combined System Prompt for token or character differences caused by BPE boundaries and separators between measured literal prompt spans.
_Avoid_: Base prompt overhead; do not use it for prompt text that no row owns (that is **Unattributed Prompt Text**)

**Unattributed Prompt Text**:
The Budget Section, labelled `Unattributed prompt text`, that counts the characters of the prompt no other row owns: text the parser cannot place with certainty, such as a section whose end the text alone cannot decide. It holds literal prompt text, so rows always sum to the total; it is not a reconciliation of BPE boundaries, which is **Prompt Boundary Overhead**.
_Avoid_: unknown text, leftover overhead

**Combined Tool Definitions**:
The effective tool/function schema payload assembled from active pi core tools, extension tools, SDK/custom tools, and provider envelope overhead. This is not literal system-prompt text.
_Avoid_: tool prompt, tool text, tools in prompt

**Request Snapshot**:
The last model request as pi-token-burden's hooks saw it, kept as immutable copies: the run's forced prompt and pi-token-burden's Manual/Enabled map (`before_agent_start`), the request's system messages and Pi's base prompt options (`context_with_system`; the base options are read with the request once `/token-burden` has run in the session, otherwise frozen when the report first opens), the measured provider payload (`before_provider_request`, the last call before the response when a request is retried) and the provider-reported input (`message_end`). Pi's own conversation is read from the session at the request's leaf. The report measures it when it opens ("as of the last request"); later tool or skill changes show only as a next-request estimate. Handlers that load after pi-token-burden can change the provider request after it, unseen.
_Avoid_: live prompt, sent prompt cache

**Extensions Row**:
The Budget Section, labelled `Extensions [+added −removed]`, that holds every change other extensions made to Pi's prompt and conversation for the measured request that pi-token-burden could see, net (it can be negative), counted in the total. Its rows name what changed (added, removed or replaced section by tag, forced prompt, provider-request text, text added to the last request's conversation), never an extension, because Pi records no owner for prompt changes. The user's text, Pi's own text and messages saved in the session are not extension changes. Tools, tool history and Pi's tool notices stay in Combined Tool Definitions.
_Avoid_: Extension section, extension prompt additions

**Skill Management Session**:
A pending editing session for skill visibility states before changes are saved to pi settings (Disabled) and the extension's settings file (Manual/Enabled).
_Avoid_: skill toggle state, skill UI state

**Skill Visibility State**:
The user-visible state of a skill: Enabled, Manual, or Disabled. Manual has the meaning of Pi's native `disable-model-invocation: true` (the model cannot see or call the skill; the user can via `/skill:name`); the extension applies it at runtime from its settings file or honours it from the skill's own frontmatter. Disabled maps to Pi's native `-path` entry in the list Pi's resolver reports for that skill (user settings, the trusted project's `.pi/settings.json`, or the package entry's `skills` filter), written as the skill's full path (`~/…` under HOME) in a top-level `skills` list, where Pi matches relative entries against several base dirs, and relative to the package in a package filter; when a pattern or include filter would still exclude the skill, Enabled also adds a `+path`, as `pi config` does.
_Avoid_: disable mode, toggle value

**Skill Visibility Store**:
The durable persistence module for Skill Visibility State: `-path` entries for Disabled in the settings Pi applies to each skill's scope (user settings, the trusted project's `.pi/settings.json`, or the package entry's `skills` filter), and the `skills["disable-model-invocation"]` map in `pi-token-burden.json` for Manual (`true`) and for Enabled over an author-shipped flag (`false`). It never writes a SKILL.md.
_Avoid_: skill persistence, toggle storage

**Skill Invocation Override**:
The runtime application of the `skills["disable-model-invocation"]` map in `pi-token-burden.json` to the run's skill list (`before_agent_start`) and to the measured idle prompt. A pi-subagents helper annotation (`PI_SUBAGENT_SKILL_VISIBILITY`) wins for the names it annotates. Applies only in sessions that load the extension.
_Avoid_: manual cache, frontmatter heal, hidden skills

**Token Burden Settings File**:
`<agentDir>/pi-token-burden.json`, the extension's own state: `skills["disable-model-invocation"]` and `tools` (`-name` entries). Replaces the settings.json keys `tokenBurdenManualSkills` and `tokenBurdenDisabledTools`, which a one-time migration moves.
_Avoid_: extension keys in settings.json

**Source Trace**:
An attribution report for the exact Tool Prompt Text spans. It connects visible tool-list and rules text (Pi's `<tools>` and `<rules>` sections; `Available tools` and `Guidelines` on Pi before 0.86) to Pi Core, SDK/custom, extension, shared, or unattributed evidence.
_Avoid_: provenance view, attribution mode, Base prompt trace

**Source Trace Report**:
The interactive view model for Source Trace buckets, evidence lookup, labels, and cached trace results.
_Avoid_: trace UI state, attribution helper

## Relationships

- The **Token Budget Pipeline** produces **Budget Sections**.
- **Combined System Prompt** and **Combined Tool Definitions** are top-level **Budget Sections** for separate model-facing API surfaces.
- **Combined System Prompt** child rows explain literal prompt-text contributors; **Prompt Boundary Overhead** reconciles measured spans with the parent.
- **Combined Tool Definitions** child rows explain tool-schema contributors.
- A **Request Snapshot** yields Pi's own prompt rows, the **Extensions Row**, and the declared tools; rows and the **Extensions Row** sum to the request's total.
- A **Skill Management Session** changes **Skill Visibility State** values before persistence.
- A **Skill Visibility Store** persists **Skill Visibility State** values after a **Skill Management Session** save.
- The **Skill Invocation Override** applies the Manual part of the **Token Burden Settings File** at runtime.
- **Skill Visibility State** affects the Skill Catalog **Budget Section** token count.
- A **Source Trace** explains the selected Tool Prompt Text **Budget Section** spans.
- A **Source Trace Report** presents **Source Trace** buckets and evidence to the overlay.

## Example dialogue

> **Dev:** "When the user cycles a skill in the **Skill Management Session**, should the Skill Catalog **Budget Section** update immediately?"
> **Domain expert:** "Yes — pending **Skill Visibility State** changes should update the displayed token impact before they are saved."

## Flagged ambiguities

- "disabled" can mean either unavailable to pi or blocked from model invocation. Resolved: use **Skill Visibility State** values: Enabled, Manual, Disabled. Avoid "hidden": Pi's own flag name (`disable-model-invocation`) also contains "disable", so a third near-synonym only obscures who retains access (Manual = user-only, Disabled = no one).
- "Base prompt" can mean pi core, a parser span, or all literal prompt text. Resolved for new product language: use **Combined System Prompt** for the literal prompt surface and source-attributed child rows for contributors.
