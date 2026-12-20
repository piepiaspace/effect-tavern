// The doors a surface opens over the catalog itself, for an agent that should not read every operation up front: a
// search over what the catalog offers, the declarations of the operations it picked (TypeScript, the tavern's nouns
// declared once; JSON Schema when asked), and Code Mode, a script run in the QuickJS sandbox against them
// (`host.docs.search(...)`), many calls in one turn. MCP offers all three to an outside agent. A chat opens them over its
// enabled operations only. Every answer names an operation the way the caller reaches it: the tool to call on this
// surface (`docs_search` in a chat, `docs.search` on MCP), its path in a script, or both.
//
// Code Mode reads, computes, validates and produces drafts: its `host` holds every operation that writes nothing (no
// `mutatesAsset`), so a write is always a call of its own, made with an explicit target and
// revision, where the guard can ask a person. Each call a script makes passes the guard on the Code Mode surface, where
// an ask is a deny: the VM never waits on a person. Browser-safe.
import { Effect, Option, Schema } from "effect"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import type { CallTrace } from "../sandbox/policy.ts"
import { Risk } from "./authorize.ts"
import { declare, jsonSchemas, nounNames } from "./declarations.ts"
import type { GuardedOp } from "./execute.ts"
import { codeModeTools } from "./surfaces.ts"
import { opNameOfWire, wireToolName, type AnyOp, type SideEffectProfile } from "./op.ts"
import { untrustedForModel } from "./untrusted.ts"

/** What a script's `host` holds of `ops`: those that write nothing. */
export const scriptable = <O extends Pick<AnyOp, "effects">>(ops: readonly O[]): O[] =>
  ops.filter((op) => !op.effects.mutatesAsset)

const risksOf = (effects: SideEffectProfile): Risk[] => Risk.literals.filter((r) => effects[r])

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** How an operation is called: the tool, the script path, or both. */
const Reach = {
  /** The tool to call, by the name this surface lists it under; absent when only a script reaches it. */
  tool: Schema.optionalKey(Schema.String),
  /** Its path in a code.run script (`host.docs.search`); absent when no script reaches it. */
  script: Schema.optionalKey(Schema.String),
}

const Found = Schema.Struct({
  name: Schema.String,
  ...Reach,
  title: Schema.String,
  description: Schema.String,
  /** The side effects the guard weighs; none for an operation that only reads or computes. */
  effects: Schema.Array(Risk),
})

const Declared = Schema.Struct({
  name: Schema.String,
  ...Reach,
  description: Schema.String,
  effects: Schema.Array(Risk),
  /** The input as a TypeScript type; a capitalised name is in `types` or `documents`. */
  input: Schema.String,
  output: Schema.String,
  example: Schema.optionalKey(Schema.Json),
  inputSchema: Schema.optionalKey(Schema.Json),
  outputSchema: Schema.optionalKey(Schema.Json),
})

const MAX_SCRIPT_BYTES = 64 * 1024

const spell = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "")
const distance = (a: string, b: string) => {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1]
    for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(a[i] !== b[j])))
    row = next
  }
  return row[b.length]
}

/** How far a name asked for is from a real one: the closer of the whole name and its last segment (`narrate` is
 *  nearest `prompt.narrate`). */
const nearness = (asked: string, name: string) =>
  Math.min(distance(spell(asked), spell(name)), distance(spell(asked), spell(name.slice(name.lastIndexOf(".") + 1))))

/** A code.run fault as the caller reads it: what threw, the host calls made before it with how each ended, and the
 *  script's last console lines. */
const faultOf = (e: {
  readonly message: string
  readonly calls: readonly CallTrace[]
  readonly console: readonly string[]
}) => {
  const failed = e.calls.some((c) => c.status === "error")
  return [
    `code.run: ${e.message.trimEnd()}`,
    ...(e.calls.length ? [`calls: ${e.calls.map((c, i) => `${i + 1} ${c.name} ${c.status}`).join(", ")}`] : []),
    ...(failed
      ? [
          "A rejected host call ends the script unless it is caught: wrap the calls that may fail in try/catch to keep the others' results.",
        ]
      : []),
    ...e.console.slice(-20).map((l) => `console: ${l}`),
  ].join("\n")
}

/** The three doors over `ops`: every operation an agent may find (the tools it lists, and those reached only from a
 *  script). */
