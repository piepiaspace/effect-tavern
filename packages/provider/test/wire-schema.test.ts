// What a schema looks like once it is on a wire that reads no `$ref` (json-schema.ts `inlineRefs`, wire-schema.ts): every
// reference unfolded, a recursion cut where it would start again, and nothing about it left to the caller. The same rules
// over random graphs, against Gemini's own, are server/test/wire-schema.test.ts's.
import { describe, expect, it } from "@effect/vitest"
import { jsonSchema } from "ai"
import { Effect, Schema } from "effect"
import { object } from "../src/call.ts"
import { bind, type Connection } from "../src/connection.ts"
import { inlineRefs } from "../src/json-schema.ts"
import { streamStep } from "../src/tool-step.ts"
import type { Format } from "../src/url.ts"
import { wireSchema } from "../src/wire-schema.ts"

const AGAIN = "Repeat the enclosing schema here."

describe("inlineRefs", () => {
  it("puts what a reference names in its place, its siblings over it, from $defs and definitions alike", () => {
    expect(
      inlineRefs({
        type: "object",
        properties: {
          a: { $ref: "#/$defs/Name", description: "who" },
          b: { $ref: "#/definitions/a~1b" },
          c: { type: "array", items: { $ref: "#/$defs/Name" } },
        },
        $defs: { Name: { type: "string", description: "a name" } },
        definitions: { "a/b": { type: "number" } },
      }),
    ).toEqual({
      type: "object",
      properties: {
        a: { type: "string", description: "who" },
        b: { type: "number" },
        c: { type: "array", items: { type: "string", description: "a name" } },
      },
    })
  })

  it("cuts a schema that names itself where it would begin again, by its types", () => {
    expect(
      inlineRefs({
        $ref: "#/$defs/Tree",
        $defs: { Tree: { type: "object", properties: { left: { $ref: "#/$defs/Tree" } }, required: ["left"] } },
      }),
    ).toEqual({
      type: "object",
      properties: { left: { type: "object", description: AGAIN } },
      required: ["left"],
    })
    expect(inlineRefs({ type: "object", properties: { self: { $ref: "#" } } })).toEqual({
      type: "object",
      properties: { self: { type: "object", description: AGAIN } },
    })
  })

  it("cuts a loop through several definitions, a list with its items and a union with each type", () => {
    const loop = {
      $ref: "#/definitions/A",
      definitions: {
        A: { type: "array", minItems: 1, items: { $ref: "#/definitions/B" } },
        B: { anyOf: [{ type: "string" }, { type: "object", properties: { a: { $ref: "#/definitions/A" } } }] },
      },
    }
    expect(inlineRefs(loop)).toEqual({
      type: "array",
      minItems: 1,
      items: {
        anyOf: [
          { type: "string" },
          { type: "object", properties: { a: { type: "array", items: {}, description: AGAIN } } },
        ],
      },
    })
    expect(inlineRefs({ ...loop, $ref: "#/definitions/B" })).toMatchObject({
      anyOf: [
        { type: "string" },
        { properties: { a: { items: { anyOf: [{ type: "string" }, { type: "object" }], description: AGAIN } } } },
      ],
    })
  })

  it("reads a reference to nowhere as no constraint, and leaves a schema without any as it was", () => {
    expect(inlineRefs({ type: "object", properties: { a: { $ref: "#/$defs/None", title: "a" } } })).toEqual({
      type: "object",
      properties: { a: { title: "a" } },
    })
    const plain = { type: "object", properties: { $ref: { type: "string" } }, required: ["$ref"] }
    expect(inlineRefs(plain)).toEqual(plain) // a property may be named `$ref`
  })
})

// ── on the wire ──

