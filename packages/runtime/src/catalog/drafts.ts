// Cards drafted for the workshop (M3, north-star task 3). A model, an outside agent or a Code Mode script lists the shelf
// and its own drafts (`cards.list`), reads a shelved card or a draft (`cards.read`), writes a new card whole or an edit
// as changes at JSON Pointers into the card it read (the language config.propose speaks), and drafts it (`cards.draft`):
// checked whole by the shelf's own gate first (a card with an error is no draft, and the diagnostics say what to fix),
// then kept by the host as a draft with the writer's one line. A draft is something its writer works on: previewed and
// played by its id like a shelved card (prompt.preview, world.*), revised by an edit of it (the revision takes its
// place) or withdrawn (`cards.discard`), while the player has not opened it and only by the writer that made it, in the
// conversation it was made in: a draft writes nothing on the shelf, so taking one back needs nobody's word. The player
// opens it (`openDraft`, the host's action behind its "open in workshop"): a new card goes onto the shelf as the
// workshop's. An edit names the revision it was written on for as long as it lives, every step of it with it: checking,
// showing and opening it merge it over the card as the shelf holds it then, and opening leaves a receipt that undoes it.
import { Clock, Effect, Option, Schema } from "effect"
import { validateCard } from "../author.ts"
import { CapabilityError, CodeSandbox } from "../capabilities/env.ts"
import { CardId, ObjectId } from "../ids.ts"
import { bundleAssetPaths } from "../media.ts"
import { normalizedAsset } from "../storage.ts"
import { Diagnostic, LogicExports, moduleContracts, unchecked, verdict } from "./cards.ts"
import { threeWayMerge } from "./merge.ts"
import { defineOp, shelfPort, type OpContext } from "./op.ts"
import {
  assertNoCredentialOverlap,
  Change,
  diffValues,
  JsonPointer,
  snapshotHash,
  type ReceiptView,
} from "./receipt.ts"
import { DraftId, readDraft } from "./shelved-world.ts"
import { applied, applyWrite, CardDraft, receiptView, sameWriter, writePorts, type WritePorts } from "./writes.ts"

const refused = (op: "cards.list" | "cards.read" | "cards.draft" | "cards.discard", message: string) =>
  Effect.fail(new CapabilityError({ capability: "cards", code: "rejected", message: `${op}: ${message}` }))

type Json = { readonly [k: string]: Schema.Json }
const isCard = (v: Schema.Json | undefined): v is Json => v !== null && typeof v === "object" && !Array.isArray(v)

/** A draft as its writer lists it. */
const DraftEntry = Schema.Struct({
  id: Schema.String,
  card: Schema.String,
  title: Schema.optionalKey(Schema.String),
  summary: Schema.String,
  /** The shelved card it is an edit of. */
  edits: Schema.optionalKey(Schema.String),
  /** The card it became when the player opened it. */
  opened: Schema.optionalKey(Schema.String),
})
const entryOf = (d: CardDraft): typeof DraftEntry.Type => ({
  id: d.id,
  card: d.card,
  ...(d.title !== undefined && { title: d.title }),
  summary: d.summary,
  ...(d.base && { edits: d.base.card }),
  ...(d.openedCard !== undefined && { opened: d.openedCard }),
})

/** Why the caller may not take `draft` back (revise or withdraw it), if it may not: a draft is its writer's, made in this
 *  conversation (outside any, on this surface), until the player opens it. */
const notTheirs = (draft: CardDraft, ctx: OpContext): string | undefined =>
  draft.openedAt !== undefined
    ? `draft ${draft.id} was opened already, as card ${draft.openedCard}: draft an edit of that card`
    : !sameWriter(draft, ctx)
      ? `draft ${draft.id} was made elsewhere: only the writer that made a draft revises or withdraws it`
      : undefined

export const cardsListOp = /* @__PURE__ */ defineOp({
  name: "cards.list",
  title: "List the shelf and the drafts",
  description:
    "List shelf cards with world features and indexed logic exports, plus recent drafts. Use card or draft ids for reads, previews and world operations.",
  // no field at all: an empty Struct would let any object through
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Struct({
    cards: Schema.Array(
      Schema.Struct({
        id: CardId,
        title: Schema.String,
        summary: Schema.optionalKey(Schema.String),
        bytes: Schema.Int,
        world: Schema.Array(Schema.Literals(["state", "logic", "storybook"])),
        exports: Schema.optionalKey(LogicExports),
      }),
    ),
    drafts: Schema.Array(DraftEntry),
  }),
  effects: {},
  tier: "direct",
  run: (_, ctx) =>
    Effect.gen(function* () {
      const shelf = yield* shelfPort("cards.list", ctx)
      const drafts = ctx.ports.writes
        ? yield* ctx.ports.writes.drafts.list({
            ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
            limit: 50,
          })
        : []
      return { cards: yield* shelf.list(), drafts: drafts.map(entryOf) }
    }),
})

