---
title: Capability catalog, Code Mode and MCP
description: Single-source catalog projection across MCP, Chat and QuickJS; sandbox boundaries, deterministic world simulation, and sealed approval flows.
---

## Architectural thesis: one capability catalog, isomorphic surfaces, bounded sandboxes

Every non-UI operation in Effect Tavern is declared once in `catalog/registry.ts` (`defineOp`) with typed Effect `Schema` inputs/outputs, explicit effect flags (`spendsModel`, `mutatesAsset`), and an exposure tier (`direct` vs `deferred`). Every external and internal surface—MCP, Assistant Chat, QuickJS Code Mode (`code.run`), HTTP capability doors (`POST /capabilities/<name>`), CLI (`tavern capability`), WebMCP, and `@effect-tavern/sdk`—projects from this single table.

Keep two distinct QuickJS sandboxes strictly separate:

1. **Catalog Code Mode (`code.run` → `host.*`, `catalog/codemode.ts`):** Runs inside Assistant Chat or MCP to collapse multi-read audits, hermetic prompt A/B diffs (`host.prompt.narrate`, `host.prompt.offstage`), and multi-turn `host.world.act` state simulations into a single turn—keeping megabytes of intermediate card/config JSON out of the LLM context window.
2. **Turn-stage `code_run` (`StageView`, `handbook/runtime`):** Optional compute/probe tool mounted only inside `lookup`, `record`, and `dream` stage agents, restricted strictly to that turn's startup-frozen `StageView`.

**Mechanical proof ⊥ Literary judgment:** Use `code.run` + `host.world.*` to prove deterministic state invariants, `x-authority: "logic"` transitions, `Cond` reachability, and `Storybook` knot progression across fixed seeds. Never use mechanical scripts to judge voice or pacing—compile the resulting scene into `prompt.preview` or `host.prompt.narrate` and inspect the literary prompt directly.

## Surface projection and progressive discovery (`catalog.search → catalog.inspect`)

To prevent tool-schema bloat across ~30 operations, discover and typecheck operations on demand:

1. Call `catalog.search({ query, limit? })` (pass `query: ""` with `limit: 50` to browse the full catalog). Each hit reports `name`, `tool` (when callable directly on the current surface), `script` (its `host.*` path inside `code.run`, when scriptable), and `effects`.
2. Call `catalog.inspect({ names, schemas? })` with operation names, tool names, `host.*` paths, or shared `documents` type names (`Card`, `Storybook`, `Hat`, ...) to retrieve exact TypeScript declarations, usage examples, or full JSON Schema (`schemas: true`). Unknown names return Levenshtein nearest matches.

| Canonical op                                         | MCP tool                         | Assistant Chat tool                        | `code.run` QuickJS path                            | Availability & effect boundary                           |
| ---------------------------------------------------- | -------------------------------- | ------------------------------------------ | -------------------------------------------------- | -------------------------------------------------------- |
| `docs.search`                                        | `docs.search`                    | `docs_search`                              | `host.docs.search`                                 | Read-only (`tier: "direct"`)                             |
| `prompt.narrate` / `prompt.offstage`                 | Deferred (`code.run`)            | Deferred (`code.run`)                      | `host.prompt.narrate` / `host.prompt.offstage`     | Pure hermetic compilers (`tier: "deferred"`)             |
| `world.act` / `world.holds` / `world.story`          | `world.*`                        | `world_*`                                  | `host.world.*`                                     | Deterministic world checks (no model spend)              |
| `cards.draft` / `cards.discard`                      | `cards.draft` / `cards.discard`  | `cards_draft` / `cards_discard`            | MCP `host.cards.*` only (excluded in Chat scripts) | Stages/withdraws workshop drafts (`Shelf` untouched)     |
| `config.apply` / `receipts.undo`                     | `config.apply` / `receipts.undo` | `config_apply` / `receipts_undo`           | **Never in `host.*`**                              | `mutatesAsset: true`; requires direct call + scope check |
| `narrate` / `lookup` / `polish` / `record` / `dream` | `narrate` / ...                  | **Excluded in Chat**                       | MCP `host.*` (non-streaming ops)                   | `spendsModel: true`; gated by external caller scope      |
| `diagnostics.incident` / `diagnostics.messages`      | Unavailable                      | `diagnostics_*` (incident-bound chat only) | `host.diagnostics.*` (incident-bound chat only)    | `binding: "incident"`                                    |

