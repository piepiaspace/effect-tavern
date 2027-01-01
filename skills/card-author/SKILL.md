---
name: card-author
description: Author, revise, port, and validate Effect Tavern cards (`Card` YAML/JSON). Use for prose, openings, `state`, `logic`, `lore`, `passages`, `storybook`, `pipeline`, `theaters`, `views` (`ViewSpec`), SillyTavern porting, and `tavern card` or workshop catalog workflows.
---

# Card Author

Effect Tavern cards are declarative YAML or JSON documents validated against the `Card` schema.

## 1. Author's Intent

Start from the author's materials and intent. Pure prose cards (zero `state`, `logic`, or `views`) and structured cards (state, meters, branching plots, logic, views) are equally valid.

- **Protect author prose verbatim.** Unless asked to draft or rewrite, never paraphrase or trim `persona`, `fiction`, `lore`, `greetings`, `passages`, `x-prompt`, theater `text`, or `judge`.
- **Before drafting or revising prose or standing directives**, read [references/prose-craft.md](references/prose-craft.md).
- **Declare structure only for host-managed behavior** (enforce, persist, filter, or render).

## 2. Card Structure

Every card requires five keys (`id`, `fiction`, `greetings`, `lore`, `guard`); unused lists are `[]` and all other keys are optional.

Minimal valid shell:

```yaml
id: my-card
fiction: []
greetings: []
lore: []
guard: []
```

Minimal authored shape (angle brackets mark structure only—never ship them literally; leave newly added unauthored slots as `""` so `empty-text` blocks install until written):

```yaml
id: my-card
title: <card title>
fiction:
  - id: premise
    text: <author text>
greetings:
  - text: <author text>
lore: []
guard: []
```

| Field(s)                                           | Responsibility                                                                                                                                                                                                |
| :------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `title`, `summary`, `creator`, `version`, `source` | Card-page metadata only; never sent to models.                                                                                                                                                                |
| `names`                                            | Single-pass `{{key}}` macro table (`user` is reserved for the active persona).                                                                                                                                |
| `persona`                                          | Optional default player identity (`{ name?, text? }`). Omit to accept the player's default persona; only the active persona's name binds `{{user}}`. For director-style works, omit `persona` and `{{user}}`. |
| `fiction`                                          | Narrative fragments and `when`-gated bands sent to `narrate`. Every gated entry takes a plain-language `condition`; sibling bands on one dimension share a `group`.                                           |
| `greetings`                                        | Openings (`text` and/or `note`) plus route `patches` and `events`.                                                                                                                                            |
| `lore`                                             | Standing entries (`activation: "always"`) or on-demand / layered knowledge (`unlock`, `offer`, `sections`, `summary`, `judge`).                                                                               |
| `state`, `logic`, `heading`                        | JSON Schema state tree (`initial`, `x-*`), pure sandbox `normalize` / `derive` / `act`, and optional turn heading path.                                                                                       |
| `storybook`, `passages`, `over`, `pipeline`        | Knot graph (`diverts`), post-`record` transitions (`boundary: chapter \| reset`, `end: true`), rule termination, and boolean stage switches.                                                                  |
| `theaters`, `catalogs`, `media`, `views`           | Side outputs (`theater` / `composer`), catalogs, media bindings, and sandboxed custom UI (`ViewSpec`).                                                                                                        |
| `guard`, `lexicon`                                 | Post-prose constraint checks and non-dialogue `polish` rules.                                                                                                                                                 |

## 3. What the Harness Guarantees

- **State & rules:** State patches, `x-authority: "logic"`, `logic.normalize` / `logic.act`, and `Cond` evaluation are deterministic on the log tree and survive branching and reruns.
- **Information:** `Cond` gates, `ContextPolicy`, `x-hidden`, and stage visibility decide what enters each stage's prompt on a turn.
- **Prose:** Voice, subtext, and scene tension come from the card's prose and the prose model. Notes and the retired-window chronicle carry story memory, never rule-unlocking authority.

## 4. Working Environments

Match commands to your environment; do not mix CLI and catalog workflows.

### Local files (`tavern` CLI)

- `tavern card init <id>` — create a starter card.
- `tavern card check <file|dir>` — validate schema, paths, lint rules, and per-greeting state.
- `tavern card view <card.yaml> [--greeting 0] [--stage ...] [--state ...]` — inspect assembled prompts.
- `tavern card test <card.yaml> [scenario.yaml]` — run offline zero-token turn and `logic.act` tests.
- `tavern card types <card.yaml> --out tavern.d.ts` / `tavern card view <card.yaml> --views [--json]` — view types, mount conditions, frames, and snapshots.
- `tavern card unroll <file>` — inspect a SillyTavern PNG/JSON card in assembly order.
- `tavern card install <file|dir>` targets the CLI's library; desktop/mobile app users import `.yaml`, `.json`, or `.zip` in the client. Use `--help` for flags.

### Built-in Tavern Author / MCP catalog tools

- `catalog_inspect` — read exact declarations (`Card`, `ViewSpec`, `Storybook`, operations).
- `cards_list`, `cards_read` (returns `revision`), `cards_validate`, `cards_unroll`, `cards_discard`.
- `cards_draft` — stage new cards with `{ card, summary }`, or edit shelf cards with `{ edit: { card, revision, set }, summary }` via JSON Pointer / item `id` (e.g. `/lore/harbour/text`); never full-rewrite an existing shelf card.
- `prompt_preview`, `world_act`, `world_patch`, `world_holds`, `world_story`, and `code_run` (`host.world.*`, `host.prompt.*`).
- Drafts touch the shelf only when the player opens them in the workshop; chat/tool sessions never run browser `views`.

## 5. Verification Boundaries & References

Offline checks cover structure, not live play (matching runtime `views-not-run`, `lookup-not-run`, and `record-not-run`):

| Check                           | Verifies                                                                                                                                                                      | Does NOT verify                       |
| :------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------ |
| `card check` / `cards_validate` | Syntax, schema, cross-references, lint                                                                                                                                        | Live model behavior or pacing         |
| `card view` / `prompt_preview`  | Assembled prompt for state and stage                                                                                                                                          | Whether a live model follows it       |
| `card test` / `world_*`         | State folds, `logic.act`, `Cond`, `storybook`                                                                                                                                 | Live UI reachability or prose quality |
| `card view --views`             | Mount conditions, `frame`, snapshots                                                                                                                                          | Browser DOM, CSS, or JS execution     |
| **Live client play**            | UI reachability (especially `narrate: false` or structured `action`—chat input never becomes an `action`), empty values/arrays, narrow drawers, pagination, light/dark themes | —                                     |

If live client play was not run, state clearly where verification stopped.

### References

- [references/prose-craft.md](references/prose-craft.md) — Literary craft, protecting the premise, voice, and standing directives.
- [references/schema.md](references/schema.md) — Full `Card` schema, visibility, `state` / `logic`, `lore`, `theaters`, `storybook`, `pipeline`, and lint rules.
- [references/views.md](references/views.md) — Sandboxed `views` (`ViewSpec`), surfaces, `window.tavern`, events, and client edge cases.
- [references/workshop-and-testing.md](references/workshop-and-testing.md) — SillyTavern porting (`unroll`), workshop CLI (`compile` / `sort` / `review`), and `scenario.yaml` testing.