export const cardsReadOp = /* @__PURE__ */ defineOp({
  name: "cards.read",
  title: "Read a card",
  description:
    "Read a complete card as JSON by either shelf card id or draft id. Shelf reads include the revision required to draft edits. For your own draft, pass step to read a previous version and its diff.",
  input: Schema.Struct({
    card: Schema.optionalKey(CardId),
    draft: Schema.optionalKey(DraftId),
    step: Schema.optionalKey(Schema.Int),
  }),
  output: Schema.Struct({
    card: Schema.Record(Schema.String, Schema.Json),
    revision: Schema.optionalKey(ObjectId),
    draft: Schema.optionalKey(DraftEntry),
    steps: Schema.optionalKey(
      Schema.Array(Schema.Struct({ seq: Schema.Int, summary: Schema.String, createdAt: Schema.Int })),
    ),
    changes: Schema.optionalKey(Schema.Array(Change)),
  }),
  effects: {},
  tier: "direct",
  run: ({ card, draft, step }, ctx) =>
    Effect.gen(function* () {
      if ((card === undefined) === (draft === undefined))
        return yield* refused("cards.read", "name a card on the shelf or a draft: one of the two")
      if (draft !== undefined) {
        const drafted = yield* readDraft("cards.read", ctx, draft)
        const result = { card: drafted.card, draft: entryOf(drafted.draft) }
        if (notTheirs(drafted.draft, ctx))
          return step === undefined ? result : yield* refused("cards.read", "private draft step")
        const ports = yield* writePorts("cards.read", ctx)
        const steps = yield* ports.drafts.steps(draft)
        if (step === undefined)
          return { ...result, steps: steps.map(({ seq, summary, createdAt }) => ({ seq, summary, createdAt })) }
        const chosen = steps.find((s) => s.seq === step)
        const card = chosen && (yield* ports.blob(chosen.hash))
        if (!isCard(card)) return yield* refused("cards.read", "unknown draft step")
        return { ...result, card, changes: diffValues(card, drafted.card) }
      }
      const ports = yield* writePorts("cards.read", ctx)
      const shelved = yield* ports.targets.read({ kind: "card", id: card! })
      if (!shelved)
        return yield* refused("cards.read", `no card ${card} is on the shelf: cards.list names the cards there`)
      return { card: shelved.value as Json, revision: snapshotHash(shelved.value) }
    }),
})

const newId = () => `d-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`

const Sets = Schema.Array(Schema.Struct({ path: JsonPointer, value: Schema.optionalKey(Schema.Json) })).check(
  Schema.isMinLength(1),
)

