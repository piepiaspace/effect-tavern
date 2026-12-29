---
title: Format-first providers, roles and hats
description: Decoupled Provider, WireFormat, model capabilities and Hats; thin AI SDK orchestration, prefix caching, DecisionModel and Polish.
---

## Format-first thin orchestration

A relay key, a wire dialect, a model's capability flags, and a continuation shell solve four separate problems. Bundling them into vendor presets forces false assumptions onto relays and local endpoints.

Following Cherry Studio's format-first model layout, Effect Tavern keeps all four axes independent and uses Vercel AI SDK drivers (`@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai-compatible`) solely to serialize requests and parse streams. The harness owns the rest transparently:

- **Connection resolution:** `Provider` holds credentials, headers, proxy settings, `endpoints[format]`, and `models[]`. The effective format is `model.format ?? provider.defaultFormat`, looked up in `provider.endpoints[format]`. A missing address fails with `provider-no-endpoint` rather than guessing another protocol.
- **Honest preflight:** `checkProtocolCompatibility` refuses incompatible wire combinations and settings an adapter would silently drop (such as Anthropic `temperature` during active thinking) before sending.
- **Explicit loops and stream drain:** `runToolLoop` disables hidden SDK retries so every attempt counts toward `ToolLoopBudget` and `Call.trace`. Stopping a stream always calls `ac.abort()` and drains the reader—never a bare `break`.

## Wire formats and capability defaults

Model-level capability overrides take precedence over format defaults. Never guess capabilities from a model's display name or vendor brand.

