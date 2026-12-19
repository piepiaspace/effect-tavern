# Card Design Invariants & Reference Cards

## 1. Record & Band Invariants

1. **Name observable deeds in an `x-prompt`, not internal psychology.** In restrained prose, unspoken feelings remain implicit and `record` leaves the value as it was. Phrase each step around concrete scene behavior (`accepts the token`, `presses for details`, `changes the subject`) with the change it makes.
2. **Keep `fiction` bands descriptive of current posture, not prescriptive of outcomes.** If a low-affinity band instructs the character to deflect every approach, `narrate` obeys and the field cannot advance. Describe present tension and leave room for player action.
3. **Cover the in-flight case on latching switches.** When a boolean's `x-prompt` matches a `lore` `offer` threshold, `record` judges it on the turn the topic is raised—before the player replies. Say what holds while the answer is pending (`告白尚无明确回应时不变`) so `record` does not latch early. Verify with `bun run tavern card view <card> --stage record --state <path>=<threshold>`.
4. **Settle observable outcomes, and lock what must hold in code.** An `x-prompt` asks what happened in the prose and includes the unchanged case for quiet turns. Bounds live in the schema; a rule the model must never break (a clock that always moves, a field only a passage writes, a conserved sum) lives in `logic.normalize`.

## 2. Openings, `persona` Isolation & Hooks

1. **Set `state.initial` to the lowest baseline shared across greetings; put route-specific deltas in `greetings[n].patches`** (a different place, time or relationship). Verify per-greeting state, active bands, and turn-1 windows in `card check` output.
2. **Write character and setting prose in `fiction`.** Use `persona` for the player identity and always-active head entries for shared writing direction.
3. **Write the lookup directory explicitly.** Give each entry a title and an optional summary, and title each section a reader can request.

## 3. Live-Verified Reference Cards

Inspect these cards for concrete YAML idioms:

- **`skills/card-author/examples/starter.yaml`** — Minimal neutral template (`x-bands`/`meta`, `logic.derive`, a composer theater, an inline view with a declared `frame`).
- **`skills/card-author/examples/status-view.yaml`** — Full `ViewSpec` showcase (a side dock with tabs and `tavern.fill`, a per-turn inline view with a fixed look, `derived`). **`samples/ferry/`** — bundled catalogs with real files: portraits, illustrations, gallery, `tavern.media` + lightbox and a bundled score in an inline view.
- **`skills/card-author/examples/stream-letters.yaml`** — A `stream` view as the whole reading flow (letters, the draft at its floor, `history` kept by deltas, `earlier`), `heading` from state as each letter's postmark, a consumed theater drawn under each turn, an opening of its own on the empty story.
- **`skills/card-author/examples/stage-caravan.yaml`** — No greetings, every field `x-authority: logic` and `pipeline.record: false`: `logic.act` with seeded dice is the whole mechanism, its `narrative` the facts each narrated turn is written from; a `chrome: minimal` stage that mounts on the empty story (`mountOnEmpty: true`) and shapes the character there with `previewAct`; `over` on two conditions.
- **`packages/runtime/test/cards/banxing.yaml`** — Pure chat (no state, no lore, `fiction` voice samples).
- **`packages/runtime/test/cards/ri.yaml`** — Multi-stage affection (`x-bands` + `meta.*`, a side-dock view with `<details>` folds, `x-hidden` route switches, 3 greetings, a latching confession, expression/portrait catalogs).
- **`packages/runtime/test/cards/wuxia.yaml`** — Small RPG + memory (`x-prompt`-judged combat and `bond` with events, 3-layer `lore`, a nested scene object and an `x-fold: append` roster, `over`, `guard`).
- **`packages/runtime/test/cards/yandao.yaml`** — `author mode` (`hasPlayerCharacter: false`, a standing perspective entry, a greeting whose patches and event open a window, an append chronicle).
- **`samples/ferry/ferry.yaml`** — Media sample (state-driven portraits, illustration and track theaters, nested-state catalog gating).
- **`samples/life-of-pi/life-of-pi.yaml`** — Multi-day time loop (`passages` with `boundary` and `end`, append-only day log counted by `logic.derive`, `logic.normalize` locking the clock, cooldown band).
