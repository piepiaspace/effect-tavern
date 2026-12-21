---
title: Format-first providers, routing and hats
description: Orthogonal decoupling of Provider, WireFormat, model capabilities and Hats; thin AI SDK orchestration, prefix caching, DecisionModel and Polish.
---

## Architectural thesis: format-first thin orchestration over the AI SDK

Vendor-centric SDK wrappers conflate four independent concerns: **who owns credentials and billing** (`Provider`), **which wire protocol an endpoint speaks** (`Format`), **which protocol primitives a model supports** (`Capabilities`), and **how a prose model is primed into continuation** (`Hat`). That coupling breaks immediately on multi-protocol relays, self-hosted gateways, and mixed-model casts.

Aligned with Cherry Studio's format-first model architecture, Effect Tavern separates all four axes and uses Vercel AI SDK drivers (`@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai-compatible`) strictly as low-level wire serializers and stream parsers. The harness owns every domain-critical decision:

- **Deterministic connection resolution:** `Provider` groups credentials, headers, proxy policy, `endpoints[format]`, and `models[]`. Effective wire dialect is `model.format ?? provider.defaultFormat`, resolved directly against `provider.endpoints[format]`. A missing endpoint fails immediately with `provider-no-endpoint`—never falling back across wire dialects.
- **Explicit preflight over silent degradation:** `checkProtocolCompatibility` rejects impossible wire combinations and knobs an upstream adapter would silently drop (such as Anthropic `temperature` alongside active thinking) before any packet leaves.
- **Harness-owned tool loops and stream teardown:** `runToolLoop` disables implicit SDK retries so every attempt is accounted for in `ToolLoopBudget` and `Call.trace`. Aborting a stream always calls `ac.abort()` followed by stream `drain`—never a bare loop `break` that leaks sockets or triggers half-streamed tool side effects.

## Wire formats and capability matrix

Per-model capability overrides take precedence over format defaults. Never infer capabilities from model display names or provider branding.

