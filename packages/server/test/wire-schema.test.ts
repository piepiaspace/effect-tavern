// The provider's lowering (provider/src/wire-schema.ts) held to Gemini's rule on `$ref` as wire-contract.ts tells it: over
// random graphs of definitions, alone and after the openai-compatible rewrite, and over the two schemas of ours that
// recurse, a conversation's `world_holds` and the workshop's `CompileOutput`, as they really leave for Gemini.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { object } from "@effect-tavern/provider"
import { requireAllProperties } from "@effect-tavern/provider/src/compat-schema.ts"
import { bind } from "@effect-tavern/provider/src/connection.ts"
import { inlineRefs } from "@effect-tavern/provider/src/json-schema.ts"
import { streamStep } from "@effect-tavern/provider/src/tool-step.ts"
import { wireSchema } from "@effect-tavern/provider/src/wire-schema.ts"
import { chatBodies } from "@effect-tavern/runtime/src/attachment-cas.ts"
import { ops } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { jsonSchemaOf, toolInputSchema } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import { chatAgentTools } from "@effect-tavern/runtime/src/chat-agent-tools.ts"
import { CompileOutput } from "@effect-tavern/runtime/src/workshop.ts"
import { Arbitrary, Effect, Schema } from "effect"
import { refLoops, violations } from "./wire-contract.ts"

type Json = Record<string, unknown>
const upTo = (maximum: number) => Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })))
const runs = { arbitrary: { runs: 500 } }

/** A graph of schemas read off `genes`, each number one choice; past the last, every choice is the plainest one, so a
 *  graph always ends and a shorter list is a simpler graph. */
const graph = (genes: readonly number[]): Json => {
  let at = 0
  const pick = (n: number) => (genes[at++] ?? 0) % n
  const names = ["A", "b/c", "~d", "节 4"]
    .slice(0, 1 + pick(4))
    .map((name) => ({ name, in: ["$defs", "definitions"][pick(2)] }))
  const ref = () => {
    const to = names[pick(names.length + 1)]
    return { $ref: to ? `#/${to.in}/${to.name.replace(/~/g, "~0").replace(/\//g, "~1")}` : "#" }
  }
  const several = (depth: number) => Array.from({ length: 1 + pick(3) }, () => node(depth + 1))
  const node = (depth: number): Json => {
    switch (depth > 5 ? 0 : pick(11)) {
      case 1:
      case 2:
        return ref()
      case 3:
        return { ...ref(), description: "beside" }
      case 4:
      case 5: {
        const properties = Object.fromEntries(several(depth).map((child, i) => [`p${i}`, child]))
        return { type: "object", properties, required: Object.keys(properties).filter(() => pick(3) > 0) }
      }
      case 6:
        return { type: "array", items: node(depth + 1), ...(pick(2) && { minItems: 1 }) }
      case 7:
        return { [["anyOf", "oneOf", "allOf"][pick(3)]]: several(depth) }
      case 8:
        return { not: node(depth + 1) }
      case 9:
        return { type: "array", [["prefixItems", "items"][pick(2)]]: several(depth), minItems: 1 }
      case 10:
        return { type: "object", additionalProperties: node(depth + 1), description: "a map" }
      default:
        return [{ type: "string" }, { type: ["integer", "null"] }, { const: 1 }][pick(3)]
    }
  }
  const root = node(0)
  for (const { name, in: where } of names) root[where] = { ...(root[where] as Json | undefined), [name]: node(1) }
  return root
}

/** Every key of a schema, a property's name aside. */
const keywords = (node: unknown, names = false): string[] =>
  Array.isArray(node)
    ? node.flatMap((n) => keywords(n))
    : typeof node === "object" && node !== null
      ? Object.entries(node).flatMap(([key, v]) => [...(names ? [] : [key]), ...keywords(v, key === "properties")])
      : []

it.prop(
  "any graph of references comes out with none, its loops cut, and Gemini takes it; so it does after the strict rewrite",
  { genes: Arbitrary.array(upTo(9999), { minLength: 1, maxLength: 60 }) },
  ({ genes }) => {
    const schema = graph(genes)
    const before = structuredClone(schema)
    for (const from of [schema, requireAllProperties(schema)]) {
      const sent = inlineRefs(from)
      for (const key of ["$ref", "$defs", "definitions"]) assert.ok(!keywords(sent).includes(key), key)
      assert.deepEqual(refLoops(sent), [])
      assert.deepEqual(inlineRefs(sent), sent)
      for (const format of ["gemini", "openai-compatible"] as const) assert.deepEqual(wireSchema(format, from), sent)
    }
    assert.deepEqual(schema, before)
  },
  runs,
)

/** One step of a loop, and whether a value has to take it. */
const steps: readonly [(next: Json) => Json, boolean][] = [
  [(next) => ({ type: "object", properties: { next }, required: ["next"] }), true],
  [(next) => ({ anyOf: [{ type: "string" }, next] }), true], // a branch is no way out to Google
  [(next) => ({ oneOf: [next] }), true],
  [(next) => ({ allOf: [next, { description: "and" }] }), true],
  [(next) => ({ type: "array", items: next, minItems: 1 }), true],
  [(next) => ({ type: "array", prefixItems: [next], minItems: 1 }), true],
  [(next) => ({ type: "object", properties: { next } }), false],
  [(next) => ({ type: "object", properties: { next: { ...next, nullable: true } }, required: ["next"] }), false],
  [
    (next) => ({ type: "object", properties: { next: { anyOf: [next, { type: "null" }] } }, required: ["next"] }),
    false,
  ],
  [(next) => ({ type: "array", items: next }), false],
  [(next) => ({ type: "object", additionalProperties: next }), false],
]