type Cond = { readonly not: Cond } | { readonly all: readonly Cond[] } | { readonly event: string }
const Sub = Schema.suspend((): Schema.Codec<Cond> => Cond)
const Cond: Schema.Codec<Cond> = Schema.Union([
  Schema.Struct({ not: Sub }),
  Schema.Struct({ all: Schema.Array(Sub) }),
  Schema.Struct({ event: Schema.String }),
])
const Answer = Schema.Struct({ when: Cond })
const nested = { when: { not: { all: [{ not: { event: "bell" } }, { event: "tide" }] } } }

const connection = (format: Format, structured: "schema" | "tool"): Connection => ({
  id: "vendor",
  format,
  endpoint: { url: "http://vendor.invalid", resolution: "format-default" },
  model: format === "anthropic" ? "claude-opus-5-5" : format === "gemini" ? "gemini-2.5-flash" : "relay-model",
  credential: { type: "api_key", key: "k" },
  capabilities: { structured },
})
/** What a vendor answers `value` as: a tool's arguments where the request carries tools, its text where it does not. */
const vendor = (format: Format, value: unknown) => {
  const bodies: any[] = []
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string)
    bodies.push(body)
    const text = JSON.stringify(value)
    if (format === "gemini") {
      const name = body.tools?.[0]?.functionDeclarations?.[0]?.name
      const parts = name ? [{ functionCall: { name, args: value } }] : [{ text }]
      return Response.json({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] })
    }
    if (format === "anthropic") {
      const content = body.tools?.length
        ? [{ type: "tool_use", id: "t", name: body.tools[0].name, input: value }]
        : [{ type: "text", text }]
      const usage = { input_tokens: 1, output_tokens: 1 }
      return Response.json({
        type: "message",
        id: "m",
        model: "m",
        role: "assistant",
        content,
        stop_reason: "end_turn",
        usage,
      })
    }
    const name = body.tools?.[0]?.function?.name
    const message = name
      ? {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "t", type: "function", function: { name, arguments: text } }],
        }
      : { role: "assistant", content: text }
    return Response.json({ id: "c", created: 0, model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] })
  }
  return { bodies, fetch }
}

const messages = [{ role: "user" as const, content: "When?" }]

for (const format of ["gemini", "openai-compatible", "anthropic"] as const)
  for (const structured of ["schema", "tool"] as const)
    it.effect(`a recursive answer on ${format} as a ${structured} decodes with the caller's own schema`, () =>
      Effect.gen(function* () {
        const { bodies, fetch } = vendor(format, nested)
        const model = bind(connection(format, structured), { fetch })
        const { value } = yield* object(model, Answer, messages, { name: "answer" })
        expect(value).toEqual(nested)
        const sent = JSON.stringify(bodies[0])
        expect(sent.includes('"$ref"')).toBe(format === "anthropic") // Claude reads them
        expect(sent).toContain('"not"')
      }),
    )

it.effect("a step's tools go out lowered, and the caller's declaration is not touched", () =>
  Effect.gen(function* () {
    const own = Schema.toStandardJSONSchemaV1(Answer)["~standard"].jsonSchema.input({ target: "draft-07" })
    const before = structuredClone(own)
    const bodies: any[] = []
    const model = bind(connection("gemini", "schema"), {
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(init?.body as string))
        const parts = [{ functionCall: { name: "holds", args: nested } }]
        const chunk = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }
        return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      },
    })
    const step = yield* streamStep(
      {
        model,
        step: 0,
        messages,
        tools: { holds: { description: "h", inputSchema: jsonSchema(own) } as never },
        call: {},
      },
      () => {},
      new AbortController().signal,
    )
    expect(step.toolCalls[0]?.input).toEqual(nested)
    const [declared] = bodies[0].tools[0].functionDeclarations
    expect(JSON.stringify(declared)).not.toContain("$ref")
    expect(own).toEqual(before)
    expect(wireSchema("gemini", own)).toBe(wireSchema("gemini", own)) // one lowering a schema, whoever asks
    expect(wireSchema("anthropic", own)).toBe(own)
  }),
)