export const cardsDraftOp = /* @__PURE__ */ defineOp({
  name: "cards.draft",
  title: "Draft a card for the workshop",
  description:
    "Save a validated workshop draft with a summary. Supply a complete new card, edit a shelf card at its revision with JSON Pointers, or revise your unopened draft or restore it with edit.{draft,step}. Validation errors prevent saving and only the player opening a draft changes the shelf.",
  input: Schema.Struct({
    card: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    edit: Schema.optionalKey(
      Schema.Union([
        Schema.Struct({ card: CardId, revision: ObjectId, set: Sets }),
        Schema.Struct({ draft: DraftId, set: Sets }),
        Schema.Struct({ draft: DraftId, step: Schema.Int }),
      ]),
    ),
    summary: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
  output: Schema.Struct({
    ok: Schema.Boolean,
    errors: Schema.Int,
    warnings: Schema.Int,
    diagnostics: Schema.Array(Diagnostic),
    contracts: Schema.Array(Schema.String),
    draft: Schema.optionalKey(CardDraft),
    /** For an edit of a shelved card (or a revised draft of one): what it changes on the card as shelved. */
    changes: Schema.optionalKey(Schema.Array(Change)),
    /** For a revised draft: the draft it took the place of, now withdrawn. */
    replaced: Schema.optionalKey(DraftId),
  }),
  effects: {},
  tier: "direct",
  example: {
    edit: {
      card: "harbour",
      revision: "0".repeat(64),
      set: [
        { path: "/lore/tide/text", value: "The tide turns at the ninth bell." },
        { path: "/fiction/-", value: { id: "ferryman", text: "The ferryman counts the coins twice." } },
      ],
    },
    summary: "Move the tide to the ninth bell and add the ferryman",
  },
  draft: (o) => o.draft?.id,
  run: ({ card: whole, edit, summary }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("cards.draft", ctx)
      if ((whole === undefined) === (edit === undefined))
        return yield* refused(
          "cards.draft",
          "give card for a new card, or edit for a change of a card or a draft: one of the two",
        )
      const problems: (typeof Diagnostic.Type)[] = []
      let contracts: string[] = []
      const refuse = (path: string, message: string) => problems.push({ rule: "draft", level: "error", path, message })
      const answer = () => ({ ...verdict(problems), contracts })
      // what an edit is put on: a draft of the writer's own, as drafted, or a shelved card at the revision it names
      const prior = edit && "draft" in edit ? yield* ports.drafts.get(edit.draft) : undefined
      let from: Schema.Json | undefined
      let base: CardDraft["base"]
      if (edit && "draft" in edit) {
        const why = prior ? notTheirs(prior, ctx) : `no draft ${edit.draft}: cards.list names the drafts made here`
        if (why) {
          refuse("edit.draft", why)
          return answer()
        }
        const hash =
          "step" in edit ? (yield* ports.drafts.steps(edit.draft)).find((s) => s.seq === edit.step)?.hash : prior!.hash
        if (!hash) return yield* refused("cards.draft", "unknown draft step")
        from = yield* ports.blob(hash)
        base = prior!.base
      } else if (edit) base = { card: edit.card, revision: edit.revision }
      const at = prior ? "edit.draft" : "edit.card"
      const shelved = base ? yield* ports.targets.read({ kind: "card", id: base.card }) : undefined
      if (base) {
        if (!shelved) {
          refuse(at, `no card ${base.card} is on the shelf: cards.list names the cards there`)
          return answer()
        }
        const now = snapshotHash(shelved.value)
        from ??= now === base.revision ? shelved.value : base.revision ? yield* ports.blob(base.revision) : undefined
        if (!isCard(from) || from["id"] !== base.card) {
          refuse("edit.revision", `card ${base.card} stands at ${now} now: read it again and point into that`)
          return answer()
        }
      }
      let raw: Json
      if (edit) {
        const patched =
          "step" in edit
            ? from
            : yield* applied(
                "cards.draft",
                from,
                edit.set.map(({ path, value }) => ({ path, to: value })),
                (i, message) => refuse(`edit.set.${i}`, message),
              )
        if (problems.length) return answer()
        if (!isCard(patched)) {
          refuse("edit.set", "the edit leaves no card: a card is an object")
          return answer()
        }
        raw = patched
      } else raw = whole!
      // what is kept is the edit on its own base; what is checked is the card opening it would leave
      const value = normalizedAsset("card", raw)
      const merged = base && shelved ? yield* rebase(ports, base.revision, shelved.value, value) : undefined
      if (merged && !merged.ok) {
        for (const c of merged.conflicts) refuse(c.path, `${c.kind}: card ${base!.card} changed since this edit's base`)
        return answer()
      }
      // an edit keeps its card's id; a new card, drafted whole or revised, may not take one the shelf holds
      const keep = prior?.card ?? base?.card
      const id = keep ?? (typeof raw["id"] === "string" ? raw["id"] : undefined)
      const taken = !base && id !== undefined ? yield* ports.targets.read({ kind: "card", id }) : undefined
      const sandbox = yield* Effect.serviceOption(CodeSandbox)
      const { card, diagnostics } = validateCard(
        merged ? merged.value : value,
        Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined,
      )
      contracts = moduleContracts(card)
      problems.push(...diagnostics, ...unchecked(card))
      yield* assertNoCredentialOverlap("cards.draft", { card: raw, summary }, (shelved ?? taken)?.value, false)
      if (card) {
        const paths = bundleAssetPaths(card.catalogs)
        const saved = paths.length && base && ports.mediaPaths ? yield* ports.mediaPaths(card.id) : []
        for (const path of paths) if (!saved.includes(path)) refuse("catalogs", `missing media file: ${path}`)
      }
      if (keep !== undefined && card && card.id !== keep)
        refuse("edit.set", `an edit keeps the card's id ${keep}: draft a new card to give it another`)
      if (taken)
        refuse("id", `a card ${id} is on the shelf: to change it, draft an edit of it; for a new card, give another id`)
      const changes = shelved && card ? diffValues(shelved.value, normalizedAsset("card", card)) : undefined
      if (card && (prior ? snapshotHash(value) === prior.hash : changes?.length === 0))
        refuse("edit.set", "the edit changes nothing")
      if (problems.some((d) => d.level === "error") || !card) return answer()
      const draft: CardDraft = {
        id: newId(),
        summary,
        card: card.id,
        ...(card.title !== undefined && { title: card.title }),
        hash: snapshotHash(value),
        ...(base && { base }),
        surface: ctx.surface,
        ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
        ...(ctx.callId !== undefined && { callId: ctx.callId }),
        createdAt: yield* Clock.currentTimeMillis,
      }
      yield* ports.drafts.put(draft, value, prior || !base ? undefined : from, prior).pipe(
        Effect.mapError(
          () =>
            new CapabilityError({
              capability: "cards",
              code: "conflict",
              message: `cards.draft: draft ${prior?.id} was opened or revised meanwhile: cards.list names the drafts here`,
            }),
        ),
      )
      return {
        ...answer(),
        draft,
        ...(changes && { changes }),
        ...(prior && { replaced: prior.id }),
      }
    }),
})

export const cardsDiscardOp = /* @__PURE__ */ defineOp({
  name: "cards.discard",
  title: "Withdraw a draft",
  description:
    "Withdraw an unopened draft you created here without changing the shelf. To revise it, use cards.draft with edit.draft.",
  input: Schema.Struct({ draft: DraftId }),
  output: Schema.Struct({ withdrawn: DraftId }),
  effects: {},
  tier: "direct",
  run: ({ draft: id }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("cards.discard", ctx)
      const draft = yield* ports.drafts.get(id)
      const why = draft ? notTheirs(draft, ctx) : `no draft ${id}: cards.list names the drafts made here`
      if (why) return yield* refused("cards.discard", why)
      yield* ports.drafts.discard(id)
      return { withdrawn: id }
    }),
})

