// Level 2, an outside app's own role: plain data it could keep in a file, asked in prose and in JSON, with a tool that
// reads the app's catalog. The same role through the Effect face, for an app written in Effect.
import type { ModelSpec } from "@effect-tavern/sdk"
import { agentTool, compileAgentPrompt, runAgent, streamAgent, type AgentDefinition } from "@effect-tavern/sdk/agent"
import { agentTool as effectTool, runAgent as runAgentEffect } from "@effect-tavern/sdk/agent/effect"
import { Effect, Schema } from "effect"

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
        execute: ({ word }: { word: string }) => shelf.filter((b) => b.title.includes(word)),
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
