<div align="center">

<br />

<a href="https://tavern.piepia.space">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/client/public/brand/lockup-dark.svg" />
    <img src="packages/client/public/brand/lockup.svg" width="320" alt="Effect Tavern" />
  </picture>
</a>

### Declarative cards. Deterministic worlds.

A modern app and full-stack harness for AI roleplay and interactive fiction.<br />
Code runs the turn and settles state. Models judge, narrate, and extract.

**[Download](https://github.com/piepiaspace/effect-tavern/releases/latest)** &nbsp;·&nbsp; **[Docs](https://tavern.piepia.space)** &nbsp;·&nbsp; **[Core Concepts](https://tavern.piepia.space/start/concepts/)** &nbsp;·&nbsp; [简体中文](README.md) · **English**

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/home-en-dark.webp" />
  <img src=".github/assets/home-en-light.webp" width="900" alt="Effect Tavern home screen" />
</picture>

</div>

---

## Built from scratch

The heart of AI roleplay and interactive fiction is runtime logic. Effect Tavern is built from a clean sheet to return to classical prompt engineering and deterministic worlds: code owns rules, state, and context boundaries, models focus on judgment and fiction, and creative and play decisions stay with people.

Some works need only a character and an opening; others need rigorous state, secrets revealed in layers, or a full set of rules and custom views. Effect Tavern gives both kinds of creation the same clear, uncluttered space.

- **Deterministic worlds, pure prose.** Code owns the turn loop, state settlement, and story gating. Narration stays focused on fiction instead of mixing status bars into prose or relying on regex scripts.
- **Purpose-built Context Engine.** Cards define the world, writing packs shape prose, and personas represent the player inside a strict head-and-tail layout. The recent transcript cuts deterministically on fixed stride marks so prefix caches stay intact; scenes that leave the window are distilled by background `Dream` passes into a chronological `Chronicle` and branch-local notes recalled on demand.
- **Format-and-endpoint-centric provider layer.** Inspired by `ai-sdk`, a unified adapter layer spans `anthropic`, `openai-compatible`, and `gemini` wire formats with a shared Secret Vault, heterogeneous per-stage routing, per-model capability and reasoning overrides, and zone/cadence-aware prefix cache compilation.
- **Dedicated Decision Model.** A second model class beside narration—calling native probability APIs (OpenRouter, System One for Clef and Jev, Gemini and OpenAI Decisions) with zero prose generation—handles structured retrieval, theater gating, semantic polish, and storybook diverts.
- **Lossless branching timelines.** Every turn is an immutable node in a tree. Rewind, reroll, reword, edit, or fork at any point—world state, branch notes, and unlocked lore stay in lockstep on every branch.
- **One runtime everywhere.** Run the desktop or Android app with no terminal, or drive the exact same engine through the CLI, Termux, a headless self-hosted server, or the standalone SDK.

---

## Architecture

Models improvise; the world must not. The architecture follows from that line. Code runs the whole turn, and a model is called in only at set points: it leaves with read-only context and returns a result that code validates.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/architecture-en-dark.webp" />
  <img src=".github/assets/architecture-en-light.webp" width="900" alt="Architecture in cross-section: an unbroken ground line is the code that runs the whole turn; five arches above it, lookup, narrate, polish, record and theater, are where models improvise; the roots below are branches, with one dark path leading to the current node" />
</picture>
</div>

- **Plan first, then ask a model.** Command, storybook knot, and card settings resolve into one `FrozenPlan` that holds for the whole turn. Dice and action results are saved before the first model call, so a failed narration retries in place without a reroll.
- **How a stage runs is separate from what it delivers.** Each stage can run `direct` (one request) or `agent` (a tool loop). Both pass the same validation and return the same kind of result. Reasoning and tool calls stay in the diagnostic trace and never enter the story.
- **Store what happened, derive the rest.** A node records what its turn changed, never a snapshot of the world. State, unlocked lore, notes, and the recent transcript are all computed from the root along the current branch, so switching branches switches the whole world.
- **Memory is not authority.** The original text is kept word for word, notes stay open to revision, and rules live only in `state` and `logic`. A note can remind the narrator who made a promise; it cannot unlock a door.

Read the engineering handbook for the details: [Turn pipeline](docs/handbook/runtime.md) · [Context Engine](docs/handbook/context-engine.md) · [Log tree and storage](docs/handbook/storage.md) · [Models and providers](docs/handbook/models-and-hats.md)

### Powered by Effect

The name is the architecture. Built on **Effect v4**, with **Solid 2.0**, **UI SDK** (`@ui-sdk`), **Bun**, and a thin **MyGo** native host—every stage seam, failure recovery, state transition, and stream lifecycle is backed by types and deterministic boundaries.

---

## Quick start

**1 · Install.** Download the app for macOS, Windows, Linux, or Android from the **[latest release](https://github.com/piepiaspace/effect-tavern/releases/latest)**—or install the `tavern` command:

```sh
# macOS, Linux, Android (Termux)
curl -fsSL https://tavern.piepia.space/install.sh | sh

# Windows (PowerShell)
irm https://tavern.piepia.space/install.ps1 | iex

# Homebrew
brew install piepiaspace/tavern/tavern

# Docker
docker run -d -p 127.0.0.1:7777:7777 -v tavern:/data ghcr.io/piepiaspace/effect-tavern
```

**2 · Start and connect a model.** Open the app—or run `tavern start`—add a provider and key under **Settings → Providers**, then fill your role task models in one step under **Settings → Agents**.

**3 · Add a card and begin.** A new install ships with an empty shelf—**import** a `.yaml`, `.json`, or `.zip` card or subscribe to a card library, create a card directly in **Card workshop** and play, or start a free chat right from the home screen.

Updates, data locations, CLI lifecycle (`tavern status`, `stop`, `update`, `doctor`), and troubleshooting are covered in **[Install & Run](https://tavern.piepia.space/start/)**.

---

## Authoring cards

Cards use an independent declarative YAML or JSON format—readable, diffable, and testable offline without spending tokens (`tavern card init`, `check`, `view`, `test`). If you have existing SillyTavern V2/V3 cards, `tavern card unroll` expands their prose in assembly order so you can remaster them as needed; you can also pair with the bundled **[card-author skill](skills/card-author/SKILL.md)**. See **[Creating Cards](https://tavern.piepia.space/cards/)**.

---

## Use as a library & capabilities

Every turn capability (`polish`, `prompt`, `world`, `context`, `narrate`, `record`) and full branching `story` sessions can be borrowed standalone: in-process or in the browser via [`@effect-tavern/sdk`](packages/sdk/README.md) (Promise or Effect faces, against your own model endpoint or a running `tavern` server), over HTTP (`POST /api/capabilities/*`), or from the CLI (`tavern capability <name>`). See **[SDK](https://tavern.piepia.space/reference/sdk/)** and **[Capabilities](https://tavern.piepia.space/reference/capabilities/)**.

---

## Development

Requires **Bun** `>= 1.5.0` and **Vite+** (`vp`).

```sh
vp install
bun --bun vp run dev    # full-stack dev server (MODEL=fake for zero-token runs)
vp run verify           # lint, typecheck, and full test suite
```

- **[Documentation](https://tavern.piepia.space)** — guides in English and Chinese (with `/llms.txt` and `.md` endpoints)
- **[AGENTS.md](AGENTS.md)** — engineering principles, monorepo layout, and contributor workflow
- **[GLOSSARY.md](GLOSSARY.md)** — canonical domain vocabulary aligned to code

---

## License

Effect Tavern is licensed under **[AGPL-3.0-only](LICENSE)**. The standalone [`@effect-tavern/sdk`](packages/sdk/README.md) package is licensed under **[MPL-2.0](packages/sdk/LICENSE)**.
