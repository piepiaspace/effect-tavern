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

const prompts = {
  compile:
    "Compile the card's state (a JSON Schema and its initial value), its ending condition, its theaters' wiring and its bindings from selected prose and intent; a theater's text is the author's and stays empty, and slots are created only when explicitly requested. `views` names the theaters each view consumes: renaming or dropping one leaves that view empty.",
  sort: "Place whole paragraph indices at lore.<new-id>.text, fiction.<new-id>, greetings[n], or lore.<id>.layers[n]; append only and combine paragraphs in source order.",
  review: "Report consistency warnings at existing card paths.",
}
/** `model`: what the author stage runs on, read at each request; `hatOf`: the hat it names, whose `review.head` stands
 *  after the operation's own instruction, filled from the card's names. */
export const author = (
  model: () => Model,
  hatOf: (id: string) => Hat | undefined,
  options?: { readonly preparePure?: (source: string) => PureInvoker },
) => {
  const ask = async <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
    schema: S,
    operation: keyof typeof prompts,
    card: Card,
    input: unknown,
  ) => {
    const M = model()
    const hat = M.hat === undefined ? undefined : hatOf(M.hat)
    const result = await Effect.runPromise(
      object(M, schema, [
        {
          role: "system",
          content: prompts[operation],
        },
        ...(hat ? hatSlotMessages(prepareHat(hat, resolve(card, {}).names).hat.review?.head, "head") : []),
        { role: "user", content: JSON.stringify(input) },
      ]),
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