export const catalogDoors = (ops: readonly AnyOp[], surface: "mcp" | "chat" = "mcp"): GuardedOp<CodeSandbox>[] => {
  const tool = (name: string) => (surface === "chat" ? wireToolName(name) : name)
  // A chat's draft cards follow the calls that create, replace or withdraw them, including after a reload.
  const inScripts = scriptable(ops).filter((op) => surface !== "chat" || (!op.draft && op.name !== "cards.discard"))
  const reach = (op: Pick<AnyOp, "name" | "tier">) => ({
    ...((surface !== "chat" || op.tier === "direct") && { tool: tool(op.name) }),
    ...(inScripts.some((s) => s.name === op.name) && { script: `host.${op.name}` }),
  })
  const reachable = ops.filter((op) => Object.keys(reach(op)).length)
  const found = (op: AnyOp) => ({
    name: op.name,
    ...reach(op),
    title: op.title,
    description: op.description,
    effects: risksOf(op.effects),
  })

  const search: GuardedOp<CodeSandbox> = {
    name: "catalog.search",
    title: "Search the tavern's operations",
    description: `Find the tavern's operations by what they do, best first; an empty query lists them all. Each result says how it is called: \`tool\`, the tool to call; \`script\`, its path inside a ${tool("code.run")} script. Before the first call of one, read its input with ${tool("catalog.inspect")}.`,
    input: Schema.Struct({
      query: Schema.String,
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    }),
    output: Schema.Struct({ results: Schema.Array(Found), total: Schema.Int }),
    effects: {},
    tier: "direct",
    run: (input: { readonly query: string; readonly limit?: number }) =>
      Effect.sync(() => {
        const asked = words(input.query)
        const scored = reachable.map((op, i) => {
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

  // every name inspect answers for: the operations, and these doors themselves (they are tools too)
  const declarable = (): ReadonlyMap<string, GuardedOp<CodeSandbox> | AnyOp> =>
    new Map<string, GuardedOp<CodeSandbox> | AnyOp>([...reachable, search, inspect, run].map((op) => [op.name, op]))
  const nameOf = (asked: string) => {
    const bare = asked.trim().replace(/^host\./, "")
    return bare.includes("_") ? opNameOfWire(bare) : bare
  }

  const inspect: GuardedOp<CodeSandbox> = {
    name: "catalog.inspect",
    title: "Declare operations and types",
    description:
      "Inspect operations by name, tool name or host path for how to call them, TypeScript signatures, examples and shared types. Ask by type name (Card, Storybook, ...) to expand a document listed under documents with all its parts. Unknown names return nearest matches. Set schemas to true for full JSON Schema.",
    input: Schema.Struct({
      names: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
      schemas: Schema.optionalKey(Schema.Boolean),
    }),
    output: Schema.Struct({
      operations: Schema.Array(Declared),
      /** The named types the operations' declarations use, each declared once. */
      types: Schema.optionalKey(Schema.String),
      documents: Schema.optionalKey(Schema.Array(Schema.String)),
      /** With schemas: the definitions their JSON Schemas' `$ref`s point to. */
      $defs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
      unknown: Schema.optionalKey(
        Schema.Array(Schema.Struct({ name: Schema.String, nearest: Schema.Array(Schema.String) })),
      ),
    }),
    effects: {},
    tier: "direct",
    run: (input: { readonly names: readonly string[]; readonly schemas?: boolean }) =>
      Effect.sync(() => {
        const known = declarable()
        const names = [...new Set(input.names.map(nameOf))]
        const requested = names.filter((n) => nounNames.includes(n))
        const picked = names.flatMap((n) => known.get(n) ?? [])
        const unknown = input.names
          .filter((n) => !known.has(nameOf(n)) && !requested.includes(nameOf(n)))
          .map((name) => ({
            name,
            nearest: [...known.keys(), ...nounNames]
              .map((k, i) => ({ k, i, d: nearness(nameOf(name), k) }))
              .sort((a, b) => a.d - b.d || a.i - b.i)
              .slice(0, 3)
              .map(({ k }) => k),
          }))
        const { signatures, types, documents } = declare(picked, requested)
        const json = input.schemas && (picked.length || requested.length) ? jsonSchemas(picked, requested) : undefined
        return {
          operations: picked.map((op, i) => ({
            name: op.name,
            ...reach(op),
            description: op.description,
            effects: risksOf(op.effects),
            input: signatures[i].input,
            output: signatures[i].output,
            ...(op.example !== undefined && { example: op.example as Schema.Json }),
            ...(json && { inputSchema: json.schemas[i].input, outputSchema: json.schemas[i].output }),
          })),
          ...(types && { types }),
          ...(documents.length && { documents }),
          ...(json && Object.keys(json.$defs).length && { $defs: json.$defs }),
          ...(unknown.length && { unknown }),
        }
      }),
  }

  const run: GuardedOp<CodeSandbox> = {
    name: "code.run",
    title: "Run a script against the tavern",
    description: `Run an async JavaScript function body in QuickJS and \`return\` its result. \`host\` holds the operations whose ${tool("catalog.search")} or ${tool("catalog.inspect")} entry has a \`script\` path: \`await host.docs.search({ query: "hat" })\`, many calls in one run. A refused call rejects with an Error whose \`code\` says why (\`rejected\`, \`conflict\`, \`denied\`, ... as a direct call's error) and whose \`message\` says what to do; catch it with try/catch, or the script stops there and the error lists the calls made so far. No network, files or clock; up to 32 host calls in 30 seconds. Writes and calls that need the player's approval are tools of their own, outside \`host\`. Returns the value, console lines and host calls.`,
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
                message: untrustedForModel(faultOf(e)),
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
