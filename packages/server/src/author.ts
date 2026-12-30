import { resolveAgents, resolveWork, type ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { roleInvocation } from "@effect-tavern/runtime/src/story-agents.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import { readInput } from "./request-input.ts"
import { InvalidRequest } from "./errors.ts"
// Stateless host operations: candidates are returned to the author, never installed here.
import { object, type Model } from "@effect-tavern/provider"
import { CompilePayload, ReviewPayload, SortPayload } from "@effect-tavern/runtime/src/api.ts"
import { type Card, decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import { prepareHat } from "@effect-tavern/runtime/src/capabilities/prompt-parts.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { hatSlotMessages } from "@effect-tavern/runtime/src/hat-messages.ts"
import { resolve } from "@effect-tavern/runtime/src/layer.ts"
import { layOut, textMessage } from "@effect-tavern/runtime/src/prompt-layout.ts"
import {
  mechanical,
  applyCompile,
  applySort,
  CompileOutput,
  SortOutput,
  ReviewOutput,
} from "@effect-tavern/runtime/src/workshop.ts"
import { selectedText, cardPaths } from "@effect-tavern/runtime/src/paths.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import { Effect, Schema } from "effect"

/** `model`: what a work of the role runs on, read at each request; `hatOf`: the Hat it wears, whose `review.head` stands
 *  after the operation's own instruction, filled from the card's names. */
export const author = (
  model: (role: ResolvedAgent, work: string) => Model,
  hatOf: (id: string) => Hat | undefined,
  options?: { readonly preparePure?: (source: string) => PureInvoker },
  role: () => ResolvedAgent = () => resolveAgents({})["builtin:author"],
) => {
  const ask = async <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
    schema: S,
    operation: "compile" | "sort" | "review",
    card: Card,
    input: unknown,
  ) => {
    const by = role()
    const { hat } = resolveWork(by, operation).settings
    const { invocation, resolved } = roleInvocation(by, operation, model(by, operation), {
      hat: hat === undefined ? undefined : hatOf(hat),
      pages: PAGES,
    })
    const { messages } = layOut(invocation.layout, {
      base: (text = "") => [
        textMessage(
          { role: "system", content: text },
          "head",
          "lead",
          { kind: "harness", builtIn: true, path: `harness.author.${operation}`, label: operation },
          "lead",
        ),
      ],
      "hat.review.head": () =>
        invocation.hat
          ? hatSlotMessages(prepareHat(invocation.hat, resolve(card, {}).names).hat.review?.head, "head").map(
              (message) => ({ message, zone: "head", subzone: "hat-head" }),
            )
          : [],
      payload: () => [
        textMessage(
          { role: "user", content: JSON.stringify(input) },
          "input",
          "input",
          { kind: "runtime", label: "payload" },
          "input",
        ),
      ],
    })
    const result = await Effect.runPromise(
      invocation.run(object(resolved, schema, messages, { ...invocation.call, name: operation })),
    )
    return Schema.decodeUnknownSync(schema)(result.value)
  }
  return {
    compile: async (value: unknown) => {
      const input = readInput(Schema.decodeUnknownSync(CompilePayload), value)
      const card = decodeCard(input.card)
      if (!input.select.length || !input.intent.trim())
        throw new InvalidRequest({ message: "compile requires selected prose and intent" })
      const selected = input.select.map((path) => {
        const text = selectedText(card, path)
        if (text === undefined) throw new InvalidRequest({ message: "invalid selection " + path })
        return { path, text }
      })
      const prompt = { card: mechanical(card), selected, intent: input.intent }
      let output = await ask(CompileOutput, "compile", card, prompt)
      let candidate = applyCompile(card, output)
      let diagnostics = validateCard(candidate, options).diagnostics
      const repair = diagnostics.filter((d) => d.level === "error" && d.rule !== "empty-text")
      if (repair.length) {
        output = await ask(CompileOutput, "compile", card, { ...prompt, previous: output, diagnostics: repair })
        candidate = applyCompile(card, output)
        diagnostics = validateCard(candidate, options).diagnostics
      }
      return { candidate, diagnostics }
    },
    sort: async (value: unknown) => {
      const input = readInput(Schema.decodeUnknownSync(SortPayload), value)
      const card = decodeCard(input.card)
      const paragraphs =
        input.paragraphs ?? input.source.split(/\r?\n[\t ]*\r?\n(?:[\t ]*\r?\n)*/).filter((p) => p.trim())
      const placements = await ask(SortOutput, "sort", card, {
        card: mechanical(card),
        paragraphs,
      })
      return { candidate: applySort(card, paragraphs, placements), placements }
    },
    review: async (value: unknown) => {
      const { card } = readInput(Schema.decodeUnknownSync(ReviewPayload), value)
      const paths = cardPaths(card)
      const diagnostics = await ask(ReviewOutput, "review", card, { card })
      return { diagnostics: diagnostics.filter((d) => paths.has(d.path)) }
    },
  }
}
export type Author = ReturnType<typeof author>
