// The MCP server over the catalog (#352, M4; blueprint FR-6, FR-8): what a request asks, answered the same whatever
// carried it (http.ts, stdio.ts). Its tools are the catalog's operations MCP lists (catalog/surfaces.ts `opsFor`) and
// the catalog's own doors (catalog/codemode.ts: search, inspect, Code Mode), each call the catalog's one execution
// (catalog/execute.ts) under the scope the library sets for outside agents, read at the call. Its resources are what is
// honestly data to read: what the player has focused (`tavern://ui/active`, never a write's implicit target), the
// cards on the shelf, the tavern's own manual. Conversations are none: a transcript is private prose, read only by an
// operation that says so, where the guard can ask.
//
// When the scope asks, the person is asked where they are: a modern client that elicits gets the question in an
// `input_required` result and brings the answer back on its retry (the state it echoes is sealed to this caller, this
// call and ten minutes); a legacy one that elicits gets an `elicitation/create` request of the server's own; any other
// caller's question goes to the player's approval desk in the running client (outside-live.ts), and with nobody there
// the guard refuses. Writes from outside always name their target and revision in their input: nothing here fills one in.
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { SAYS, type ApprovalDecision, type Approvals } from "@effect-tavern/runtime/src/catalog/authorize.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import { execute, type GuardedOp } from "@effect-tavern/runtime/src/catalog/execute.ts"
import type { OpPorts } from "@effect-tavern/runtime/src/catalog/op.ts"
import { mcpCallResult, mcpTool } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import type { ScopePreset } from "@effect-tavern/runtime/src/catalog/authorize.ts"
import { canonicalJson } from "@effect-tavern/runtime/src/storage.ts"
import { Cause, Effect, Exit, Option, Queue, Schema, Stream } from "effect"
import type { Live } from "../outside-live.ts"
import { digest, seal, unseal } from "./seal.ts"
import { CODE, framed, McpError, SUPPORTED, type Caller, type Params } from "./protocol.ts"

/** Any tool, as a table of them is read: its requirements are what `McpDeps.run` provides. */
export type McpTool = GuardedOp<any>

export interface McpDeps {
  readonly tools: readonly McpTool[]
  /** The host's services for a call (its models, its sandbox, its change sink). */
  readonly run: <A, E>(effect: Effect.Effect<A, E, any>) => Effect.Effect<A, E>
  /** The scope outside agents hold, read at each call. */
  readonly scope: Effect.Effect<ScopePreset>
  readonly ports: OpPorts
  readonly live: Live
  /** The shelf as a list of resources. */
  readonly shelf: () => readonly { readonly id: string; readonly title: string; readonly summary?: string | null }[]
  readonly version: string
}

/** One request's caller as the server reads it: its era and capabilities, who it is for the state a question seals,
 *  and, on a transport that carries one, its legacy way to be asked (a request of the server's own). */
export interface Exchange extends Caller {
  readonly principal: string
  readonly request?: (method: string, params: Params) => Effect.Effect<unknown, McpError>
}

const FOCUS_URI = "tavern://ui/active"
const CARD = "tavern://cards/"
const DOC = "tavern://docs/"
const HOUR = 3_600_000