## QuickJS `code.run` sandbox contract

Pass `{ script }` containing an async JavaScript function body (`return` a JSON-serializable value):

- **Hard resource ceilings:** `64 KiB` source (`65,536` UTF-16 code units), `32` total `host.*` calls, and `30` seconds wall time. Zero network, filesystem, timers, or wall clock inside the WASM VM.
- **Authorization & non-escalation:** Every `host.*` call executes through `catalog/execute.ts` under the caller's live authority. Operations with `mutatesAsset: true` are absent from `host`. Any call whose scope asks for interactive human approval is **refused immediately inside `code.run`**—perform interactive writes via direct tool calls after returning your analysis/proposal from QuickJS.
- **Structured error propagation:** A failed `host.*` call rejects with an `Error` carrying `.code` (`"rejected" | "conflict" | "denied" | "unavailable" | ...`), sanitized `.message`, and optional `.fault`. Uncaught rejections abort the script with `sandbox-fault` while reporting all `calls` completed up to the throw; wrap per-item work in `try / catch` when batching.

### Pattern 1: selective projection and bounded shelf audit

Extract only the slices needed so full card YAML/JSON bodies never enter chat history (`≤ 21` host calls for 10 cards):

```js
const { cards } = await host.cards.list({})
const report = []
for (const { id, title } of cards.slice(0, 10)) {
  try {
    const { card } = await host.cards.read({ card: id })
    const { ok, errors, warnings } = await host.cards.validate({ card })
    report.push({ id, title, ok, errors, warningCount: warnings.length })
  } catch (err) {
    report.push({ id, title, code: err.code, message: err.message })
  }
}
return report
```

### Pattern 2: deterministic multi-step world & storybook simulation

Verify `exports` includes `"act"` via `cards.list` or `cards.validate`. Within a single causal node, increment `actCount` and accumulate `events`; across distinct turns, increment `node`, carry `state` and `activeKnots`, and reset `actCount` / `events`:

```js
const target = { card: "interlude" } // or { draft: draftId }
let state, activeKnots
const trace = []
for (let node = 1; node <= 3; node++) {
  const step = await host.world.act({
    ...target,
    node,
    ...(state !== undefined && { state }),
    ...(activeKnots !== undefined && { activeKnots }),
    action: { type: "wait" },
  })
  state = step.state
  activeKnots = step.activeKnots
  const story = await host.world.story({ ...target, state, events: step.events, activeKnots })
  trace.push({ node, state, narrative: step.narrative, activeKnots: story.activeKnots })
}
return trace
```

Feed the resulting `{ state, events, activeKnots }` into `prompt.preview`'s `scene` parameter to inspect the exact narrator request at that simulated world state.

## MCP resources, focus invariant, and sealed elicitation (`mcp/server.ts`)

- **`tavern://ui/active` (`application/json`, `ttlMs: 0`, `private`):** Reports what page and `card`/`story` ID the player currently has focused in a live client (`null` when no client is connected; subscribable via `subscriptions/listen`). Use it only to resolve deictic user references ("check this card"); **never treat it as an implicit write target**—every mutation still reads and names explicit target IDs and revisions.
- **`tavern://cards/{id}` (`application/json`, `private`):** Shelf card body (subscribable for live shelf updates; use `cards.read` when you also need its `revision` or a `draft`).
- **`tavern://docs/{+id}` (`text/markdown`, `public`):** Complete handbook and card-author pages (preserve literal slashes, e.g., `tavern://docs/handbook/runtime` or `tavern://docs/skill/card-author`); use `docs.search` + `docs.read` for ranked section retrieval and `nextOffset` pagination (`12,000` chars/page). Story transcripts and free chats are private and never exposed as MCP resources.
- **Three-tier outside approval:** When the install's outside-agent `ScopePreset` requires confirmation on a tool call:
  1. Modern eliciting MCP clients receive `resultType: "input_required"` with a 10-minute HMAC-sealed `requestState` bound to `(principal, sha256(canonicalJson({ tool, args })))` and echo `inputResponses.approve` on retry.
  2. Legacy eliciting clients receive a server-initiated `elicitation/create` request over the active transport.
  3. Non-eliciting callers route the prompt to the running GUI's live approval desk (`outside-live.ts`), failing closed if no client is open to approve it.
