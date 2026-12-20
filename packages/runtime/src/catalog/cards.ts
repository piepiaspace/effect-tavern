// The workshop's operations over cards: a card checked whole by the gate the shelf itself uses (author.ts
// `validateCard`: schema, rules, initial world, the card's code in the sandbox, lint), with a line for what that gate
// does not run, and the narrate request a new story of a shelved card, or of a draft, would send first, as the host's
// Prompt Tree previews it (its routing's model, hat and wire), for a model drafting or debugging a card in a conversation.
import { Effect, Option, Schema } from "effect"
import { validateCard } from "../author.ts"
import type { Card } from "../card.ts"
import { CardId } from "../ids.ts"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import { defineOp, shelfPort, type OpContext } from "./op.ts"
import { DraftId, readDraft } from "./shelved-world.ts"
import { PackUnder, PersonaUnder, RequestSize, requestSize } from "../preview-under.ts"

/** A diagnostic of the card gate as the catalog answers it; `info` says what the gate did not look at. */
export const Diagnostic = Schema.Struct({
  rule: Schema.String,
  level: Schema.Literals(["error", "warn", "info"]),
  path: Schema.String,
  message: Schema.String,
  hint: Schema.optionalKey(Schema.String),
})
type Diagnostic = typeof Diagnostic.Type

/** The gate's answer: ok while no diagnostic is an error. */
export const verdict = (diagnostics: readonly Diagnostic[]) => {
  const errors = diagnostics.filter((d) => d.level === "error").length
  const warnings = diagnostics.filter((d) => d.level === "warn").length
  return { ok: errors === 0, errors, warnings, diagnostics: [...diagnostics] }
}

/** What the gate reads of a card's views is their declaration and their scripts' syntax: a page never draws here and
 *  no type is checked, which `ok` alone does not say. */
export const unchecked = (card: Card | undefined): Diagnostic[] =>
  card?.views?.length
    ? [
        {
          rule: "views-not-run",
          level: "info",
          path: "views",
          message:
            "the views were read as declared and their scripts parsed, never run: no page drew and no type was checked, so ok says nothing of how they draw; they draw only in a story",
        },
      ]
    : []

export const cardsValidateOp = /* @__PURE__ */ defineOp({
  name: "cards.validate",
  title: "Validate a card",
  description:
    "Check a whole card as the shelf would before installing it: its schema, its rules, its initial world, its code (run in the sandbox), and the lint. Pass the card as a JSON object with the same fields its YAML has, id included: a card without one is refused. Returns every diagnostic with its path, and an info line for what the check did not run; a card with no error-level diagnostic installs. Fix and validate again until it does.",
  input: Schema.Struct({ card: Schema.Record(Schema.String, Schema.Json) }),
  output: Schema.Struct({
    ok: Schema.Boolean,
    errors: Schema.Int,
    warnings: Schema.Int,
    diagnostics: Schema.Array(Diagnostic),
  }),
  effects: {},
  tier: "direct",
  run: ({ card }) =>
    Effect.map(Effect.serviceOption(CodeSandbox), (sandbox) => {
      const checked = validateCard(
        card,
        Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined,
      )
      return verdict([...checked.diagnostics, ...unchecked(checked.card)])
    }),
})

const Narrator = Schema.Struct({
  /** Where the routing found the model: the narrate stage's own pair, the default, the environment's, or none. */
  routing: Schema.Literals(["stage", "default", "env", "none"]),
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  format: Schema.optionalKey(Schema.String),
  hat: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
  deliver: Schema.Literals(["text", "tool"]),
  toolChoice: Schema.optionalKey(Schema.String),
})

/** What a preview is of: a shelved card by its id, or a draft's card as drafted, under the rows its card's id has. */
const previewed = (ctx: OpContext, card: CardId | undefined, draft: string | undefined) =>
  Effect.gen(function* () {
    if ((card === undefined) === (draft === undefined))
      return yield* new CapabilityError({
        capability: "prompt",
        code: "rejected",
        message: "prompt.preview: name a card on the shelf or a draft: one of the two",
      })
    if (card !== undefined) return { id: card, candidate: undefined }
    const drafted = yield* readDraft("prompt.preview", ctx, draft!)
    return { id: CardId.make(drafted.draft.card), candidate: drafted.card as Schema.Json }
  })

