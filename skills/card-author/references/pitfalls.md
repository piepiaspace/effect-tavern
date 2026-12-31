# Card Design Invariants & Reference Cards

## 1. State, Record & Band Invariants

1. **Model observable, durable scene facts rather than relationship scorecards.** Store concrete facts that constrain future scenes (a returned spare key, tide height on the pier steps, an injury, a promised meeting) instead of abstract `affection: 0..100` meters, leaving emotional gradation to prose. When a staged numeric meter genuinely fits the work, cut meaningful `x-bands` thresholds and keep its rubric tied to visible behavior.
2. **Name observable deeds in `x-prompt`, including the unchanged baseline.** In restrained prose, unspoken feelings stay implicit. Anchor every delta to concrete scene action (`accepts the token`, `presses for details`, `changes the subject`) and state when the value stays unchanged on quiet turns.
3. **Keep `fiction` bands descriptive of current posture, leaving room for player agency.** A band that orders a character to reject every approach traps the state in place; describe present tension and posture so player action can still shift the scene.
4. **Cover the pending state on latching boolean switches.** When a boolean's `x-prompt` shares a threshold with a `lore` `offer`, `record` runs on the turn the topic first surfaces—before the player answers. Specify that an unanswered prompt leaves the switch unchanged (`告白尚无明确回应时保持原值`), and inspect the prompt via `bun run tavern card view <card> --stage record --state <path>=<threshold>`.
5. **Enforce inviolable rules in code (`x-authority: logic` and `logic.normalize`).** Schema bounds clamp scalars; `x-authority: logic` reserves mechanism-owned fields to `logic.act` and `logic.normalize`; `logic.normalize` enforces conserved sums and monotonic clocks on every write.
6. **Pair every gate with its `condition`.** A gated entry without one shows in the workshop only as wired, so the author cannot tell when it plays. When a threshold or band moves, reread the sentence beside it.

## 2. Openings, `persona` Isolation & Lookup Directory

1. **Set `state.initial` to the shared baseline across greetings; express per-opening deltas in `greetings[n].patches` and `events`.** Confirm per-greeting state, active bands, and turn-1 windows in `tavern card check` output.
2. **Check what survives a persona change.** Keep shared world facts in fixed head `lore` (`activation: always`) so `lookup`, `narrate`, `record`, `theater` and `guard` can read them. Put portraits, voice samples and state-dependent scene details in `fiction`, and opening actions in `greetings`. For example, a traveler missing the ferry belongs in the opening. Their replaceable identity belongs in `persona`. Omit it for open RP, since even a text-only persona displaces the player’s default name.
3. **Title every `lore` entry and `#section` explicitly.** Add an entry `summary` whenever `lookup` needs directory guidance beyond the title.

## 3. Live-Verified Reference Cards

Inspect these cards in progressive order for Idiomatic YAML patterns:

- **`skills/card-author/examples/starter.yaml`** — Minimal pure character card (zero `state`, zero `views`; character portrait, voice examples, standing setting premise, and opening).
- **`skills/card-author/examples/interlude.yaml`** — Off-camera world progression (zero `views`; `x-authority: logic` tide vs `x-hidden: true` prose switch, silent `narrate: false` turns, selective `logic.act` `narrative` → `<world_interlude>`, two-phase plan freeze on a `storybook` `when` divert).
- **`skills/card-author/examples/inline-strip.yaml`** — `x-bands` + `meta.*`, `logic.derive`, `surface: composer` options theater, and a theme-following `inline` status strip (`residency: latest`).
- **`skills/card-author/examples/status-view.yaml`** — `side` `dock` consuming `options` with tabs and `tavern.fill`, paired with a per-turn `inline` radio view (`residency: turn`) using a fixed palette.
- **`skills/card-author/examples/stream-letters.yaml`** — `stream` view owning the reading flow (`history:delta`, `draft` at target floor, `earlier`, `heading` postmark, `mountOnEmpty` cover).
- **`skills/card-author/examples/stage-caravan.yaml`** — `stage` view (`chrome: minimal`, `mountOnEmpty: true`, `greetings: []`), full `x-authority: logic` state driven by seeded `logic.act` and `previewAct`, `pipeline.record: false`, two-condition `over`.
- **`packages/runtime/test/cards/banxing.yaml`** — Pure 1-on-1 chat remastered from V3 (`fiction` voice samples, zero `state`, zero `lore`).
- **`packages/runtime/test/cards/ri.yaml`** — Multi-stage relationship card (`x-bands` + `meta.*`, `side` dock with `<details>` folds, `x-hidden` route switches, 3 greetings, latching switch, expression catalogs).
- **`packages/runtime/test/cards/wuxia.yaml`** — Adventure & memory (`x-prompt` combat and `bond` events, 3-layer `lore`, nested `scene` object, `x-fold: append` roster, `over`, `guard`).
- **`packages/runtime/test/cards/yandao.yaml`** — Novel / ensemble card (standing perspective entry, greeting `patches` + `events` opening a turn-1 lore window, append chronicle).
- **`samples/ferry/ferry.yaml`** — Bundled media directory card (state-gated portraits, after-paragraph illustrations, audio track theater, `inline` signboard with `tavern.media` + lightbox).
- **`samples/life-of-pi/life-of-pi.yaml`** — Multi-day time loop (`passages` with `boundary: reset` and `end: true`, append-only day log counted by `logic.derive`, `logic.normalize` clock lock).
