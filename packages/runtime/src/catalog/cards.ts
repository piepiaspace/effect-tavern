// The workshop's operations over cards: a card checked whole by the gate the shelf itself uses (author.ts
// `validateCard`: schema, rules, initial world, the card's code in the sandbox, lint), with a line for what that gate
// does not run, and the narrate request at an opening or simulated scene, as the host's
// Prompt Tree previews it (its routing's model, hat and wire), for a model drafting or debugging a card in a conversation.
import { Effect, Option, Schema } from "effect"
import { validateCard } from "../author.ts"
import type { Card } from "../card.ts"
import { CardId } from "../ids.ts"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import { defineOp, shelfPort, type OpContext } from "./op.ts"
import { DraftId, readDraft } from "./shelved-world.ts"
import { PreviewScene } from "../preview-request.ts"
import { PackUnder, PersonaUnder, RequestSize, requestSize } from "../preview-under.ts"
import { policy } from "../lore.ts"
import { compileState } from "../state.ts"
import { unroll } from "../unroll.ts"
import { ObjectId } from "../ids.ts"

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
export const unchecked = (card: Card | undefined): Diagnostic[] => {
  if (!card) return []
  const diagnostics: Diagnostic[] = []
  if (card.views?.length)
    diagnostics.push({
      rule: "views-not-run",
      level: "info",
      path: "views",
      message:
        "the views were read as declared and their scripts parsed, never run: no page drew and no type was checked, so ok says nothing of how they draw; they draw only in a story",
    })
  const onDemand = card.lore.filter((entry) => {
    const p = policy("card", entry)
    return entry.enabled !== false && p.activation === "on_demand" && p.access.model
  })
  if (onDemand.length)
    diagnostics.push({
      rule: "lookup-not-run",
      level: "info",
      path: "lore",
      message:
        "static validation checked on-demand lore structure, but did not run the model-driven lookup that selects entries on a live turn",
    })
  const writableState =
    card.state &&
    compileState(card.state, false)
      .listFields()
      .some((field) => !!field.annotations.prompt)
  if (writableState)
    diagnostics.push({
      rule: "record-not-run",
      level: "info",
      path: "state",
      message:
        "static validation checked state schema and initial values, but did not run model-driven record extraction against prose",
    })
  return diagnostics
}

export const moduleContracts = (card: Card | undefined): string[] => {
  if (!card) return []
  const out: string[] = []
  if (
    card.lore.some((e) => {
      const p = policy("card", e)
      return e.enabled !== false && p.activation === "on_demand" && p.access.model
    })
  )
    out.push(
      "on-demand lore: summary describes retrievable knowledge; judge is a yes/no relevance question, and the DecisionModel sees title plus summary.",
    )
  if (
    card.state &&
    compileState(card.state, false)
      .listFields()
      .some((f) => !!f.annotations.prompt)
  )
    out.push("state x-prompt: explicitly preserve the current value when the turn does not mention a change.")
  if (card.greetings.some((g) => "patches" in g && !!g.patches?.length))
    out.push("greetings.patches: patches apply to the initial state before the opening turn.")
  if (card.theaters?.length)
    out.push(
      'theaters: produce post-turn side outputs and never mutate world state; use surface "composer" for action suggestions, while the default surface is side prose.',
    )
  return out
}

export const LogicExports = Schema.Array(Schema.Literals(["normalize", "derive", "act"]))

const UnrolledBlock = Schema.Struct({
  kind: Schema.String,
  heading: Schema.String,
  text: Schema.optionalKey(Schema.String),
  sourcePath: Schema.String,
  chars: Schema.Int,
  bytes: Schema.Int,
  entry: Schema.optionalKey(Schema.Json),
})
const UnrolledTrigger = Schema.Struct({
  name: Schema.String,
  order: Schema.Number,
  keys: Schema.Array(Schema.String),
  secondary: Schema.Array(Schema.String),
  logic: Schema.optionalKey(Schema.String),
})
const UnrolledCard = Schema.Struct({
  name: Schema.String,
  spec: Schema.String,
  blocks: Schema.Array(UnrolledBlock),
  disabled: Schema.Array(UnrolledBlock),
  triggers: Schema.Array(UnrolledTrigger),
  macros: Schema.Array(Schema.String),
  extensions: Schema.Array(Schema.String),
  tags: Schema.Array(Schema.String),
  creatorNotes: Schema.optionalKey(Schema.String),
  creator: Schema.optionalKey(Schema.String),
  characterVersion: Schema.optionalKey(Schema.String),
})