const INSTRUCTIONS = `Effect Tavern live MCP surface over the unified capability catalog. Discover operations with catalog.search, fetch exact signatures/schemas with catalog.inspect, and batch read/compile/simulate pipelines in QuickJS via code.run.

Handbook pointers (search in English via docs.search; read sections via docs.read or whole pages at tavern://docs/{id}):
- handbook/runtime — FrozenPlan precedence, direct vs agent execution, StageView tools, replay, transcript Budget, passage boundaries
- handbook/context-engine — Plane 0 evidence, lore residency, Dreaming consolidation, note dormancy and recall diagnosis
- handbook/models-and-hats — format-first providers, wire capability matrix, Hat slots/tool delivery/wrap, prefix caching, DecisionModel, Polish
- handbook/storage — causal Log tree folding, Checkpoint CoW, MutationReceipt vs branch recovery, 200-node Call.trace retention
- handbook/diagnostics — ProtocolConflict codes, upstream 400/tool-loop decision trees, offline prompt compilers (prompt.preview / prompt.narrate / prompt.offstage)
- handbook/config-and-writes — config.read → config.propose → config.apply CAS transactions, JSON Pointer algebra, credential boundaries, draft isolation
- handbook/codemode-and-mcp — surface mapping, QuickJS code.run ceilings and error handling, multi-step world.act simulation, MCP elicitation
- skill/card-author — Card authoring, SillyTavern remastering, state/logic/storybook design, prose craft and validation workflows

Resource and mutation invariants:
- tavern://ui/active reports live client focus only and is never an implicit write target; tavern://cards/{id} reads shelf cards; conversations are private.
- Every settings write names an explicit target and revision from config.read, previews via config.propose, and passes proposal unchanged to config.apply (reversible via receipts.list / receipts.undo).
- Card mutations stage validated drafts via cards.draft (tested via prompt.preview and world.*); only the player opening a draft modifies the shelf. Calls gated by the player's outside scope elicit approval or refuse.`

const invalid = (message: string, data?: unknown) =>
  new McpError({ code: CODE.invalidParams, message, ...(data !== undefined && { data }) })

const string = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const object = (v: unknown): Params | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Params) : undefined

// ── The question's state, sealed ─────────────────────────────────────────────────────────────────────────────────

const QUESTION_TTL = 10 * 60_000
const APPROVE = "approve"
const callDigest = (tool: string, args: unknown) => digest(canonicalJson({ tool, args }))

/** The person's answer a retry brought back, when its state is this caller's, this call's and still fresh. */
const answerOf = (params: Params, principal: string, tool: string, args: unknown): boolean | undefined => {
  const state = string(params["requestState"])
  const answer = object(object(params["inputResponses"])?.[APPROVE])
  if (!state || !answer) return undefined
  const s = unseal(state)
  if (!s || s["p"] !== principal || s["d"] !== callDigest(tool, args)) return undefined
  return elicited(answer)
}

/** An elicitation's result as the guard's answer: accepted, and not unticked. */
const elicited = (result: unknown): boolean => {
  const r = object(result)
  return r?.["action"] === "accept" && object(r["content"])?.[APPROVE] !== false
}

const question = (modern: boolean, client: string | undefined, r: Parameters<Approvals["request"]>[0]) => {
  const input = JSON.stringify(r.input ?? null)
  return {
    ...(modern && { mode: "form" }),
    message: `${client ?? "An agent"} asks to run ${r.title} (${r.op}): it ${SAYS[r.because]}. Input: ${
      input.length > 2000 ? `${input.slice(0, 2000)}…` : input
    }`,
    requestedSchema: {
      type: "object",
      properties: { [APPROVE]: { type: "boolean", title: "Allow this call", default: true } },
      required: [APPROVE],
    },
  }
}

// ── Resources ────────────────────────────────────────────────────────────────────────────────────────────────────

const docMarkdown = (id: string): string | undefined => {
  const page = PAGES.find((p) => p.id === id)
  if (!page) return undefined
  return page.sections
    .map((s) => (s.anchor ? `## ${s.heading}\n\n${s.text}` : `# ${s.heading}\n\n${s.text}`))
    .join("\n\n")
}

const cardIdOf = (uri: string): CardId | undefined => {
  if (!uri.startsWith(CARD)) return undefined
  try {
    return Option.getOrUndefined(Schema.decodeUnknownOption(CardId)(decodeURIComponent(uri.slice(CARD.length))))
  } catch {
    return undefined
  }
}

// ── The server ───────────────────────────────────────────────────────────────────────────────────────────────────