| `Format`            | `tools` | `prefill` | `structured` | `reasoningBack` | Role normalization                                                                                                                            |
| ------------------- | ------- | --------- | ------------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai-compatible` | `true`  | `true`    | `"schema"`   | `true`          | Keeps interleaved `system` messages and assistant prefill when supported by the endpoint.                                                     |
| `anthropic`         | `true`  | `false`   | `"schema"`   | `false`         | Drops unsigned prior reasoning (and messages emptied by it); keeps the leading `system` block and rewrites later `system` messages to `user`. |
| `gemini`            | `true`  | `false`   | `"schema"`   | `true`          | Keeps the leading `system` block and rewrites later `system` messages to `user`.                                                              |

- `tools`: Native tool calling (required for `agent` stages, `Hat` tool handshakes, and `deliver: "tool"`).
- `structured`: Transport for `direct` structured outputs—native JSON Schema (`"schema"`), forced tool (`"tool"`), or JSON object mode with prompt schema (`"json"`).
- `reasoningBack`: Sends a model its own past reasoning. A story gives each model only what that model wrote, and gives none to an `anthropic` endpoint: a story's past is written again each turn, so a signed thinking block would no longer match. What stays behind is listed as `cross_model_reasoning`. A turn that does not record its writer sends its text alone.
- `prefill`: Allows `direct` text requests to end in an `assistant` message (`narrate.tail`) and permits the continuation passes the role declares (Narrator: one) when `direct` text narration stops on `finishReason: "length"`, each going on from the end of the hat's own prefill if it has one.

## Agent roles and model inheritance

Set the model for a role in Settings → Agent or use `tavern agent list`, `tavern agent show builtin:author` and `tavern agent set <id> '<delta-json>'`. Set replaces the complete override, so `{}` clears all of it, the model included. Preserve unrelated fields and pass the revision from show with `--rev` when editing an earlier read.

- Narrator owns prose and polish and supplies the root model.
- Worldkeeper follows Narrator for lookup, record, dream and side products with no explicit `agentRef`.
- Tavern Author follows Narrator for Agent chat, workshop and diagnostics. A conversation can override the model and the transcript window. Playground uses a bare model with its own optional Hat, effort and sampling, and no tools; with no effort of its own it takes the model's, never a role's.
- Sweep follows Worldkeeper for titles and motifs. Motifs wear Worldkeeper's Hat; a title wears none. The dedicated decision service remains independent.
- A role can bind its own model and effort. With no effort set, the model entry's own stands. A new request reads current settings. An existing turn keeps its frozen execution plan, side products with an `agentRef` included (`frozenPlan.products`).

### The work contract

Each work of a role declares what its requests are made of (`agents/definition.ts`), and every entry reads the same declaration: a story's turn, a capability over HTTP or MCP, `tavern capability`, the SDK, `prompt.preview`, the settings view and the offline compilers.

- `prompt.parts` is the order of the request: `literal`, `knowledge`, `additions` (the player's own), `hat` slots, `delivery`, and `input` slots the work's compiler fills. Cache zones follow from where each part lands. A slot the compiler does not know is refused.
- `packs` with `completion.exploration` turn the work into a loop. Without tool calls, a `json` work is answered in one request under the same checks, and a `prose` work is refused. An explicit `execution: "agent"` also opens the packs the player left at their optional default.
- `budget` limits what the work may spend. `activeMs` is the whole time of a single request, from sending to its last word, or the model and tool time of a loop. `outputTokens` is the output limit of every request, and in a loop of their sum too; a work that declares none sends no limit, because a thinking model's reasoning would count against it. `identicalToolSteps` stops a loop that repeats itself. The harness adds no cap to what a role declares, a card's companion included: the player turns its pack off or stops the run.
- A capability grants a kind of material (`lore`, `history`, `notes`, `state`), not single operations. Native probes and `code_run` read the same granted view. Which native tools a stage lists is a choice about its prompt, so a script may offer more ways to read what is already granted.
- `demands.needs` and `model.needs` refuse a model that cannot meet them before anything is sent.
- A card's companion does `product` work alone. It answers its theater's schema, so it completes as `json` and declares none of its own; its `input` slots are `base`, `standing`, `reference`, `scene` and `task` (required), and the one Hat slot it can wear is `review.head`. Its packs are `default` or `optional`; `required` is refused, so the player can always turn one off.
- A companion reads what the turn has made public, whatever its packs name: the lore delivered to the turn or still resident, the notes recalled for it, the turns since the last passage boundary, and the state without `x-hidden` fields or `derived` values. A kind with nothing public has no tool. Called alone (`theater.generate`), it reads the `turns` and `visibleState` it is handed and none of the `notes`, since nothing says which were recalled. Built-in roles read the branch.

## Hat and continuation framing

The player selects a Hat on a role: `hat: "<id>"` in its settings. A role without the key wears none; no model, provider or other role hands it one. Motifs, which the Sweep's schedule runs, wear the Worldkeeper's. A capability called with `?route=<stage>` takes that stage's model alone and keeps the Hat and effort of the role whose work it is. Direct narration supports prefill and tool delivery. Narration with a tool loop keeps only compatible Hat material. Preview applies the same projection as a live request.

- **Five slots:**
  - `narrate.lead` — First in the request, before harness framing.
  - `narrate.head` — After `<standing_context>` and card `fiction`, before the head cache breakpoint and `transcript`.
  - `narrate.turn` — Immediately before this turn's player input.
  - `narrate.tail` — Last in the request, after `<writing_tail>` (an `assistant` entry here creates a prefill).
  - `review.head` — After the harness framing and `<standing_context>` by default, on every stage but `narrate` (`lookup`, `polish`, `record`, `theater`, `dream`, motifs), and after the instruction of a card-authoring call.
    Each entry is a role message (`system | user | assistant`, optional `reasoning`) or a `tool` handshake (`toolName`, `toolInput`, result `text`, optional `reasoning`) sent as paired `tool-call` and `tool-result` parts. `toolName` follows the delivery tool's rule below. An optional `toolCallId` is rewritten to what every format takes, and one used twice in a request keeps only its first use. A hat with handshakes on an `anthropic` connection declares their tools with `tool_choice: none` when the request offers no tool of its own.
- **Tool delivery and `wrap: true` (`normalizeHatDelivery`):**
  - `deliver: "text"` (default) streams assistant text directly.
  - `deliver: "tool"` streams `direct` narration through one tool's `text` argument (`narrative` by default; customizable via `hat.tool.{ name, description, param }` matching `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`, `toolChoice: "auto" | "force"`), decoded live by `narrativeDecoder()`.
  - `wrap: true` (under `deliver: "tool"` only) leaves only `narrate.lead` and `narrate.tail` in `messages[]` (inserting a closing `user` message when neither has one) and packs all other narration messages into the delivery tool's `description` as `<message role="…">` blocks (without reasoning) at `{{context}}` or appended at the end. Because the wrapped tool definition precedes `messages[]` and changes every turn, `wrap: true` omits prefix cache breakpoints.

## Prefix cache tiers (`cache.ts`)

Static framing (`<standing_context>`, `fiction`, `narrate.head`) sits at the head, stride-cut history in the middle, and turn-specific material (recalled lore, `<turn_state>`, player `note`, motifs) at the tail, with breakpoints after the head and the last prior turn:

- `oneshot`: Requests no cache write (isolated previews and single-call checks).
- `burst`: Short-lived reuse across multi-step `runToolLoop` turns.
- `session`: Longer reuse across writer-paced story turns where the provider supports TTL breakpoints.

## `DecisionModel` and cooldown

`DecisionModel` handles low-cost yes/no and scoring checks (`lookup` fast pass, `theater.judge`, `storybook` `cue` diverts, `polish` echo/guard prechecks):

- It calls a dedicated probability service through the Google, OpenAI, or TypeSafe driver. The configuration names its `driver`, `model`, optional `url`, vault `secret`, `proxy`, and custom `headers`, with `enabled` controlling whether it runs. Settings keep this connection separate from stage models and test it with a real judgment request.
- Lookup sends each entry's title and summary alongside the relevance question. A custom `judge` replaces that question while preserving the entry's identity. With player input, the most recent scene supplies reference context. Request-size limits, uncertain answers, cooldowns, or decision failures hand the same accessible candidates to the `lookup` language model.
- Upgrading removes saved LLM decision targets and drops the old `mode` field from dedicated configurations. The upgrade preserves language-model connections.
- **Cooldown (`backoff:blocked`):** On full-text decision probes, a block halts further full-text probes on that turn. Two consecutive blocked marks on the same `(branch, connection)` start a 5-turn session cooldown; a passing probe or connection switch resets the streak. Explicit capability calls ignore ancestor cooldowns.
- **Conservative fallback:** Unsettled `lookup` passes fall through to the stage `lookup` model; `theater.judge` skips nothing without a clear verdict; `cue` diverts hold the current knot without a positive verdict while pure `when` diverts still settle.

## `Pack` and `Polish`

A story mounts at most one `Layer` (`pack`) supplying `entries`, `theaters`, `lexicon`, `names`, `snippets`, and `format` keys. A pack `lexicon` rule overrides a card rule with the same trimmed `pattern`; other rules coexist.

`polish` touches prose only when a concrete check matches—never rewriting player-authored prose and skipping drafts under `200` characters:

1. Enabled `lexicon` regex patterns (outside dialogue) and occurrence `max` caps are scanned deterministically.
2. Cross-turn `echo` checks run when at least 3 non-empty scenes exist in the last 5 turns (ignoring whitelisted names and phrases), alongside `DecisionModel` paragraph checks and card `guard` rules.
3. Adjacent hits merge into sentence groups. With zero flagged targets, `polish` makes no model call (`callsMade: 0`, `changed: false`). When it rewrites flagged spans, `Turn.reply` keeps the narrator's prose and `Turn.polished` holds polish's take beside it, with which of the two is `shown`; `prose(t)` is what every reader (later turns, search, export) gets.
