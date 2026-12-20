// Cards drafted for the workshop (M3, north-star task 3). A model, an outside agent or a Code Mode script reads a shelved
// card (`cards.read`), writes a card or an edit of one, and drafts it (`cards.draft`): checked whole by the shelf's own
// gate first (a card with an error is no draft, and the diagnostics say what to fix), then kept by the host as a draft
// with the writer's one line. A draft writes nothing on the shelf. The player opens it (`openDraft`, the host's action
// behind its "open in workshop"): a new card goes onto the shelf as the workshop's; an edit goes over the card it was
// drafted from, only while that card still stands at the revision the draft names, and leaves a receipt that undoes it.
import { Clock, Effect, Option, Schema } from "effect"
import { validateCard } from "../author.ts"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import { CardId, ObjectId } from "../ids.ts"
import { bundleAssetPaths } from "../media.ts"
import { defineOp, type OpContext } from "./op.ts"
import { assertNoCredentialOverlap, Change, diffValues, snapshotHash, type ReceiptView } from "./receipt.ts"
import { CardDraft, readTarget, receiptView, replaceTarget, writePorts } from "./writes.ts"

const Diagnostic = Schema.Struct({
  rule: Schema.String,
  level: Schema.Literals(["error", "warn"]),
  path: Schema.String,
  message: Schema.String,
  hint: Schema.optionalKey(Schema.String),
})

export const cardsReadOp = /* @__PURE__ */ defineOp({
  name: "cards.read",
  title: "Read a card",
  description:
    "A card on the shelf whole, as a JSON object with the same fields its YAML has, with its revision: name the revision when drafting an edit of it (cards.draft).",
  input: Schema.Struct({ card: CardId }),
  output: Schema.Struct({ card: Schema.Record(Schema.String, Schema.Json), revision: ObjectId }),
  effects: {},
  tier: "direct",
  run: ({ card }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("cards.read", ctx)
      const { value } = yield* readTarget("cards.read", ports, { kind: "card", id: card })
      return { card: value as { readonly [k: string]: Schema.Json }, revision: snapshotHash(value) }
    }),
})

const newId = () => `d-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`