export const cardsUnrollOp = /* @__PURE__ */ defineOp({
  name: "cards.unroll",
  title: "Unroll a SillyTavern card",
  description:
    "Inspect a SillyTavern V2/V3 card's assembled blocks. Omit includeText for a compact outline, or select source paths.",
  input: Schema.Struct({
    card: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    hash: Schema.optionalKey(ObjectId),
    includeText: Schema.optionalKey(Schema.Boolean),
    paths: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  output: UnrolledCard,
  effects: {},
  tier: "direct",
  run: ({ card, hash, includeText, paths }, ctx) =>
    Effect.gen(function* () {
      if ((card === undefined) === (hash === undefined))
        return yield* new CapabilityError({
          capability: "cards",
          code: "rejected",
          message: "cards.unroll: pass exactly one of card or hash",
        })
      let inputCard = card
      if (hash) {
        const body = yield* ctx.ports.attachments
          ? ctx.ports.attachments.read(hash)
          : Effect.fail(
              new CapabilityError({
                capability: "cards",
                code: "unavailable",
                message: "cards.unroll: no conversation attachment scope",
              }),
            )
        if (body === undefined)
          return yield* new CapabilityError({
            capability: "cards",
            code: "rejected",
            message: `cards.unroll: attachment ${hash} is not on this conversation branch`,
          })
        inputCard = JSON.parse(body) as Record<string, Schema.Json>
      }
      return yield* Effect.try({
        try: () => {
          const result = unroll(inputCard!)
          const selected = paths?.length ? new Set(paths) : undefined
          const showText = includeText ?? Boolean(paths?.length)
          const outlineBlock = (b: (typeof result.blocks)[number]) => {
            const { text: _text, ...outline } = b
            return showText ? b : outline
          }
          return {
            ...result,
            blocks: result.blocks.filter((b) => !selected || selected.has(b.sourcePath)).map(outlineBlock),
            disabled: result.disabled.filter((b) => !selected || selected.has(b.sourcePath)).map(outlineBlock),
          }
        },
        catch: (cause) => new CapabilityError({ capability: "cards", code: "rejected", message: String(cause) }),
      })
    }),
})

export const cardsValidateOp = /* @__PURE__ */ defineOp({
  name: "cards.validate",
  title: "Validate a card",
  description:
    "Validate a complete card JSON object including id against shelf requirements, running card logic in the sandbox. Returns diagnostics by path without installing the card.",
  input: Schema.Struct({ card: Schema.Record(Schema.String, Schema.Json) }),
  output: Schema.Struct({
    ok: Schema.Boolean,
    errors: Schema.Int,
    warnings: Schema.Int,
    diagnostics: Schema.Array(Diagnostic),
    contracts: Schema.Array(Schema.String),
    exports: Schema.optionalKey(LogicExports),
  }),
  effects: {},
  tier: "direct",
  run: ({ card }) =>
    Effect.map(Effect.serviceOption(CodeSandbox), (sandbox) => {
      const checked = validateCard(
        card,
        Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined,
      )
      return {
        ...verdict([...checked.diagnostics, ...unchecked(checked.card)]),
        contracts: moduleContracts(checked.card),
        ...(checked.exports && { exports: checked.exports }),
      }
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
    "Compile a shelf card or draft under current routing, hat, pack and persona without lookup or model calls. Choose an opening or supply a scene with state, events and activeKnots from world.act. Inspect wire messages, delivery tool, token estimates, omissions and errors.",
  input: Schema.Struct({
    card: Schema.optionalKey(CardId),
    draft: Schema.optionalKey(DraftId),
    input: Schema.optionalKey(Schema.String),
    scene: Schema.optionalKey(PreviewScene),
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
  run: ({ card, draft, input, opening, scene }, ctx) =>
    Effect.gen(function* () {
      const shelf = yield* shelfPort("prompt.preview", ctx)
      const { id, candidate } = yield* previewed(ctx, card, draft)
      const preview = yield* shelf.preview({
        card: id,
        ...(candidate !== undefined && { candidate }),
        input: input ?? "",
        ...(scene && { scene }),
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
