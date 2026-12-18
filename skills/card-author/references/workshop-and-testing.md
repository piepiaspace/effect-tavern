# Remastering, Workshop CLI & Scenario Testing

## 1. Porting SillyTavern V2/V3 Cards (`unroll` → `sort`)

`tavern card unroll` is a read-only inspection tool that prints a SillyTavern PNG (`ccv3`/`chara`) or V2/V3 JSON card in ST's assembly order:

```sh
bun run tavern card unroll source-card.png --user 李 > unrolled.md
bun run tavern card unroll source-card.json --json
```

Target mapping (preserve author prose verbatim; strip single-completion scaffolding):

| SillyTavern Construct                                  | Effect Tavern Target                                                                                                                                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description` / `personality`                          | `fiction` fragments (`when`-gated bands for state-dependent posture)                                                                                                                                    |
| `scenario`                                             | Global premise and scene posture in `fiction` or always-on `lore`, according to where each paragraph belongs                                                                                            |
| `mes_example` (`<START>`)                              | Voice-sample fragment in `fiction`                                                                                                                                                                      |
| `first_mes` + `alternate_greetings`                    | `greetings[n].text`, with per-opening state changes in `greetings[n].patches` and `greetings[n].events`                                                                                                 |
| `character_book` `constant`                            | Always-on `fiction`, or `lore` with `activation: "always"` when `unlock`-gated                                                                                                                          |
| `character_book` `selective`                           | `lore` (`layers` for progressive secrets, `sections` for horizontal appendices; explicit title and optional summary; drop regex keys)                                                                   |
| `at_depth`, Author's Note, `post_history_instructions` | Voice/register → standing `lore` entries; prohibitions → `guard`; slop → `lexicon`; state reminders → `fiction` bands                                                                                   |
| Inline `<status>` bars, MVU JSON, regexes              | MVU JSON → `state` schema + `initial` (Zod rules → `x-prompt`, schema bounds, `logic.normalize`); side blocks → `theaters`; UI → `views` ([views.md §10](views.md#10-porting-a-sillytavern-status-bar)) |
| Anti-impersonation / CoT `<thinking>` walls            | Put writing preferences in ordinary standing entries. Hats handle model delivery.                                                                                                                       |
| `{{user}}` / `{{char}}` vs. `{{setvar}}` / `{{roll}}`  | Proper nouns → `names`; state reads → `Cond` paths; state writes → `record` via `x-prompt`, or greeting/passage `patches`; remove roll macros                                                           |

Workflow: `unroll` → build Hat 1 skeleton (`card init` or copy `examples/starter.yaml`) → place verbatim paragraphs manually or via `tavern card sort` → verify with `scripts/verify-card.sh`.

## 2. Workshop CLI (`compile` / `sort` / `review`)

Uses model route `routing.stages.author` (falling back to `routing.default` / `MODEL`). Auto-discovers a local running server, or pass `--server <url>`. Run `--help` on any subcommand for full flags.

- `tavern card compile <card> --select <path> --intent "<text>" -o <out>` — compiles selected mechanics into `state`, `over`, bindings and any requested new prose slots. It does not generate `logic`; new prose slots remain empty for the author to fill. If `<card>.scenario.yaml` sits beside `<card>.yaml` and the mechanics change, runs zero-token scenario regression automatically.
- `tavern card sort <card> <notes.md> -o <out>` — places whole paragraphs verbatim into `fiction`, `greetings`, or `lore` slots.
- `tavern card review <card> --json` — read-only semantic consistency check (`review:consistency` warnings).
- `tavern card install <card>` — validates and installs (blocks on any lint error including `empty-text`).

## 3. Deterministic Zero-Token Testing (`scenario.yaml`)

`bun run tavern card test <card> [scenario.yaml] [--pack <file>]` runs the full `Session` pipeline under `plain` (or the mounted writing pack from `--pack` / `scenario.yaml` `pack:`) with zero LLM calls (omitting `scenario.yaml` runs a 1-turn smoke test).

```yaml
greeting: 0 # 0-based greeting index; omit to start from `state.initial`
# pack: ./noir.pack.json # optional writing pack (relative to scenario file; --pack overrides)
steps:
  - text: 向前走
    # note: 推进剧情
    # invoke: [card:secret, pack:noir/guide]
    # action: { type: travel } # the turn's move through card.logic.act, as a view's tavern.advance({ action }) sends it
    replies:
      # lookup:
      #   - { read: ["pack:noir/guide#rain", "card:secret#note"] }
      narrate:
        - "你走到了门口。"
      record:
        - state: { hp: 2, hut: { door: 开着 } } # the record's partial state draft: merged over the turn's state
          events: [won] # events the record emits
          inner: 他松了口气 # a theater's value, by theater id
    expect:
      state: { hp: 2, hut: { door: 开着 } } # by state path: objects match the keys given, arrays and scalars exactly
      events: [won] # exact ordered match
      lore: ["secret#1", "secret#2"] # exact ordered match of confirmed disclosures
      # delivered: ["pack:noir/guide", "pack:noir/guide#rain"] # exact ordered resource snapshots newly delivered this turn
      # resident: ["pack:noir/guide"] # exact ordered resource snapshots resident across turns (permanent / in-window)
      proseStatus: generated # generated | supplied | omitted | stopped | truncated
      over: false # the story ends here
      theaters: { inner: 他松了口气 } # per listed theater id, matched like state
```

Rules:

- Unknown keys fail strict decoding; every supplied stage queue must be consumed completely without running dry.
- Every step validates the folded state against the schema and asserts that no stage of the turn but a theater failed (`stages.<stage>.status !== "failed"`).
- In `replies.record`, one object answers all `record` calls of the turn: `state`/`events` the state record, each theater id its own call. A draft array replaces the array unless the schema marks it `x-fold: append`. A theater value the theater's schema refuses fails the step, named.
- An `action: { type, payload? }` step is a new turn moved by `card.logic.act` (its `text` the player's line beside it, if any), as a view's `tavern.advance({ action })` sends it: the act runs before the turn's stages, under that turn's seed, and what it tells reaches the narrator. With no `greeting` the first such step opens the empty story, the way a stage shapes a character before the first turn ([examples/stage-caravan.scenario.yaml](../examples/stage-caravan.scenario.yaml)).
- An `act: { type, payload? }` step runs `card.logic.act` in place on the current node, as a view's `tavern.act` does. A step is one or the other, never both. When it writes a field without `"x-authority": "logic"`, the report adds one `note:` line per field (`notes` in `--json`) naming the field and the act; the run still passes. Mark the field if the mechanism alone should write it (record and the player can then no longer write it); leave it unmarked when record or the player are meant to write it too.
- Complete working examples: [examples/status-view.scenario.yaml](../examples/status-view.scenario.yaml) (record replies and theaters), [examples/stage-caravan.scenario.yaml](../examples/stage-caravan.scenario.yaml) (action steps from an empty story).