it.prop(
  "the wire contract names a loop when every step of it is required, and only then",
  {
    loop: Arbitrary.array(upTo(steps.length - 1), { minLength: 1, maxLength: 5 }),
    lead: Arbitrary.array(upTo(steps.length - 1), { maxLength: 3 }), // the way in, no part of the loop
    old: Schema.Boolean,
  },
  ({ loop, lead, old }) => {
    const where = old ? "definitions" : "$defs"
    const to = (name: string) => ({ $ref: `#/${where}/${name}` })
    const chain = (prefix: string, all: readonly number[], end: Json) =>
      all.map((n, i) => [`${prefix}${i}`, steps[n][0](i + 1 < all.length ? to(`${prefix}${i + 1}`) : end)] as const)
    const schema = {
      type: "object",
      properties: { start: to(lead.length ? "in0" : "l0") },
      required: ["start"],
      [where]: Object.fromEntries([...chain("in", lead, to("l0")), ...chain("l", loop, to("l0"))]),
    }
    const closed = loop.every((n) => steps[n][1])
    assert.equal(refLoops(schema).length > 0, closed, JSON.stringify(schema))
    assert.deepEqual(refLoops(inlineRefs(schema)), [])
    const plain = { ...schema, properties: { start: to("l0") }, [where]: { l0: { type: "string" } } }
    assert.deepEqual(refLoops(plain), [], "a reference alone is no loop")
  },
  runs,
)

// ── ours, on their way to Gemini ──

const when = { not: { all: [{ not: { path: "/a", is: 1 } }, { event: "e" }] } }
/** A Gemini connection whose wire keeps every body and answers `part`. */
const gemini = (part: Json, structured: "schema" | "tool" = "schema") => {
  const bodies: any[] = []
  const model = bind(
    {
      id: "google",
      format: "gemini",
      endpoint: { url: "http://vendor.invalid", resolution: "format-default" },
      credential: { type: "api_key", key: "k" },
      model: "gemini-2.5-flash",
      capabilities: { structured },
    },
    {
      fetch: async (url, init) => {
        bodies.push(JSON.parse(init?.body as string))
        const answer = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] }
        return (url as string).includes("stream")
          ? new Response(`data: ${JSON.stringify(answer)}\n\n`, { headers: { "content-type": "text/event-stream" } })
          : Response.json(answer)
      },
    },
  )
  return { bodies, model }
}
const taken = (body: unknown) => assert.deepEqual(violations({ format: "gemini", body, session: false }), [])

it.effect("a conversation's world_holds reaches Gemini without a loop, and a nested condition is told exactly", () =>
  Effect.gen(function* () {
    const op = ops["world.holds"]
    assert.ok(refLoops(toolInputSchema(op)).length, "its own schema recurses")
    const tools = yield* chatAgentTools({
      foreign: [],
      lease: "lease",
      changes: { announce: () => Effect.void },
      catalog: undefined,
      ops: [op],
      grant: undefined,
      bodies: chatBodies([], new Map(), () => new Map()),
    })
    // not(all(not(a = 1), e)): false only where a is not 1 and e happened
    const cases = [
      [1, ["e"], true],
      [2, ["e"], false],
      [2, [], true],
    ] as const
    yield* Effect.forEach(cases, ([a, events, holds]) =>
      Effect.gen(function* () {
        const { bodies, model } = gemini({
          functionCall: { name: "world_holds", args: { state: { a }, events, when } },
        })
        const signal = new AbortController().signal
        const messages = [{ role: "user" as const, content: "Does it hold?" }]
        const step = yield* streamStep({ model, step: 0, messages, tools: tools as never, call: {} }, () => {}, signal)
        taken(bodies[0])
        const [call] = step.toolCalls
        const run = tools["world_holds"].execute(call.input, {
          step: 0,
          signal,
          toolCallId: call.toolCallId,
          onUpdate: () => {},
          finalizeReserve: false,
        })
        const result = yield* Effect.isEffect(run) ? run : Effect.promise(() => run)
        assert.deepEqual(result, { ok: true, value: { holds } })
      }),
    )
  }),
)

it.effect("the workshop's CompileOutput reaches Gemini without a loop, as an answer and as a tool", () =>
  Effect.gen(function* () {
    assert.ok(refLoops(jsonSchemaOf(CompileOutput)).length, "its own schema recurses")
    const output = { over: when, bindings: [{ to: "fiction.setting.when", when }] }
    yield* Effect.forEach(["schema", "tool"] as const, (structured) =>
      Effect.gen(function* () {
        const part =
          structured === "tool" ? { functionCall: { name: "compile", args: output } } : { text: JSON.stringify(output) }
        const { bodies, model } = gemini(part, structured)
        const { value } = yield* object(model, CompileOutput, [{ role: "user", content: "Compile." }], {
          name: "compile",
        })
        assert.deepEqual(value, output)
        taken(bodies[0])
      }),
    )
  }),
)
