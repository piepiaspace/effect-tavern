// Level 2, an outside app's own role: plain data it could keep in a file, asked in prose and in JSON, with a tool that
// reads the app's catalog. The same role through the Effect face, for an app written in Effect.
import type { ModelSpec } from "@effect-tavern/sdk"
import {
  agentTool,
  compileAgentPrompt,
  runAgent,
  streamAgent,
  type AgentDefinition,
  type AgentFrame,
  type AgentRunOutput,
} from "@effect-tavern/sdk/agent"
import {
  agentTool as effectTool,
  runAgent as runAgentEffect,
  streamAgent as streamAgentEffect,
} from "@effect-tavern/sdk/agent/effect"
import type { CapabilityError } from "@effect-tavern/sdk"
import { Effect, Schema, type Stream } from "effect"

const work = { packs: [], cadence: "oneshot" as const, budget: {} }
export const librarian = {
  id: "library:librarian",
  name: "Librarian",
  description: "Finds a book and says why.",
  capabilities: [],
  knowledge: [],
  works: {
    suggest: {
      ...work,
      prompt: {
        parts: [
          { kind: "literal", role: "system", zone: "static", text: "You know every shelf of this library." },
          { kind: "additions" },
          { kind: "input", slot: "wish" },
        ],
      },
      completion: { kind: "prose" },
    },
    pick: {
      ...work,
      prompt: { parts: [{ kind: "input", slot: "wish" }] },
      completion: { kind: "json", exploration: { maxSteps: 4 } },
    },
  },
} satisfies AgentDefinition

interface Book {
  readonly id: string
  readonly title: string
}

/** What the role would be sent, for a page that shows it. */
export const documentFor = (wish: string) =>
  compileAgentPrompt({ agent: librarian, work: "suggest", materials: { wish } }).messages

/** The suggestion as it is written. */
export async function* suggest(wish: string, model: ModelSpec) {
  for await (const frame of streamAgent({ agent: librarian, work: "suggest", materials: { wish }, model }))
    if (frame.kind === "delta" && frame.part.type === "text-delta") yield frame.part.text
}

const outputSchema = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
  additionalProperties: false,
}

/** One book of the shelf: an answer naming none is sent back to be put right. */
export const pick = async (wish: string, shelf: readonly Book[], model: ModelSpec): Promise<Book> => {
  const out = await runAgent({
    agent: librarian,
    work: "pick",
    materials: { wish },
    outputSchema,
    tools: {
      search: agentTool({
        description: "Books whose title holds a word.",
        input: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
        execute: ({ word }) => shelf.filter((b) => typeof word === "string" && b.title.includes(word)),
      }),
    },
    validate: (value) => {
      const book = shelf.find((b) => b.id === (value as { id: string }).id)
      return book ? { ok: true, value: book } : { ok: false, message: "no such book: search the shelf first" }
    },
    model,
  })
  if (out.kind !== "json") throw new Error("a pick is JSON")
  return out.value
}

/** The same shelf behind an Effect of the app's own. */
export const pickEffect = (wish: string, search: (word: string) => Effect.Effect<readonly Book[]>, model: ModelSpec) =>
  runAgentEffect({
    agent: librarian,
    work: "pick",
    materials: { wish },
    outputSchema,
    tools: {
      search: effectTool({
        description: "Books whose title holds a word.",
        input: Schema.Struct({ word: Schema.String }),
        execute: ({ word }) => search(word),
      }),
    },
    model,
  }).pipe(Effect.map((out) => (out.kind === "json" ? out.value : null)))

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const same = <A, B>(holds: Same<A, B>) => holds

/** What the calls are typed as; checked, never run. An answer is JSON until a check says what it is. */
export const typed = (model: ModelSpec) => {
  const asking = { agent: librarian, work: "pick", materials: { wish: "x" }, outputSchema, model }
  const validate = (value: Schema.Json) => ({
    ok: true as const,
    value: { id: JSON.stringify(value), title: "" } as Book,
  })
  const { signal } = new AbortController()

  const plain = runAgent({ ...asking, signal })
  same<typeof plain, Promise<AgentRunOutput<Schema.Json>>>(true)
  const checked = runAgent({ ...asking, validate, signal })
  same<typeof checked, Promise<AgentRunOutput<Book>>>(true)
  const frames = streamAgent({ ...asking, signal })
  same<typeof frames, AsyncIterable<AgentFrame<Schema.Json>>>(true)
  const checkedFrames = streamAgent({ ...asking, validate, signal })
  same<typeof checkedFrames, AsyncIterable<AgentFrame<Book>>>(true)
  const effect = runAgentEffect(asking)
  same<typeof effect, Effect.Effect<AgentRunOutput<Schema.Json>, CapabilityError>>(true)
  const checkedEffect = runAgentEffect({ ...asking, validate })
  same<typeof checkedEffect, Effect.Effect<AgentRunOutput<Book>, CapabilityError>>(true)
  const stream = streamAgentEffect(asking)
  same<typeof stream, Stream.Stream<AgentFrame<Schema.Json>, CapabilityError>>(true)
  const checkedStream = streamAgentEffect({ ...asking, validate })
  same<typeof checkedStream, Stream.Stream<AgentFrame<Book>, CapabilityError>>(true)

  // @ts-expect-error a type with no check to stand behind it
  void runAgent<Book>(asking)
  // @ts-expect-error
  void streamAgent<Book>(asking)
  // @ts-expect-error
  void runAgentEffect<Book>(asking)
  // @ts-expect-error
  void streamAgentEffect<Book>(asking)
  // @ts-expect-error a check that only says so
  void runAgent<Book>({ ...asking, validate: (value) => ({ ok: true, value }) })

  agentTool({
    description: "By JSON Schema: a checked object, its fields JSON.",
    input: { type: "object", properties: { word: { type: "string" } } },
    execute: (input) => same<typeof input, Readonly<Record<string, Schema.Json>>>(true),
  })
  agentTool({
    description: "By Effect Schema: its own type.",
    input: Schema.Struct({ word: Schema.String }),
    execute: (input) => same<typeof input, { readonly word: string }>(true),
  })
  agentTool({
    description: "A field's type is the Effect Schema's to say.",
    input: { type: "object", properties: { word: { type: "string" } } },
    // @ts-expect-error
    execute: ({ word }: { word: string }) => word,
  })
}