export const cardsDraftOp = /* @__PURE__ */ defineOp({
  name: "cards.draft",
  title: "Draft a card for the workshop",
  description:
    "Hand the player a card to open in the workshop: a new card, or an edit of a shelved one (the whole card with the shelved card's id, and base.revision as cards.read gave it). The card is checked whole as cards.validate checks it; with an error-level diagnostic it is not drafted: fix it and draft again. Nothing on the shelf changes until the player opens the draft. Give one line saying what the card is or what the edit does.",
  input: Schema.Struct({
    card: Schema.Record(Schema.String, Schema.Json),
    base: Schema.optionalKey(Schema.Struct({ revision: ObjectId })),
    summary: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
  output: Schema.Struct({
    ok: Schema.Boolean,
    errors: Schema.Int,
    warnings: Schema.Int,
    diagnostics: Schema.Array(Diagnostic),
    draft: Schema.optionalKey(CardDraft),
    /** For an edit: what it changes on the shelved card. */
    changes: Schema.optionalKey(Schema.Array(Change)),
  }),
  effects: {},
  tier: "direct",
  draft: (o) => o.draft?.id,
  run: ({ card: raw, base, summary }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("cards.draft", ctx)
      const sandbox = yield* Effect.serviceOption(CodeSandbox)
      const { card, diagnostics } = validateCard(
        raw,
        Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined,
      )
      const problems = [...diagnostics]
      const refuse = (path: string, message: string) => problems.push({ rule: "draft", level: "error", path, message })
      const id = card?.id ?? (typeof raw["id"] === "string" ? raw["id"] : undefined)
      const shelved = id === undefined ? undefined : yield* ports.targets.read({ kind: "card", id })
      yield* assertNoCredentialOverlap("cards.draft", { card: raw, summary }, shelved?.value, false)
      if (card) {
        const paths = bundleAssetPaths(card.catalogs)
        const saved = paths.length && base && shelved && ports.mediaPaths ? yield* ports.mediaPaths(card.id) : []
        for (const path of paths) if (!saved.includes(path)) refuse("catalogs", `missing media file: ${path}`)
      }
      if (base && !shelved) refuse("id", `no card ${id} is on the shelf to edit; leave base out to draft a new card`)
      if (base && shelved && snapshotHash(shelved.value) !== base.revision)
        refuse("base.revision", `card ${id} stands at ${snapshotHash(shelved.value)} now: read it again`)
      if (!base && shelved)
        refuse("id", `a card ${id} is on the shelf: to edit it, name base.revision; for a new card, give another id`)
      const errors = problems.filter((d) => d.level === "error").length
      const verdict = { ok: errors === 0, errors, warnings: problems.length - errors, diagnostics: problems }
      if (errors || !card) return verdict
      const value = card as unknown as Schema.Json
      const draft: CardDraft = {
        id: newId(),
        summary,
        card: card.id,
        ...(card.title !== undefined && { title: card.title }),
        hash: snapshotHash(value),
        ...(base && { base: { card: card.id, revision: base.revision } }),
        surface: ctx.surface,
        ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
        ...(ctx.callId !== undefined && { callId: ctx.callId }),
        createdAt: yield* Clock.currentTimeMillis,
      }
      yield* ports.drafts.put(draft, value)
      return { ...verdict, draft, ...(shelved && { changes: diffValues(shelved.value, value) }) }
    }),
})

/** A draft as the workshop reads it before opening it: the draft, the card whole, and for an edit what it changes on
 *  the card as the shelf holds it now and whether that card still stands where the draft was made (`stale`: opening it
 *  is refused). Everything a client draws, in one answer. */
export interface DraftView {
  readonly draft: CardDraft
  readonly card: Schema.Json
  readonly changes?: readonly Change[]
  readonly stale?: boolean
}
/** A draft opened: the card it became on the shelf, and for an edit the receipt that undoes it. */
export interface OpenedDraft {
  readonly draft: CardDraft
  readonly card: string
  readonly receipt?: ReceiptView
}

export const draftView = (ctx: OpContext, id: string): Effect.Effect<DraftView | undefined, CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts("cards.draft", ctx)
    const draft = yield* ports.drafts.get(id)
    if (!draft) return undefined
    const card = yield* ports.blob(draft.hash)
    const shelved = draft.base ? yield* ports.targets.read({ kind: "card", id: draft.base.card }) : undefined
    return {
      draft,
      card: card ?? null,
      ...(shelved && {
        changes: diffValues(shelved.value, card),
        stale: snapshotHash(shelved.value) !== draft.base!.revision,
      }),
    }
  })

const OPEN = "cards.openDraft"

/** The player opens a draft (the host's action, with the owner's hands): a new card installed by `install` (the host's
 *  shelf, which gives it a fresh id when one now holds its own) or an edit written over its card under a receipt. The
 *  card it became, and the receipt an edit left. */
export const openDraft = (
  ctx: OpContext,
  id: string,
  install: (card: Schema.Json) => Effect.Effect<string, CapabilityError>,
): Effect.Effect<OpenedDraft, CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts(OPEN, ctx)
    const draft = yield* ports.drafts.get(id)
    const fail = (code: CapabilityError["code"], message: string) =>
      new CapabilityError({ capability: "cards", code, message: `${OPEN}: ${message}` })
    if (!draft) return yield* fail("rejected", `no draft ${id}`)
    if (draft.openedAt !== undefined)
      return yield* fail("conflict", `draft ${id} was opened already, as card ${draft.openedCard}`)
    const card = yield* ports.blob(draft.hash)
    if (card === undefined) return yield* fail("unavailable", `the card of draft ${id} is not kept`)
    let receipt: ReceiptView | undefined
    let opened: string
    if (draft.base) {
      const target = { kind: "card" as const, id: draft.base.card }
      const done = yield* replaceTarget(OPEN, ctx, target, draft.base.revision, card, draft.summary)
      receipt = yield* receiptView(ports, done.receipt)
      opened = draft.base.card
    } else {
      yield* assertNoCredentialOverlap(OPEN, card, undefined, false)
      opened = yield* install(card)
    }
    const at = yield* Clock.currentTimeMillis
    yield* ports.drafts.opened(id, opened, at)
    return { draft: { ...draft, openedAt: at, openedCard: opened }, card: opened, ...(receipt && { receipt }) }
  })