/** A draft as the workshop reads it before opening it: the draft, the card whole, and for an edit what it changes on
 *  the card as the shelf holds it now. A conflict or a failed validation makes the draft stale. */
export interface DraftView {
  readonly draft: CardDraft
  readonly card: Schema.Json
  readonly changes?: readonly Change[]
  readonly conflicts?: readonly { path: string; kind: string }[]
  readonly diagnostics?: readonly (typeof Diagnostic.Type)[]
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
    if (!draft.base) return { draft, card: card ?? null }
    if (!shelved || card === undefined) return { draft, card: card ?? null, stale: true }
    const merged = yield* rebase(ports, draft.base.revision, shelved.value, card)
    const candidate = merged.ok ? merged.value : card
    const sandbox = yield* Effect.serviceOption(CodeSandbox)
    const diagnostics =
      merged.ok && draft.base.revision !== snapshotHash(shelved.value)
        ? validateCard(candidate, Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined)
            .diagnostics
        : []
    return {
      draft,
      card: candidate,
      changes: diffValues(shelved.value, candidate),
      stale: !merged.ok || diagnostics.some((d) => d.level === "error"),
      ...(diagnostics.length && { diagnostics }),
      ...(!merged.ok && { conflicts: merged.conflicts }),
    }
  })

/** A draft's card merged over the shelf's as it stands (`current`), from the revision the draft was written on. */
const rebase = (ports: WritePorts, revision: ObjectId | null, current: Schema.Json, card: Schema.Json) =>
  Effect.gen(function* () {
    if (snapshotHash(current) === revision) return { ok: true, value: card } as const
    const base = revision ? yield* ports.blob(revision) : undefined
    if (base === undefined) return { ok: false, conflicts: [{ path: "", kind: "missing-base" }] } as const
    return threeWayMerge(base, current, card)
  })

const OPEN = "cards.openDraft"

/** The player opens a draft (the host's action, with the owner's hands): a new card installed by `install` (the host's
 *  shelf, which gives it a fresh id when one now holds its own) or an edit written over its card under a receipt. The
 *  card it became, and the receipt an edit left. */
export const openDraft = (
  ctx: OpContext,
  id: string,
  install: (card: Schema.Json, draft: CardDraft, at: number) => Effect.Effect<string, CapabilityError>,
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
    const at = yield* Clock.currentTimeMillis
    let opened: string
    if (draft.base) {
      const target = { kind: "card" as const, id: draft.base.card }
      const shelved = yield* ports.targets.read(target)
      if (!shelved) return yield* fail("conflict", "card is gone")
      const merged = yield* rebase(ports, draft.base.revision, shelved.value, card)
      if (!merged.ok)
        return yield* fail("conflict", `card changed: ${merged.conflicts.map((c) => c.kind + " " + c.path).join(", ")}`)
      const done = yield* applyWrite(
        OPEN,
        { ...ctx, ...(draft.conversation !== undefined && { conversation: draft.conversation }) },
        {
          target,
          revision: snapshotHash(shelved.value),
          changes: [{ path: "", from: shelved.value, to: merged.value }],
          summary: draft.summary,
        },
        draft,
      )
      receipt = yield* receiptView(ports, done.receipt)
      opened = draft.base.card
    } else {
      yield* assertNoCredentialOverlap(OPEN, card, undefined, false)
      opened = yield* install(card, draft, at)
    }
    return { draft: { ...draft, openedAt: at, openedCard: opened }, card: opened, ...(receipt && { receipt }) }
  })
