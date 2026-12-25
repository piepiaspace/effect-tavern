# Remastering, Workshop CLI & Scenario Testing

## 1. Porting SillyTavern V2/V3 Cards (`unroll` → `sort`)

`tavern card unroll` inspects a SillyTavern PNG (`ccv3`/`chara`) or V2/V3 JSON card in ST's assembly order without mutating anything:

```sh
bun run tavern card unroll source-card.png --user 李 > unrolled.md
bun run tavern card unroll source-card.json --json
```

In the app the author attaches the card to a line (a PNG goes as the JSON inside it). `attachments.list` gives its hash; `cards.unroll({ hash })` answers an outline of the same blocks, and `cards.unroll({ hash, paths })` the ones you name by `sourcePath`, with their text. `attachments.read` gives the file itself. `{{user}}` and `{{char}}` stay as written, as they do in the CLI without `--user`.

Map constructs cleanly while preserving author prose verbatim and stripping single-completion scaffolding:

| SillyTavern Construct                                  | Effect Tavern Target                                                                                                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description` / `personality`                          | `fiction` fragments (`when`-gated bands for state-dependent posture, each with its `condition` and a shared `group`)                                        |
| `scenario`                                             | Premise and scene posture in `fiction` or always-on `lore`                                                                                                  |
| `mes_example` (`<START>`)                              | Voice-sample fragment in `fiction`                                                                                                                          |
| `first_mes` + `alternate_greetings`                    | `greetings[n].text`, with route deltas in `greetings[n].patches` and `greetings[n].events`                                                                  |
| `character_book` `constant`                            | Always-on `fiction`, or `lore` with `activation: "always"` when `unlock`-gated                                                                              |
| `character_book` `selective`                           | `lore` (`layers` for progressive secrets, `sections` for horizontal appendices; explicit `title` and optional `summary`; drop regex keys)                   |
| `at_depth`, Author's Note, `post_history_instructions` | Voice/register → standing `lore` entries; hard story constraints → `guard`; recurring clichés → `lexicon`; state posture → `fiction` bands                  |
| Inline `<status>` bars, MVU JSON, regexes              | MVU JSON → `state` + `x-prompt` / `logic`; side blocks → `theaters`; custom chrome → `views` ([views.md §10](views.md#10-porting-a-sillytavern-status-bar)) |
| Anti-impersonation / CoT `<thinking>` walls            | Concise standing preferences in `lore` / writing pack; provider `Hat`s own delivery framing                                                                 |
| `{{user}}` / `{{char}}` vs. `{{setvar}}` / `{{roll}}`  | Proper nouns → `names`; state reads → `Cond` paths; state writes → `record` (`x-prompt`), `logic.act`, or greeting/passage `patches`                        |

Workflow: `unroll` → pick skeleton (`card init`, `examples/starter.yaml` for character-only cards, or `examples/inline-strip.yaml` when state + inline HUD are needed) → place verbatim paragraphs manually or via `tavern card sort` → verify with `scripts/verify-card.sh`.

## 2. Workshop CLI (`compile` / `sort` / `review`)

Workshop commands route through `routing.stages.author` (falling back to `routing.default` / `MODEL`) against an auto-discovered local server or `--server <url>`. Check `<subcommand> --help` for flags.

- `tavern card compile <card> --select <path> --intent "<text>" -o <out>` — compiles selected mechanics into `state`, `over`, bindings, and empty prose slots (`logic` stays hand-authored). Runs `<card>.scenario.yaml` regression automatically when mechanics change.
- `tavern card sort <card> <notes.md> -o <out>` — moves whole paragraphs verbatim into `fiction`, `greetings`, or `lore` slots.
- `tavern card review <card> --json` — read-only semantic consistency check (`review:consistency` warnings).
- `tavern card install <card>` — validates and installs (blocks on any lint error, including `empty-text`).

## 3. Deterministic Zero-Token Testing (`scenario.yaml`)

`bun run tavern card test <card> [scenario.yaml] [--pack <file>]` runs the full `Session` pipeline offline with zero LLM calls (omitting `scenario.yaml` runs a 1-turn smoke test on cards with greetings).

```yaml
greeting: 0 # 0-based greeting index; omit to start from empty story (`state.initial`)
# pack: ./noir.pack.json # optional writing pack (relative to scenario file; --pack overrides)
steps:
  # Silent off-camera step (`narrate: false` / `record: false` from card or active storybook knot): omit `replies`.
  - action: { type: wait }
    expect:
      state: { tide: 1 }
      proseStatus: omitted # generated | supplied | omitted | stopped | truncated
  # Narrated turn (with optional `action`, `text`, `note`, `invoke`):
  - text: 向前走
    # note: 推进剧情
    # invoke: [card:secret, pack:noir/guide]
    # action: { type: travel } # new turn moved by card.logic.act (like tavern.advance({ action }))
    replies:
      # lookup:
      #   - { read: ["pack:noir/guide#rain", "card:secret#note"] }
      narrate:
        - "你走到了门口。"
      record:
        - state: { hp: 2, hut: { door: 开着 } } # partial record draft merged over turn state
          events: [won]
          inner: 他松了口气 # theater output keyed by theater id
    expect:
      state: { hp: 2, hut: { door: 开着 } } # objects match listed keys; arrays and scalars match exactly
      events: [won] # exact ordered match
      lore: ["secret#1", "secret#2"] # exact ordered match of confirmed disclosures
      # delivered: ["pack:noir/guide", "pack:noir/guide#rain"]
      # resident: ["pack:noir/guide"]
      proseStatus: generated
      over: false
      theaters: { inner: 他松了口气 }
```

Rules:

- Strict schema decoding rejects unknown keys; every supplied `replies.<phase>` queue must be consumed to empty on that step.
- Each step validates folded state against `state.schema` and asserts that every non-theater stage succeeded (`status !== "failed"`).
- One `replies.record` object answers all `record`-phase calls of that turn (`state`/`events` for state record, plus each active theater ID). Draft arrays replace the target array unless marked `x-fold: append`.
- `action: { type, payload? }` commits a new turn node moved by `card.logic.act` before pure `when` diverts and plan freeze (matching `tavern.advance({ action })`). Without `greeting`, the first `action` step opens the empty story.
- `act: { type, payload? }` runs `card.logic.act` in place on the current head node (matching `tavern.act`); a step declares `act` or `action`, never both. When an `act` step mutates a field lacking `"x-authority": "logic"`, the runner emits an informational `note:` naming the field so you can mark it if mechanism-only ownership is intended.
- Working exemplars: [examples/interlude.scenario.yaml](../examples/interlude.scenario.yaml) (silent `proseStatus: omitted` steps + pure `when` divert into narration), [examples/status-view.scenario.yaml](../examples/status-view.scenario.yaml) (record drafts + theaters), [examples/stage-caravan.scenario.yaml](../examples/stage-caravan.scenario.yaml) (`action` steps from an empty story).
