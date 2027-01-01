# Porting, Workshop Tools & Offline Scenario Testing

## 1. Porting SillyTavern V2/V3 Cards (`unroll`)

Inspect a SillyTavern PNG (`ccv3` / `chara`) or V2/V3 JSON card in its original assembly order without modifying the source:

```sh
tavern card unroll source-card.png --user Alex > unrolled.md
tavern card unroll source-card.json --json
```

In the built-in workshop chat, when the author attaches a card to a message (a PNG is attached as its embedded JSON), call `attachments_list` to get its hash, `cards_unroll({ hash })` for the block outline, and `cards_unroll({ hash, paths })` to read specific blocks by `sourcePath` (`attachments_read` reads the raw file). `{{user}}` and `{{char}}` remain literal unless `--user` is passed on the CLI.

Preserve author prose verbatim while mapping legacy constructs onto Effect Tavern fields:

| SillyTavern construct                                  | Effect Tavern target                                                                                                                                                 |
| :----------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `description` / `personality`                          | `fiction` fragments (state-dependent posture in `when`-gated bands, each with `condition` and shared `group`)                                                        |
| `scenario`                                             | Setting and premise in `fiction` or standing `lore` (`activation: "always"`)                                                                                         |
| `mes_example` (`<START>`)                              | Voice-sample fragment in `fiction`                                                                                                                                   |
| `first_mes` + `alternate_greetings`                    | `greetings[n].text`, with per-route deltas in `greetings[n].patches` and `greetings[n].events`                                                                       |
| `character_book` `constant`                            | Always-on `fiction`, or `lore` with `activation: "always"` when `unlock`-gated                                                                                       |
| `character_book` `selective`                           | `lore` (`text` or progressive `layers`, `sections` for appendices, explicit `title` and optional `summary` / `judge`; drop regex keys)                               |
| `at_depth`, Author's Note, `post_history_instructions` | Voice/register → standing `lore`; hard constraints → `guard`; recurring clichés → `lexicon`; state posture → `fiction` bands                                         |
| Inline status bars, MVU JSON, regexes                  | Numbers/flags → `state` + `x-prompt` / `logic`; side text & reply chips → `theaters` (`theater` / `composer`); custom visual layout → `views` ([views.md](views.md)) |
| Delivery framing / `<thinking>` wrappers               | Provider `Hat`s own wire framing; keep only concise prose preferences in standing `lore` or a writing pack                                                           |
| `{{user}}` / `{{char}}` vs. `{{setvar}}` / `{{roll}}`  | Proper nouns → `names`; state reads → `Cond` paths; state writes → `record` (`x-prompt`), `logic.act`, or `patches`                                                  |

Start from `tavern card init <id>` (or an empty 5-key shell), place verbatim paragraphs into the target slots manually or with `tavern card sort`, then validate with `tavern card check` and `tavern card view`.

---

## 2. Workshop CLI & Built-In Draft Edits

Workshop CLI commands run through Tavern Author against a local server (auto-discovered, or pass `--server <url>`). Run `<subcommand> --help` for all flags.

- **`tavern card compile <card> --select <path> --intent "<text>" -o <out>`** — both `--select <path>` and `--intent` are required. Compiles the selected mechanics into `state`, `over`, bindings, and empty prose slots (`logic` remains hand-authored). Runs `<card>.scenario.yaml` automatically if present.
- **`tavern card sort <card> <notes.md> -o <out>`** — moves whole paragraphs verbatim in source order into `fiction`, `greetings`, or `lore` without paraphrasing.
- **`tavern card review <card> --json`** — read-only semantic consistency check (`review:consistency` warnings).
- **`tavern card install <card>`** — validates and installs into the CLI's library (blocks on any lint error, including `empty-text`).

### Targeted edits via `cards_draft` (built-in chat / MCP)

When modifying an existing shelf card through the catalog tools:

1. Call `cards_read` to obtain the card's current `revision`.
2. Call `cards_draft` with `{ edit: { card, revision, set }, summary }`, addressing each changed slot by JSON Pointer or list item `id` (for example `/fiction/premise/text`, `/lore/entry-id/condition`, `/state/schema/properties/count/x-prompt`).
3. Leave every untouched slot out of `set` so author prose stays byte-for-byte intact. Every draft must pass full card validation on its own; nothing touches the shelf until the player opens the draft in the workshop.

---

## 3. Offline Zero-Token Testing (`scenario.yaml`)

`tavern card test <card.yaml> [scenario.yaml] [--pack <file>]` runs the turn pipeline offline with zero LLM calls (omitting `scenario.yaml` runs a 1-turn smoke test on cards that have greetings).

```yaml
greeting: 0 # 0-based greeting index; omit to start from empty story (`state.initial`)
steps:
  # Silent off-camera step (`narrate: false` from card or active knot): omit `replies`.
  - action: { type: step }
    expect:
      state: { count: 1 }
      proseStatus: omitted
  # Narrated turn with scripted replies:
  - text: Look around.
    replies:
      narrate:
        - "A brief narrated reply."
      record:
        - state: { count: 2 }
          events: [checked]
          notes: "Short theater output."
    expect:
      state: { count: 2 }
      events: [checked]
      proseStatus: generated
      over: false
      theaters: { notes: "Short theater output." }
```

Scenario rules:

- Strict schema decoding rejects unknown keys; every supplied `replies.<phase>` queue (`lookup`, `narrate`, `record`, etc.) must be consumed to empty on that step.
- Each step validates folded state against `state.schema` and asserts every non-theater stage succeeded (`status !== "failed"`).
- One `replies.record` object answers all `record`-phase calls of that turn (`state` / `events` for state record, plus each active theater ID). Array drafts replace the target array unless marked `x-fold: "append"`.
- `expect.state` matches listed object keys and exact values for arrays and scalars; `expect.events`, `expect.lore`, `expect.delivered`, and `expect.resident` match exact ordered arrays.
- `action: { type, payload? }` commits a new turn node via `card.logic.act` before pure `when` diverts and plan freeze (matching `tavern.advance({ action })`). Without `greeting`, the first `action` step opens the empty story.
- `act: { type, payload? }` runs `card.logic.act` in place on the current head node (matching `tavern.act`); a step may declare `act` or `action`, never both.
