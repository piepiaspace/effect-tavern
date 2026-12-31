---
title: Capability catalog, Code Mode and MCP
description: Single-source catalog across MCP, Chat and QuickJS; sandbox limits, deterministic world simulation, and approval flows.
---

## Mechanical checks vs human reading

Every non-UI operation is defined once in `catalog/registry.ts` (`defineOp`) with Effect `Schema` contracts, effect flags (`spendsModel`, `mutatesAsset`), and an exposure tier (`direct` vs `deferred`), projecting onto MCP, Assistant Chat, QuickJS Code Mode (`code.run`), HTTP capability doors (`POST /capabilities/<name>`), CLI (`tavern capability`), WebMCP, and `@effect-tavern/sdk`. An operation with `surfaces` exists on those alone: `agent.run` and `prompt.agent` (one role's work run or compiled outside a story) are for HTTP, the CLI and the SDK, so no model-driven loop can start another.

Code verifies mechanics; humans judge language:

- Use `code.run` + `host.world.*` to test state invariants, `x-authority: "logic"` rules, `Cond` reachability, and `Storybook` transitions across seeds, and to filter large card/config reads so raw JSON stays out of chat context.
- Never use a script to declare that pacing, silence, or voice "works"—compile the resulting state into `prompt.preview` or `host.prompt.narrate` and show the assembled prompt to the writer.

Keep the two QuickJS sandboxes distinct:

1. **Catalog `code.run` (`host.*`, `catalog/codemode.ts`):** Batches read, compile, validate, and simulate operations in Assistant Chat or MCP.
2. **Turn-stage `code_run` (`StageView`, `handbook/runtime`):** Optional probe/compute tool inside `lookup`, `record`, and `dream` stage agents, reading only that turn's frozen `StageView`.

## Discovering operations (`catalog.search → catalog.inspect`)

1. `catalog.search({ query, limit? })` (`query: ""` with `limit: 50` lists all) returns `name`, direct `tool` name (if exposed on this surface), `script` path (`host.*` inside `code.run`), and `effects`.
2. `catalog.inspect({ names, schemas? })` accepts op names, tool names, `host.*` paths, or `documents` type names (`Card`, `Storybook`, `Hat`, ...) and returns TypeScript signatures, examples, or JSON Schema (`schemas: true`), with Levenshtein suggestions for typos.

| Operation                                            | MCP tool                         | Chat tool                        | `code.run` path                                | Boundary                                                                                                  |
| ---------------------------------------------------- | -------------------------------- | -------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `docs.search`                                        | `docs.search`                    | `docs_search`                    | `host.docs.search`                             | Read-only (`tier: "direct"`)                                                                              |
| `prompt.narrate` / `prompt.offstage`                 | Via `code.run`                   | Via `code.run`                   | `host.prompt.narrate` / `host.prompt.offstage` | Pure compilers (`tier: "deferred"`)                                                                       |
| `world.act` / `world.holds` / `world.story`          | `world.*`                        | `world_*`                        | `host.world.*`                                 | Deterministic world checks                                                                                |
| `cards.draft` / `cards.discard`                      | `cards.draft` / `cards.discard`  | `cards_draft` / `cards_discard`  | MCP `host.cards.*` only (direct-only in Chat)  | Stages/withdraws drafts (`Shelf` untouched)                                                               |
| `config.apply` / `receipts.undo`                     | `config.apply` / `receipts.undo` | `config_apply` / `receipts_undo` | **Absent**                                     | `mutatesAsset: true`; direct call (outside scope on MCP)                                                  |
| `narrate` / `lookup` / `polish` / `record` / `dream` | `narrate` / ...                  | **Absent**                       | MCP `host.*` (non-streaming ops)               | `spendsModel: true`; outside scope                                                                        |
| `diagnostics.incident` / `diagnostics.messages`      | Absent                           | `diagnostics_*` (incident chat)  | `host.diagnostics.*` (incident chat)           | `binding: "incident"`                                                                                     |
| `attachments.list` / `attachments.read`              | Absent                           | `attachments_*`                  | `host.attachments.*` (Chat only)               | `binding: "conversation"`; the active branch                                                              |
| `conversation.search` / `conversation.read`          | Absent                           | `conversation_*`                 | `host.conversation.*` (Chat only)              | `binding: "conversation"`; active chat branches (`<= 12 KiB`, default `scope: "workspace"` excludes self) |
| `cards.unroll`                                       | `cards.unroll`                   | `cards_unroll`                   | `host.cards.unroll`                            | Read-only; `hash` needs a conversation                                                                    |

## QuickJS `code.run` contract

Pass `{ script }` as an async function body returning a JSON value:

- **Ceilings:** `64 KiB` source (`65,536` UTF-16 units), `32` `host.*` calls, `30` seconds wall time. No network, filesystem, timers, or clock.
- **Authority:** Every `host.*` call runs through `catalog/execute.ts` under the caller's scope. `mutatesAsset` ops are omitted from `host`, and any call requiring interactive approval is refused inside `code.run`—run interactive writes as direct tool calls instead.
- **Errors:** Refused `host.*` calls throw an `Error` with `.code` (`"rejected" | "conflict" | "denied" | "unavailable" | ...`), sanitized `.message`, and optional `.fault`. Uncaught errors stop the run with `sandbox-fault` and the trace completed so far; catch per item to continue a batch.

### Bounded shelf check

Return only needed fields (`≤ 21` calls for 10 cards):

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

### Multi-turn `world.act` simulation

Confirm `"act"` is in `exports` via `cards.list` or `cards.validate`. Within one node, carry `actCount` and accumulate `events`; across turns, advance `node`, keep `state` and `activeKnots`, and reset `actCount` / `events`:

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

Pass the resulting `{ state, events, activeKnots }` as `scene` to `prompt.preview` to inspect the narrator prompt at that point.

## MCP resources and approval (`mcp/server.ts`)

- **`tavern://ui/active` (`application/json`, `ttlMs: 0`, `private`):** Current client page and focused `card`/`story` ID (`null` if no client is open; subscribable via `subscriptions/listen`). Use it only to resolve what the player is referring to—never as an implicit write target.
- **`tavern://cards/{id}` (`application/json`, `private`):** Shelf card JSON (use `cards.read` when `revision` or a `draft` is needed).
- **`tavern://docs/{+id}` (`text/markdown`, `public`):** Whole handbook and card-author pages (keep slashes, e.g., `tavern://docs/handbook/runtime` or `tavern://docs/skill/card-author`); use `docs.search` + `docs.read` for sections and `nextOffset` (`12,000` chars/page). Story and chat transcripts are private and never listed.
- **Outside approval:** Calls whose `ScopePreset` asks the player resolve three ways: modern eliciting clients receive `resultType: "input_required"` with a 10-minute HMAC-sealed `requestState` bound to `(principal, callDigest)`; legacy eliciting clients receive `elicitation/create`; other callers prompt the live GUI approval desk (`outside-live.ts`) and fail closed when nobody is present.

## External tools on agent roles

Configure a server and refresh its listing in MCP settings. In Agent settings, grant individual tools to Tavern Author or to Worldkeeper for lookup. Each grant names a server and the exact original tool names. Refreshing a listing never authorizes new tools. The global disabled list still applies.

A grant is standing consent: both Tavern Author in chat and Worldkeeper during lookup call granted tools without asking. Changing a server's URL revokes its grants. A new proxy, header or secret keeps them.

With a tool granted, lookup runs whenever the turn has a line, a note or told text, even if no entry or note qualifies. A settled Decision pass then only stands in if the lookup model fails. Each result carries a `ref`, and `commit({ external })` picks at most `4`. The Narrator reads each pick as `<external_reference>` for that turn, credentials masked, tags defanged and cut to `8,192` bytes. The picks stay on the node as `Turn.externalEvidence`, so `retry`, `reword`, `edit` and export reuse them. They never become state, lore or notes. Lookup hands on words alone: a picture or a sound its tools return is not stored, and the model is told its kind and size.

### Pictures and sounds

In a free chat, a tool's image or audio is stored by its hash under the run's lease, and the model is told of it by a short handle: `{ "media": [{ "mediaRef": "media:1", "kind": "image", "mimeType": "image/png" }], "value": … }`. A handle means nothing in another run, and no model sees a hash or an address. The host keeps `{ hash, ext, mime, kind }` beside the call (`ChatToolCallFact.media`), and every reader derives `/__media/<hash>.<ext>` from that. Text that spells such a path keeps nothing alive.

A lease is let go of when its run ends, however it ends, and what no node took is deleted then. Leases a crash left behind are swept at start.

A suspended call keeps its original tool definitions. Each execution checks the live grant again. Revoking a tool blocks its pending call, and granting another tool only affects a future run. Story and conversation settings cannot attach servers. The upgrade discards earlier local mounts, so the player must grant each needed tool explicitly.