| `Format`            | `tools` | `prefill` | `structured` | `reasoningBack` | Wire role & replay invariants                                                                                                                                                          |
| ------------------- | ------- | --------- | ------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai-compatible` | `true`  | `true`    | `"schema"`   | `true`          | Preserves interleaved `system` roles and assistant prefill where the endpoint honors them.                                                                                             |
| `anthropic`         | `true`  | `false`   | `"schema"`   | `false`         | Drops unsigned prior reasoning and messages emptied by that filter; rewrites `system` messages appearing after `assistant`/tool results (or without a leading system block) to `user`. |
| `gemini`            | `true`  | `false`   | `"schema"`   | `true`          | Hoists the initial `system` block and rewrites all subsequent `system` messages to `user`.                                                                                             |

- `tools`: Enables native tool calling (required for all `agent` stage runs, `Hat` tool handshakes, and `deliver: "tool"`).
- `structured`: Selects structured extraction transport for `direct` data stages—native JSON Schema (`"schema"`), forced single-tool schema (`"tool"`), or JSON mode with prompt-injected schema (`"json"`).
- `prefill`: Permits ending `direct` text requests in an `assistant` message (`narrate.tail`) and enables single-pass continuation when `direct` text narration hits `finishReason: "length"`.

## Stage routing vs execution mode

`Routing` binds stage model connections independently of `PipelinePolicy` (`direct` vs `agent` in `handbook/runtime`). `routing.stages[phase]` overrides `routing.default`:

- Named phases: `narrate`, `lookup`, `polish`, `record`.
- Shared phases: `theater` routes through `record`; background `dream` and motif extraction route through `direct`.
- Connections resolve live per request, whereas `FrozenPlan` locks execution modes (`off | direct | agent`) on the turn node.

## `Hat`: continuation protocol shell (`Direct` mode only)

Legacy tavern "jailbreak presets" tangled wire handshakes, style directives, and worldbuilding into one opaque blob. Effect Tavern isolates wire continuation priming into `Hat`—a player-owned protocol shell bound on `Routing.hat` (overridable per phase via `Routing.stageHats[phase]`, or `null` for bare).

- **`Hat ⊥ Agent`:** `Hat` applies exclusively to `direct` execution (`narrate`, plus `review.head` on `polish` and `record`/`theater`; `lookup` and `direct` always run bare). `agent` mode strips `Hat` unconditionally, eliminating `Hat × ToolLoop` protocol collisions by construction and using native `deliver({ text })` or `commit` instead.
- **Five insertion slots:**
  - `narrate.lead` — Very beginning of the request, before harness framing.
  - `narrate.head` — After `<standing_context>` and card `fiction`, immediately before the head cache breakpoint and `transcript`.
  - `narrate.turn` — Immediately before the current turn's player input.
  - `narrate.tail` — Final entries of the request after `<writing_tail>` (an `assistant` message here forms a prefill).
  - `review.head` — After `<standing_context>` on `direct` `polish`, `record`, and `theater`.
    Each slot entry is either a role message (`system | user | assistant`, optional `reasoning`) or a synthetic `tool` handshake (`toolName`, `toolInput`, result `text`, optional `reasoning`) emitted as paired `tool-call` + `tool-result` parts.
- **Tool delivery and `wrap: true` (`normalizeHatDelivery`):**
  - `deliver: "text"` (default) streams assistant content directly.
  - `deliver: "tool"` instructs `direct` narration to return prose inside a single tool call (`narrative({ text })` by default; customizable via `hat.tool.{ name, description, param }`, identifier `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`, `toolChoice: "auto" | "force"`), decoded live through `narrativeDecoder()`.
  - `wrap: true` (valid only under `deliver: "tool"`) keeps only `narrate.lead` and `narrate.tail` in `messages[]` (appending a closing `user` message if neither contains one) and serializes all remaining narration messages as `<message role="…">` blocks (excluding reasoning) into the delivery tool's `description` at `{{context}}` (or appended at the end). Because tool definitions sit ahead of `messages[]` in provider KV order and mutate every turn under `wrap`, **`wrap: true` disables prefix cache breakpoints**.

## KV prefix caching tiers (`cache.ts`)

Prompt zones place static material (`<standing_context>`, `fiction`, `narrate.head`) in the head, stride-aligned history in the middle, and turn-volatile material (recalled lore, `<turn_state>`, player `note`, motifs) in the tail—marking breakpoints at the end of the head and the last prior history turn:

- `oneshot`: Requests zero cache writes (single-shot previews and isolated experiments).
- `burst`: Short-lived prefix reuse across rapid multi-step `runToolLoop` iterations.
- `session`: Long-lived writer-paced prefix reuse across consecutive story turns (translated to Anthropic TTL breakpoints or Gemini cache controls where supported).

## `DecisionModel` and branch backoff

Binary and multi-question semantic gates (`lookup` fast pass, `theater.judge`, `storybook` `cue` diverts, `polish` echo/guard prechecks) use `DecisionModel`:

- `native` runs a single-pass token-probability driver (Google, OpenAI, or TypeSafe); `llm` routes semantic questions to an explicit `(provider, model)` pair (native-only prechecks skip `llm`).
- **Branch cooldown (`backoff:blocked`):** On native full-text probes, a refusal halts remaining full-text probes for that turn. Two consecutive blocked marks on the same `(branch, connection)` trigger a 5-turn cooldown stored in session state; a passing probe or connection change resets the streak. Explicit capability calls bypass ancestor cooldowns.
- **Safe degradation:** An unsettled `lookup` decision pass hands off cleanly to the stage `lookup` model; `theater.judge` skips zero products without an affirmative skip verdict; `cue` diverts hold the current knot without an affirmative match while pure `when` diverts always advance.

## `Pack` and `Polish` engine

A story mounts at most one `Layer` (`pack`) contributing standing/on-demand `entries`, `theaters`, `lexicon`, `names`, input `snippets`, and `format` keys. Pack `lexicon` entries override card entries sharing the exact trimmed regex `pattern`; distinct patterns compose.

`polish` runs only on drafts of at least `200` characters (and never on player-authored prose):

1. Deterministic pre-scan checks enabled `lexicon` regex patterns (outside dialogue) and occurrence `max` caps.
2. Cross-turn `echo` scan runs when ≥ 3 non-empty prose scenes exist among the last 5 turns, excluding whitelisted names and phrases, paired with `DecisionModel` paragraph verification and card `guard` checks.
3. Adjacent hits merge into sentence groups. When zero targets are flagged, `polish` makes **zero rewrite calls** (`callsMade: 0`, `changed: false`). When targets exist, `direct` rewrites only flagged spans (or `agent` inspects via `polish_scan` / `lore_read` / `history_recent` and `commit`s keyed replacements), preserving original output in `Turn.rawProse`.
