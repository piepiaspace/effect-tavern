// The workshop's operations over cards: a card checked whole by the gate the shelf itself uses (author.ts
// `validateCard`: schema, rules, initial world, the card's code in the sandbox, lint), with a line for what that gate
// does not run, and the narrate request at an opening or simulated scene, as the host's
// Prompt Tree previews it (its routing's model, hat and wire), for a model drafting or debugging a card in a conversation.
import { Effect, Option, Schema } from "effect"
import { validateCard } from "../author.ts"
import { fictionGate, loreGate, type Card } from "../card.ts"
import { CardId, ObjectId } from "../ids.ts"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import { defineOp, shelfPort, type OpContext } from "./op.ts"
import { DraftId, readDraft } from "./shelved-world.ts"
import { PreviewScene } from "../preview-request.ts"
import { PackUnder, PersonaUnder, RequestSize, requestSize } from "../preview-under.ts"
import { policy } from "../lore.ts"
import { ExecutionMode } from "../plan.ts"
import { compileState } from "../state.ts"
import { type Block, unroll } from "../unroll.ts"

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

/** Lore a turn's lookup model may bring in, and state its record model writes: what no static check has seen at work. */
const looksUp = (card: Card) =>
  card.lore.some((entry) => {
    const { activation, access } = policy("card", entry)
    return entry.enabled !== false && activation === "on_demand" && access.model
  })
const records = (card: Card) =>
  !!card.state &&
  compileState(card.state, false)
    .listFields()
    .some((field) => !!field.annotations.prompt)

/** What the gate did not run of a card, which `ok` alone does not say: a page never draws here and no model is asked. */
export const unchecked = (card: Card | undefined): Diagnostic[] => {
  if (!card) return []
  const unrun = (rule: string, path: string, message: string): Diagnostic => ({ rule, level: "info", path, message })
  return [
    ...(card.views?.length
      ? [
          unrun(
            "views-not-run",
            "views",
            "the views were read as declared and their scripts parsed, never run: no page drew and no type was checked, so ok says nothing of how they draw; they draw only in a story",
          ),
        ]
      : []),
    ...(looksUp(card)
      ? [
          unrun(
            "lookup-not-run",
            "lore",
            "the on-demand lore was checked as declared, never looked up: ok says nothing of whether a turn's lookup model finds the right entries",
          ),
        ]
      : []),
    ...(records(card)
      ? [
          unrun(
            "record-not-run",
            "state",
            "the state's schema and initial values were checked, its x-prompt never read by a model: ok says nothing of what record writes from the prose",
          ),
        ]
      : []),
  ]
}

/** The one thing each module a card uses is most often got wrong by, said when the card uses it. */
export const moduleContracts = (card: Card | undefined): string[] => {
  if (!card) return []
  const gated =
    card.fiction.some((f) => f.enabled !== false && fictionGate(f) === "wired") ||
    card.lore.some((e) => e.enabled !== false && loreGate(e) === "wired")
  return [
    looksUp(card) &&
      "on-demand lore: summary describes what the entry knows; judge is a yes/no question of relevance, and the lookup model already sees title and summary beside it.",
    records(card) && "state x-prompt: say what keeps the current value when the turn does not mention a change.",
    gated &&
      "when, unlock and offer: the gate decides alone; condition says the same in one plain sentence for the author, and entries that split one state dimension share a group.",
    card.greetings.some((g) => !!g.patches?.length) &&
      "greetings.patches: applied to the initial state before the opening turn.",
    !!card.theaters?.length &&
      'theaters: written after the turn and never change the state; surface "composer" offers the player lines, the default is prose beside the story.',
  ].filter((contract) => contract !== false)
}

export const LogicExports = Schema.Array(Schema.Literals(["normalize", "derive", "act"]))

const UnrolledBlock = Schema.Struct({
  kind: Schema.String,
  heading: Schema.String,
  text: Schema.optionalKey(Schema.String),
  sourcePath: Schema.String,
  chars: Schema.Int,
  bytes: Schema.Int,
  entry: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      constant: Schema.Boolean,
      position: Schema.String,
      order: Schema.Number,
      depth: Schema.optionalKey(Schema.Number),
      role: Schema.optionalKey(Schema.String),
    }),
  ),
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
  creator: Schema.optionalKey(Schema.String),
  characterVersion: Schema.optionalKey(Schema.String),
})

const CardObject = Schema.Record(Schema.String, Schema.Json)
const decodeCardText = Schema.decodeUnknownEffect(Schema.fromJsonString(CardObject))
const unrollFailed = (code: "rejected" | "unavailable", message: string) =>
  new CapabilityError({ capability: "cards", code, message: `cards.unroll: ${message}` })

/** The card an attachment on this conversation branch holds as JSON. */
const attachedCard = (ctx: OpContext, hash: ObjectId) =>
  Effect.gen(function* () {
    if (!ctx.ports.attachments) return yield* unrollFailed("unavailable", "no conversation attachment scope")
    const body = yield* ctx.ports.attachments.read(hash)
    if (body === undefined)
      return yield* unrollFailed("rejected", `attachment ${hash} is not on this conversation branch`)
    return yield* decodeCardText(body).pipe(
      Effect.mapError(() => unrollFailed("rejected", `attachment ${hash} holds no card: its text is no JSON object`)),
    )
  })

export const cardsUnrollOp = /* @__PURE__ */ defineOp({
  name: "cards.unroll",
  title: "Unroll a SillyTavern card",
  description:
    "Unroll a SillyTavern V2/V3 card into its blocks in assembly order, macros as written. Pass the card, or the hash of an attached card JSON. Without paths it answers an outline: each block's size and sourcePath, a JSON Pointer into the card (a lorebook entry's names the entry, its text under /content). With paths it answers those blocks with their text. includeText overrides either.",
  input: Schema.Struct({
    card: Schema.optionalKey(CardObject),
    hash: Schema.optionalKey(ObjectId),
    includeText: Schema.optionalKey(Schema.Boolean),
    paths: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  output: UnrolledCard,
  effects: {},
  tier: "direct",
  run: ({ card, hash, paths = [], includeText = paths.length > 0 }, ctx) =>
    Effect.gen(function* () {
      if ((card === undefined) === (hash === undefined))
        return yield* unrollFailed("rejected", "pass exactly one of card or hash")
      const source = card ?? (yield* attachedCard(ctx, hash!))
      const unrolled = yield* Effect.try({
        try: () => unroll(source),
        catch: (e) => unrollFailed("rejected", e instanceof Error ? e.message : String(e)),
      })
      const shown = (blocks: readonly Block[]) =>
        blocks
          .filter((b) => !paths.length || paths.includes(b.sourcePath))
          .map(({ text, ...outline }) => (includeText ? { ...outline, text } : outline))
      return { ...unrolled, blocks: shown(unrolled.blocks), disabled: shown(unrolled.disabled) }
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
  /** One request, or a loop that may look things up. */
  execution: Schema.optionalKey(ExecutionMode),
  effort: Schema.optionalKey(Schema.String),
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
        ...(c.execution !== undefined && { execution: c.execution }),
        ...(c.effort !== undefined && { effort: c.effort }),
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
