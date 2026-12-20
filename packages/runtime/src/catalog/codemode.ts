// The doors a surface opens over the catalog itself, for an agent that should not read every operation up front: a
// search over what the catalog offers, the typed declarations and schemas of the operations it picked, and Code Mode,
// a script run in the QuickJS sandbox against those declarations (`host.docs.search(...)`), many calls in one turn.
// MCP offers all three to an outside agent; a conversation's `codeMode` group is the same three.
//
// Code Mode reads, computes, validates and produces drafts: its `host` holds every operation that writes nothing (no
// `mutatesAsset`, no `destructive`), so a write is always a call of its own, made with an explicit target and
// revision, where the guard can ask a person. Each call a script makes passes the guard on the Code Mode surface, where
// an ask is a deny: the VM never waits on a person. Browser-safe.
import { Effect, Option, Schema } from "effect"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import { Risk } from "./authorize.ts"
import type { GuardedOp } from "./execute.ts"
import { codeModeDeclarations, codeModeTools, jsonSchemaOf, toolInputSchema } from "./surfaces.ts"
import type { AnyOp, SideEffectProfile } from "./op.ts"
import { untrustedForModel } from "./untrusted.ts"

/** What a script's `host` holds of `ops`: those that write nothing. */
export const scriptable = <O extends Pick<AnyOp, "effects">>(ops: readonly O[]): O[] =>
  ops.filter((op) => !op.effects.mutatesAsset && !op.effects.destructive)

const risksOf = (effects: SideEffectProfile): Risk[] => Risk.literals.filter((r) => effects[r])

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

const Found = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  description: Schema.String,
  /** The side effects the guard weighs; none for an operation that only reads or computes. */
  effects: Schema.Array(Risk),
  /** Callable from a Code Mode script (it writes nothing). */
  script: Schema.Boolean,
  /** Offered as a tool of its own; false for one reached only from a script. */
  tool: Schema.Boolean,
})

const MAX_SCRIPT_BYTES = 64 * 1024

/** The three doors over `ops`: every operation an agent may find (the tools it lists, and those reached only from a
 *  script). */
export const catalogDoors = (ops: readonly AnyOp[]): GuardedOp<CodeSandbox>[] => {
  const byName = new Map(ops.map((op) => [op.name, op]))
  const inScripts = scriptable(ops)
  const found = (op: AnyOp) => ({
    name: op.name,
    title: op.title,
    description: op.description,
    effects: risksOf(op.effects),
    script: inScripts.includes(op),
    tool: op.tier !== "codemode-only",
  })

  const search: GuardedOp<CodeSandbox> = {
    name: "catalog.search",
    title: "Search the tavern's operations",
    description:
      "Find the tavern's operations by what they do: words of the query are matched against each operation's name, title and description, best first. An empty query lists them in the catalog's order. Read one's whole declaration with catalog.inspect before calling it, or calling it from code.run.",
    input: Schema.Struct({
      query: Schema.String,
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    }),
    output: Schema.Struct({ results: Schema.Array(Found), total: Schema.Int }),
    effects: {},
    tier: "direct",
    group: "codeMode",
    run: (input: { readonly query: string; readonly limit?: number }) =>
      Effect.sync(() => {
        const asked = words(input.query)
        const scored = ops.map((op, i) => {
          const name = words(op.name.replaceAll(".", " "))
          const title = words(op.title)
          const body = words(op.description)
          const score = asked.reduce(
            (s, w) =>
              s +
              (name.some((n) => n.startsWith(w)) ? 6 : 0) +
              (title.some((n) => n.startsWith(w)) ? 3 : 0) +
              body.filter((n) => n.startsWith(w)).length,
            0,
          )
          return { op, i, score }
        })
        const hits = asked.length ? scored.filter((s) => s.score > 0) : scored
        hits.sort((a, b) => b.score - a.score || a.i - b.i)
        return { results: hits.slice(0, input.limit ?? 8).map((h) => found(h.op)), total: hits.length }
      }),
  }

  const inspect: GuardedOp<CodeSandbox> = {
    name: "catalog.inspect",
    title: "Read operations' declarations",
    description:
      "The whole declaration of the operations named: input and output JSON Schemas, side effects, and, for those a script can call, their TypeScript declarations under the `host` namespace that code.run scripts are written against.",
    input: Schema.Struct({
      names: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
    }),
    output: Schema.Struct({
      operations: Schema.Array(
        Schema.Struct({
          ...Found.fields,
          inputSchema: Schema.Json,
          outputSchema: Schema.Json,
        }),
      ),
      declarations: Schema.String,
    }),
    effects: {},
    tier: "direct",
    group: "codeMode",
    run: (input: { readonly names: readonly string[] }) =>
      Effect.gen(function* () {
        const unknown = input.names.filter((n) => !byName.has(n))
        if (unknown.length)
          return yield* new CapabilityError({
            capability: "catalog",
            code: "rejected",
            message: `catalog.inspect: no operation ${unknown.join(", ")}; catalog.search finds them`,
          })
        const picked = [...new Set(input.names)].map((n) => byName.get(n)!)
        return {
          operations: picked.map((op) => ({
            ...found(op),
            inputSchema: toolInputSchema(op),
            outputSchema: jsonSchemaOf(op.output),
          })),
          declarations: codeModeDeclarations(scriptable(picked)),
        }
      }),
  }

  const run: GuardedOp<CodeSandbox> = {
    name: "code.run",
    title: "Run a script against the tavern",
    description:
      "Run a JavaScript script (an async function body; `return` its answer) in the tavern's QuickJS sandbox, where `await host.<operation>(input)` calls an operation that writes nothing (`host.cards.validate({ card })`, `host.docs.search({ query })`), so many reads, previews and validations take one call. Read the declarations first (catalog.inspect). The script has no network, files or clock of its own, at most 32 host calls and 30 seconds; a call the scope would ask about is refused inside a script. Writes are never here: make them as calls of their own. Returns the script's value, its console lines and each host call it made.",
    input: Schema.Struct({ script: Schema.String.check(Schema.isMaxLength(MAX_SCRIPT_BYTES)) }),
    output: Schema.Struct({
      value: Schema.optionalKey(Schema.Json),
      console: Schema.Array(Schema.String),
      calls: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          status: Schema.Literals(["ok", "error", "cancelled"]),
          ms: Schema.Finite,
        }),
      ),
    }),
    effects: {},
    tier: "direct",
    group: "codeMode",
    run: (input: { readonly script: string }, call) =>
      Effect.gen(function* () {
        const sandbox = yield* Effect.serviceOption(CodeSandbox)
        if (Option.isNone(sandbox))
          return yield* new CapabilityError({
            capability: "code",
            code: "unavailable",
            message: "code.run: this host has no code sandbox",
          })
        const { surface: _, ...under } = call
        const tools = yield* codeModeTools<never>(inScripts, under)
        const ac = new AbortController()
        const ran = yield* sandbox.value.runCodeMode(input.script, tools, ac.signal).pipe(
          Effect.onInterrupt(() => Effect.sync(() => ac.abort())),
          Effect.mapError(
            (e) =>
              new CapabilityError({
                capability: "code",
                code: "sandbox-fault",
                message: untrustedForModel(
                  [`code.run: ${e.message}`, ...e.console.slice(-20).map((l) => `console: ${l}`)].join("\n"),
                ),
              }),
          ),
        )
        return {
          ...(ran.value !== undefined && { value: ran.value }),
          console: [...ran.console],
          calls: ran.calls.map((c) => ({ name: c.name, status: c.status, ms: c.ms })),
        }
      }),
  }
  return [search, inspect, run]
}
