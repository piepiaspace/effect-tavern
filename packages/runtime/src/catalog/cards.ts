// The workshop's operations over cards: a card checked whole by the gate the shelf itself uses (author.ts
// `validateCard`: schema, rules, initial world, the card's code in the sandbox, lint), and the narrate document a
// shelved card would send for a line, for a model drafting or debugging a card in a conversation.
import { Effect, Option, Schema } from "effect"
import { validateCard } from "../author.ts"
import { CardId } from "../ids.ts"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import { narrateDocument } from "../capabilities/prompt.ts"
import { defineOp } from "./op.ts"

const Diagnostic = Schema.Struct({
  rule: Schema.String,
  level: Schema.Literals(["error", "warn"]),
  path: Schema.String,
  message: Schema.String,
  hint: Schema.optionalKey(Schema.String),
})

export const cardsValidateOp = /* @__PURE__ */ defineOp({
  name: "cards.validate",
  title: "Validate a card",
  description:
    "Check a whole card as the shelf would before installing it: its schema, its rules, its initial world, its code (run in the sandbox), and the lint. Pass the card as a JSON object with the same fields its YAML has. Returns every diagnostic with its path; a card with no error-level diagnostic installs. Fix and validate again until it does.",
  input: Schema.Struct({ card: Schema.Record(Schema.String, Schema.Json) }),
  output: Schema.Struct({
    ok: Schema.Boolean,
    errors: Schema.Int,
    warnings: Schema.Int,
    diagnostics: Schema.Array(Diagnostic),
  }),
  effects: {},
  tier: "direct",
  group: "workshop",
  run: ({ card }) =>
    Effect.map(Effect.serviceOption(CodeSandbox), (sandbox) => {
      const { diagnostics } = validateCard(
        card,
        Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined,
      )
      const errors = diagnostics.filter((d) => d.level === "error").length
      return { ok: errors === 0, errors, warnings: diagnostics.length - errors, diagnostics }
    }),
})

export const promptPreviewOp = /* @__PURE__ */ defineOp({
  name: "prompt.preview",
  title: "Preview a card's prompt",
  description:
    "The narrate request a card on the shelf would send for its first turn, under the player's pack and persona for it: the messages as they reach the wire, what the card left out and why, and a refusal the wire would make. No model is asked. Name the card by its id; give the player's line to see it in place.",
  input: Schema.Struct({ card: CardId, input: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({
    card: Schema.String,
    messages: Schema.Array(Schema.Json),
    omitted: Schema.Array(Schema.Json),
    wireError: Schema.optionalKey(Schema.Json),
  }),
  effects: {},
  tier: "direct",
  group: "workshop",
  run: ({ card: id, input }, ctx) =>
    Effect.gen(function* () {
      const cards = ctx.ports.cards
      if (!cards)
        return yield* new CapabilityError({
          capability: "prompt",
          code: "unavailable",
          message: "prompt.preview: this host lends no shelf",
        })
      const shelved = yield* cards.read(id)
      if (!shelved)
        return yield* new CapabilityError({
          capability: "prompt",
          code: "rejected",
          message: `prompt.preview: no card ${id}`,
        })
      const doc = yield* narrateDocument({ card: shelved.card, rows: shelved.rows, input: { text: input ?? "" } })
      return {
        card: id,
        messages: doc.wiredMessages,
        omitted: doc.omitted,
        ...(doc.wireError && { wireError: doc.wireError }),
      }
    }),
})
