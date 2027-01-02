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

### What the directory claims (`facts.models`)

`config.read({ ids: ["<provider>"] })` puts two accounts of each model side by side. `format` and `capabilities` are what Tavern acts on. `claimed` is what models.dev lists under the name it matched (`matchedId`). A relay may map the name to another model, cut its limits or charge its own price, so read `claimed` as a lead and confirm it with a request. When the two disagree, `capabilities` is what runs.

`claimed.cost` is a list price in USD per million tokens (`input`, `output`). It is the owner's own price, left out where only another provider lists the model. `demands.cost` on a work is a different thing: the tier the work is worth (`quality`, `balanced`, `economy`), with no price in it.

### `effort` on the wire

A work's `effort` overrides the model entry's own. Each format says it its own way:

| `effort` | `openai-compatible`          | `anthropic`                           | Gemini 3 and later (`thinkingLevel`) | Gemini 2.5 (`thinkingBudget`) |
| -------- | ---------------------------- | ------------------------------------- | ------------------------------------ | ----------------------------- |
| `off`    | nothing sent                 | `thinking: disabled`                  | `low`, thoughts not returned         | `0` (`128` on 2.5 Pro)        |
| `low`    | `reasoning_effort: "low"`    | adaptive thinking, `effort: "low"`    | `low`                                | `2048`                        |
| `medium` | `reasoning_effort: "medium"` | adaptive thinking, `effort: "medium"` | `medium`                             | `8192`                        |
| `high`   | `reasoning_effort: "high"`   | adaptive thinking, `effort: "high"`   | `high`                               | `24576`                       |
| `max`    | `reasoning_effort: "max"`    | adaptive thinking, `effort: "max"`    | `high`                               | `24576` (`32768` on 2.5 Pro)  |

- On `openai-compatible`, `off` leaves the field out, so the upstream default stands. It does not turn reasoning off.
- With no `effort` anywhere, none of these fields is sent.
- An `economy` work with no `effort` of its own asks for the least that is safe (`minEffort`): `off` on `anthropic` and `gemini`; on `openai-compatible`, `low` when the model entry sets an effort, and nothing otherwise.
- `config.testProvider` with a `model` sends a short request at that same least effort. A pass proves the address, key and format. It says nothing of how long a request at `high` or `max` takes.

## Agent roles and the work each does

A role is made of works, and each work has settings of its own: `works.<work>.{ model, effort, hat, userAdditions }`. A work takes nothing from another work, another role or a default. One with no `model` has none, and asking it fails with `no-model`, naming the role and the work.

| Role                  | Works a language model does                         | Decision passes |
| --------------------- | --------------------------------------------------- | --------------- |
| `builtin:narrator`    | `narrate`, `polish`                                 |                 |
| `builtin:worldkeeper` | `lookup`, `record`, `dreamPick`, `dream`, `product` |                 |
| `builtin:author`      | `chat`, `compile`, `sort`, `review`                 |                 |
| `builtin:sweep`       | `title`, `observe`, `motifs`                        | `cue`, `judge`  |

- These four are every role there is: a card brings none and names none. `product` writes every theater, a card's or a pack's. `dreamPick` chooses which notes to open when a dream runs in one request and they do not all fit.
- `cue` and `judge` ask the decision service, which is set up apart from providers. They take no settings here.
- `hat` and `userAdditions` are accepted only by a work whose prompt has a place for them. Every built-in work above takes additions, and every one but `chat`, `title` and `observe` takes a Hat.
- With no `effort`, the model entry's own stands, except on a work whose `demands.cost` is `economy` (all of Sweep's): that one asks for the least its model can do.
- `packs`, `knowledge` and `externalMcp` belong to the role and cover all its works.
- An Agent chat may name another model for itself. A Playground has no role: it runs on the model picked in it, with its own optional Hat, effort and sampling, and no tools.
- Work nobody asked for is passed over in silence while it has no model: a chat's first title, the record of its earlier turns (`observe`), motifs, the story's own dream. A dream passed over is not a failed try, so the first turn after a model is set may dream at once. The same work asked for by hand reports `no-model`.
- A new request reads current settings. An existing turn keeps its frozen execution plan.

Set them in Settings → Agent or on the command line:

- `tavern agent list` prints each work and its model.
- `tavern agent show <id> [--work <work>]` prints a role, or one work's settings and what it is told.
- `tavern agent set <id> [--work <work>] '<json>'` replaces the role's settings, or that one work's, whole: `{}` clears them. Pass the revision from `show` with `--rev` when editing an earlier read.
- `tavern agent fill --provider <id> --model <id> [<role>…]` gives a model to every work that has none. `tavern agent assign` with the same arguments sets it on every work. Both take `--work`, keep all other settings, and write every role in one step or none.

### The work contract

Each work of a role declares what its requests are made of (`agents/definition.ts`), and every entry reads the same declaration: a story's turn, a capability over HTTP or MCP, `tavern capability`, the SDK, `prompt.preview`, the settings view and the offline compilers.

- `prompt.parts` is the order of the request: `literal`, `knowledge`, `additions` (the player's own), `hat` slots, `delivery`, and `input` slots the work's compiler fills. Cache zones follow from where each part lands. A slot the compiler does not know is refused.
- `packs` with `completion.exploration` turn the work into a loop. Without tool calls, a `json` work is answered in one request under the same checks, and a `prose` work is refused. An explicit `execution: "agent"` also opens the packs the player left at their optional default.
- `budget` limits what the work may spend. `activeMs` is the whole time of a single request, from sending to its last word, or the model and tool time of a loop. `outputTokens` is the output limit of every request, and in a loop of their sum too; a work that declares none sends no limit, because a thinking model's reasoning would count against it. `identicalToolSteps` stops a loop that repeats itself. The harness adds no cap to what a role declares: the player turns its pack off or stops the run.
- A capability grants a kind of material (`lore`, `history`, `notes`, `state`), not single operations. Native probes and `code_run` read the same granted view. Which native tools a stage lists is a choice about its prompt, so a script may offer more ways to read what is already granted.
- `demands` says what a work asks of its model. One that cannot meet `needs` is refused before anything is sent.
- `product` reads what the turn has made public, though the rest of Worldkeeper's works read the branch: the lore delivered to the turn or still resident, the notes recalled for it, the turns since the last passage boundary, and, for a theater with `inputPhase: "postState"`, the state without `x-hidden` fields or `derived` values. A kind with nothing public has no tool. Called alone (`theater.generate`), it reads what the caller hands it.

## Hat and continuation framing

The player selects a Hat on a work: `works.<work>.hat: "<id>"` in the role's settings. A work without the key wears none; no model, provider, role or other work hands it one. A capability called with `?provider=<id>&model=<id>` takes that model alone and keeps the Hat and effort of the work it is. Direct narration supports prefill and tool delivery. Narration with a tool loop keeps only compatible Hat material. Preview applies the same projection as a live request.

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

- It calls a dedicated probability service. `DecisionSettings` holds any number of `DecisionProvider`s, each with a `format` (`openrouter`, `systemone`, `google`, or `openai`), its `models`, optional `url`, vault `secret`, `proxy`, and custom `headers`, and at most one `active` `{ provider, model }`. Requests go to the format's path on `url`; with `exact`, `url` is the whole endpoint, as Cloudflare's `/ai/run/@cf/cloudflare/clef` needs under `systemone`. Nothing is asked while `active` is empty or its provider is disabled. Settings keep these connections separate from stage models and test each model with a real judgment request.
- A turn asks the connection that was active when it began. Switching, disabling, or deleting a provider takes effect on the next turn.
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