export const mcpServer = (deps: McpDeps) => {
  const byName = new Map(deps.tools.map((t) => [t.name, t]))
  const tools = deps.tools.map((op) => mcpTool(op as never))

  const capabilities = (modern: boolean) => ({
    tools: { listChanged: false },
    resources: { subscribe: modern, listChanged: false },
  })

  const call = (id: string, params: Params, x: Exchange): Effect.Effect<Params, McpError> =>
    Effect.gen(function* () {
      const name = string(params["name"])
      const op = name === undefined ? undefined : byName.get(name)
      if (!op) return yield* invalid(`Unknown tool: ${name ?? "(none)"}`)
      const args = params["arguments"] ?? {}
      const answered = x.modern ? answerOf(params, x.principal, op.name, args) : undefined
      let asked: Parameters<Approvals["request"]>[0] | undefined
      const approvals: Approvals = {
        request: (r): Effect.Effect<ApprovalDecision> => {
          const decide = (yes: boolean, no: string): ApprovalDecision =>
            yes ? { approved: true } : { approved: false, reason: no }
          if (x.modern && x.elicits) {
            if (answered !== undefined) return Effect.succeed(decide(answered, "the person declined"))
            asked = r
            return Effect.succeed({ approved: false, reason: "asked of the person through the client", pending: true })
          }
          if (x.elicits && x.request)
            return x.request("elicitation/create", question(false, x.client, r)).pipe(
              Effect.map((result) => decide(elicited(result), "the person declined")),
              Effect.orElseSucceed(() => decide(false, "the client could not ask the person")),
            )
          return deps.live
            .ask({
              op: r.op,
              title: r.title,
              because: r.because,
              input: (r.input ?? null) as Schema.Json,
              ...(x.client && { client: x.client }),
            })
            .pipe(
              Effect.map(
                Option.match({
                  onNone: () => decide(false, "no one is there to approve it"),
                  onSome: (yes) => decide(yes, "the player said no"),
                }),
              ),
            )
        },
      }
      const exit = yield* deps
        .run(
          execute(op, args, {
            surface: "mcp",
            authority: { kind: "scope", scope: deps.scope },
            approvals,
            ports: deps.ports,
            callId: id,
          }),
        )
        .pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return { ...mcpCallResult(exit.value) }
      const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
      if (!failure)
        return yield* Cause.hasInterruptsOnly(exit.cause)
          ? Effect.interrupt
          : Effect.fail(new McpError({ code: CODE.internal, message: Cause.pretty(exit.cause) }))
      if (asked)
        return {
          resultType: "input_required",
          inputRequests: { [APPROVE]: { method: "elicitation/create", params: question(true, x.client, asked) } },
          requestState: seal({ p: x.principal, d: callDigest(op.name, args) }, QUESTION_TTL),
        }
      return { ...mcpCallResult(failure.error) }
    }).pipe(Effect.catchDefect((d) => Effect.fail(new McpError({ code: CODE.internal, message: String(d) }))))

  const read = (uri: string): Effect.Effect<Params, McpError> =>
    Effect.gen(function* () {
      const notFound = invalid("Resource not found", { uri })
      if (uri === FOCUS_URI)
        return {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(deps.live.focus()) }],
          ttlMs: 0,
          cacheScope: "private",
        }
      if (uri.startsWith(DOC)) {
        const text = docMarkdown(decodeURIComponent(uri.slice(DOC.length)))
        if (text === undefined) return yield* notFound
        return { contents: [{ uri, mimeType: "text/markdown", text }], ttlMs: HOUR, cacheScope: "public" }
      }
      const id = cardIdOf(uri)
      const shelved = id && deps.ports.cards ? yield* deps.ports.cards.read(id) : undefined
      if (!shelved) return yield* notFound
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(shelved.card) }],
        ttlMs: 0,
        cacheScope: "private",
      }
    })

  /** One request's result (before the era frames it), or a protocol error. */
  const handle = (id: string, method: string, params: Params, x: Exchange): Effect.Effect<Params, McpError> => {
    switch (method) {
      case "server/discover":
        if (!x.modern) break
        return Effect.succeed({
          supportedVersions: SUPPORTED,
          capabilities: capabilities(true),
          instructions: INSTRUCTIONS,
          ttlMs: HOUR,
          cacheScope: "public",
        })
      case "initialize":
        if (x.modern) break
        return Effect.succeed({
          protocolVersion: x.version,
          capabilities: capabilities(false),
          serverInfo: { name: "effect-tavern", title: "Effect Tavern", version: deps.version },
          instructions: INSTRUCTIONS,
        })
      case "ping":
        if (x.modern) break
        return Effect.succeed({})
      case "tools/list":
        return Effect.succeed({ tools, ttlMs: HOUR, cacheScope: "public" })
      case "tools/call":
        return call(id, params, x)
      case "resources/list":
        return Effect.sync(() => ({
          resources: [
            {
              uri: FOCUS_URI,
              name: "active",
              title: "What the player has focused",
              description:
                "The page in front of the player and the card or story it is about, as the running client last said; null when no client is open. Read it to know what the player means by 'this'; never write to it implicitly.",
              mimeType: "application/json",
            },
            ...deps.shelf().map((c) => ({
              uri: `${CARD}${encodeURIComponent(c.id)}`,
              name: c.id,
              title: c.title,
              ...(c.summary && { description: c.summary }),
              mimeType: "application/json",
            })),
            ...PAGES.map((p) => ({
              uri: `${DOC}${p.id}`,
              name: p.id,
              title: p.title,
              ...(p.description && { description: p.description }),
              mimeType: "text/markdown",
            })),
          ],
          ttlMs: 0,
          cacheScope: "private",
        }))
      case "resources/templates/list":
        return Effect.succeed({
          resourceTemplates: [
            { uriTemplate: `${CARD}{id}`, name: "card", title: "A card on the shelf", mimeType: "application/json" },
            {
              uriTemplate: `${DOC}{+id}`,
              name: "doc",
              title: "A page of the tavern's manual",
              mimeType: "text/markdown",
            },
          ],
          ttlMs: HOUR,
          cacheScope: "public",
        })
      case "resources/read": {
        const uri = string(params["uri"])
        return uri === undefined ? Effect.fail(invalid("resources/read names a uri")) : read(uri)
      }
    }
    return Effect.fail(new McpError({ code: CODE.methodNotFound, message: `Method not found: ${method}`, status: 404 }))
  }

  /** A modern `subscriptions/listen`: the filter it honors (the focus and any card or manual page; no list changes:
   *  the tools never change while it runs, and the shelf's own edits are not told here), and the notifications. */
  const listen = (params: Params) => {
    const filter = object(params["notifications"]) ?? {}
    const asked = Array.isArray(filter["resourceSubscriptions"]) ? filter["resourceSubscriptions"] : []
    const watched = new Set(
      asked.filter(
        (u): u is string => typeof u === "string" && (u === FOCUS_URI || u.startsWith(DOC) || !!cardIdOf(u)),
      ),
    )
    const updates = Stream.callback<string>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          deps.live.watch((e) => {
            const uris =
              e.kind === "focus"
                ? [FOCUS_URI]
                : e.changes.filter((c) => c.kind === "card").map((c) => `${CARD}${encodeURIComponent(c.id)}`)
            for (const uri of uris) if (watched.has(uri)) void Queue.offerUnsafe(queue, uri)
          }),
        ),
        (stop) => Effect.sync(stop),
      ),
    )
    return { acknowledged: { resourceSubscriptions: [...watched] }, updates }
  }

  /** One request's result as the caller's era frames it. */
  const answer = (id: string, method: string, params: Params, x: Exchange): Effect.Effect<Params, McpError> =>
    Effect.map(handle(id, method, params, x), (result) => framed(result, x, deps.version))

  return { answer, listen }
}
export type McpServer = ReturnType<typeof mcpServer>