export const promptPreviewOp = /* @__PURE__ */ defineOp({
  name: "prompt.preview",
  title: "Preview a card's prompt",
  description:
    "The narrate request a new story of a shelved card would send on its first turn, as the Prompt Tree shows it: after the card's first opening (or the one named), under the pack and persona a new story of it takes (the player's pick for this card, else their default), on the narrate model the routing names, in the hat that model wears and over its wire. Returns what it was compiled under (narrator; pack and persona, each with where it came from, or none and why), its size (tokens as the harness estimates them; the player's ceiling bounds only the recent transcript, at a first turn the opening alone, not the card or the rest of the request), the messages as they go out, the delivery tool when the hat delivers by tool (under wrap, its description carries the context), what the card left out and why, a refusal the wire would make, and diagnostics. No model is asked, so no lookup picks lore here. Name the card on the shelf by its id, or a draft by its own id (it is previewed as drafted, under the settings its card's id has); give the player's line to see it in place.",
  input: Schema.Struct({
    card: Schema.optionalKey(CardId),
    draft: Schema.optionalKey(DraftId),
    input: Schema.optionalKey(Schema.String),
    /** The opening the story starts from, by its index among the card's greetings. */
    opening: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  output: Schema.Struct({
    card: Schema.String,
    narrator: Narrator,
    pack: PackUnder,
    persona: PersonaUnder,
    size: RequestSize,
    messages: Schema.Array(Schema.Json),
    tool: Schema.optionalKey(Schema.Struct({ name: Schema.String, description: Schema.String, param: Schema.String })),
    omitted: Schema.Array(Schema.Json),
    wireError: Schema.optionalKey(Schema.Json),
    diagnostics: Schema.Array(Schema.Struct({ level: Schema.String, code: Schema.String, message: Schema.String })),
  }),
  effects: {},
  tier: "direct",
  run: ({ card, draft, input, opening }, ctx) =>
    Effect.gen(function* () {
      const shelf = yield* shelfPort("prompt.preview", ctx)
      const { id, candidate } = yield* previewed(ctx, card, draft)
      const preview = yield* shelf.preview({
        card: id,
        ...(candidate !== undefined && { candidate }),
        input: input ?? "",
        ...(opening !== undefined && { opening }),
      })
      if (!preview || preview.facet !== "card")
        return yield* new CapabilityError({
          capability: "prompt",
          code: "rejected",
          message: `prompt.preview: no card ${id} is on the shelf: cards.list names the cards there`,
        })
      if (opening !== undefined && preview.opening.greetingIndex !== opening)
        return yield* new CapabilityError({
          capability: "prompt",
          code: "rejected",
          message: `prompt.preview: card ${id} has ${preview.opening.greetings.length} openings: name one from 0`,
        })
      const c = preview.connection
      const narrator: typeof Narrator.Type = {
        routing: c.routingSource ?? "none",
        ...(c.providerId !== undefined && { provider: c.providerId }),
        ...(c.modelId !== undefined && { model: c.modelId }),
        ...(c.format !== undefined && { format: c.format }),
        ...(c.hatId !== undefined && { hat: { id: c.hatId, name: c.hatName ?? c.hatId } }),
        deliver: c.deliver ?? "text",
        ...(c.toolChoice !== undefined && { toolChoice: c.toolChoice }),
      }
      const diagnostics: { level: string; code: string; message: string }[] = preview.diagnostics.map(
        ({ level, code, message }) => ({ level, code, message }),
      )
      if (narrator.routing === "none")
        diagnostics.unshift({
          level: "error",
          code: "no_model",
          message: "no model is routed for narrate, so a turn would not run: these messages go out under no wire",
        })
      if (preview.upstream.lookup.status === "skipped_in_preview")
        diagnostics.push({
          level: "info",
          code: "lookup_not_run",
          message: "a turn's lookup model may add lore the player's line calls for; none was asked here",
        })
      const messages = preview.wiredMessages ?? preview.messages
      return {
        card: id,
        narrator,
        ...preview.under,
        size: requestSize(messages, c.tool, preview.opening.window),
        messages: [...messages] as Schema.Json[],
        ...(c.tool && { tool: { name: c.tool.name, description: c.tool.description, param: c.tool.param } }),
        omitted: [...preview.omitted] as unknown as Schema.Json[],
        ...(preview.wireError && { wireError: preview.wireError as unknown as Schema.Json }),
        diagnostics,
      }
    }),
})
