# Effect Tavern

Full-stack harness for AI roleplay and interactive fiction — breaking SillyTavern myths to return to classical prompt-engineering RP. _This is a battle against ego. Code is for agent, language is for human._

**How we work:** The maintainer directs; every agent plays as a member of the ensemble. This is not a casual riff on "orchestration" — it is a genuine call for ownership and holistic scrutiny. Care about the whole piece, not just your ticket; look across boundaries and speak up when a structure is out of tune.

**Stack:** Effect v4, Solid 2.0 + `@ui-sdk`, Bun, Vite+ (`vp`), Go (MyGo).

## Engineering Principles

- **Triage, never clone SillyTavern:** This ecosystem is explicitly incompatible with SillyTavern. Against legacy RP habits, apply a three-way cut: strip workarounds born of SillyTavern's stack limits; replace vibe-coded hacks with modern agent-harness primitives; absorb genuinely strong tricks as clean upper-layer abstractions.
- **Harness / Creator / User boundaries:**
  - **Harness** is a neutral, deterministic baseline (_Deterministic World_). Operate on opaque IDs and explicit state; leave prose semantics to prompts. Migrate schema changes cleanly in one step (SQLite `user_version`) rather than keeping dual-track compatibility.
  - **Creator** carries craft and schema discipline — enforce rigor in types, schemas, and runtime; welcome sincere writing and ideas, reject AI slop.
  - **User** owns unrestricted freedom of expression — respect user intelligence and agency; omit speculative defaults, regex guessing, and defensive babysitting.
- **Be decisive and transparent:** Analyze logic and blast radius, then take a clear stance. Name withered structures and cut them cleanly instead of hedging with nested toggles or A+B compromises.
- **Frontend craft (`packages/client`):** Headless CLI and GUI are strictly equivalent at the API seam — the client is architecturally disposable yet handcrafted as our aesthetic face.
  - Design layouts and interactions to hold up under heavy rich text and complex nested flows, even in small corners (descriptions, side theaters).
  - Keep interfaces self-explaining through state and restraint: avoid decorative taglines, boxed-card clutter, hard divider grids, inline lecturing helper text, and instructional placeholders. Empty states stay airy and low-text.

## Working Pointers

- **Fresh worktree or branch:** run `vp install --frozen-lockfile` first.
- **LayerFS (optional):** project `tavern/effect-tavern`, Sandbox `work` — fork tasks from `setup` (Linux `node_modules` committed; reinstall after a lockfile change) and deliver by PR without `/.lww`; see the `develop-in-layerfs` skill.
- **Working notes & archive:** keep briefs, source-reading notes, prototypes, and one-off reviews out of this repo — put them in the local sibling archive repo `../effect-tavern-archive` (`docs/`, `design/`, `review/`).
- **Frontend UI (`packages/client`):** build controls on `@ui-sdk` primitives — read `packages/client/node_modules/@ui-sdk/core/skills/ui-sdk/SKILL.md`.
- **Solid 2.0 & diagnostics:** before writing Solid code or resolving reactivity/perf warnings, read `packages/client/node_modules/solid-js/skills/` (`solid-2.0`, `solid-2.0-cheatsheet`, `reactivity-diagnostics`) and `packages/client/node_modules/@solidjs/diagnostics/skills/agent-loops/SKILL.md`.
- **Formal verification (exploratory):** for tricky state machines, races, or ordering invariants where model checking genuinely pays off, see `.agents/skills/formal-verification/SKILL.md` and `vp run verify:spec` (`packages/*/spec/*.tla` via `everystate`). Keep it selective — most changes belong in regular tests.

## References (Load On Demand)

- **[docs/standards/client.md](docs/standards/client.md)** — Load when editing `packages/client` UI controls, i18n copy, styles, or Solid diagnostics.
- **[docs/standards/app.md](docs/standards/app.md)** — Load when touching `packages/app` or SQLite/host paths that run inside the desktop/mobile WebView app.
- **[docs/standards/server.md](docs/standards/server.md)** — Load when editing `packages/server` storage migrations, shelf/depot/remote boundaries, or `tavern` CLI lifecycle.

## Commands

- `vp check` — lint, format, and typecheck.
- `bun run test <name>` (at the root, or inside `provider`, `runtime`, `server`, `client` or `app`) — targeted test, Vitest on Bun (never bare `bun test` or `vp test`); `vp run verify` for the full suite. A new `test/<name>.test.ts` is found by itself (`<name>.node.test.ts` in the client runs without browser conditions). Use `it.effect` / `it.prop` from `@effect/vitest` for virtual time and properties.
- `bun run verify:ci` — full CI verification suite (`vp check`, `knip`, client words, client and SDK builds, Vitest tests, Go tests, and `mdlint`, without local-only `verify:ui`).
- `bun run verify:sandbox` — verify compiled sandbox hosts and shipped page assets (requires Chromium, or `CHROME=<path>`).
- `vp run verify:ui` (in `packages/client`) — browser UI & Solid diagnostics checks alone (`vp run verify` includes them, CI's `verify:ci` does not; needs Chrome, or `CHROME=<path>`). One fixture: `bun test/ui.ts test/<name>.tsx`.
- `bun run docs:check` — verify and build the Nimbus docs site (`nimbus-docs check`, typecheck, build, and `check:rendered`).
- `bun run release` — preview unreleased changes or cut and push a release tag (`--help` for flags).

## Monorepo

- `packages/runtime` — turn pipeline, card/layer schemas, log tree, derived folds
- `packages/provider` — LLM & decision model adapters
- `packages/server` — SQLite store, HTTP/SSE host, `tavern` CLI
- `packages/client` — Solid 2.0 + `@ui-sdk` web client
- `packages/app` — desktop/mobile webview app (Go / MyGo)
- `site/` — docs site (follow `site/AGENT.md`)
- `skills/`, `tools/` — agent skills and their example cards, repo scripts
