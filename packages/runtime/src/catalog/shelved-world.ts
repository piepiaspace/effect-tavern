// A world read off a card the tavern holds: the catalog's world operations (capabilities/world.ts) take a card on the
// shelf, or a draft, by its id as the source of whatever of its state's shape, its code and its storybook a call leaves
// out, so a model working on a card names it once instead of pasting those parts into every call. A draft is read as it
// was drafted (catalog/drafts.ts), whether or not the player has opened it; reading one writes nothing.
import { Effect, Schema } from "effect"
import { CapabilityError, capabilityOf, type OpPath } from "../capabilities/env.ts"
import { CardId } from "../ids.ts"
import { cardLogicSource, CardLogic, StateSpec } from "../state.ts"
import { StorybookSpec } from "../storybook.ts"
import { shelfPort, type OpContext } from "./op.ts"
import type { CardDraft } from "./writes.ts"

/** A draft's id, as cards.draft gave it. */
export const DraftId = Schema.String.annotate({ description: "A draft by its id (d-…), as cards.draft gave it." })

const refused = (op: OpPath, code: CapabilityError["code"], message: string) =>
  new CapabilityError({ capability: capabilityOf(op), code, message: `${op}: ${message}` })

/** A draft and its card as drafted, or the call refused naming it. */
export const readDraft = (
  op: OpPath,
  ctx: OpContext,
  id: string,
): Effect.Effect<
  { readonly draft: CardDraft; readonly card: { readonly [k: string]: Schema.Json } },
  CapabilityError
> =>
  Effect.gen(function* () {
    const writes = ctx.ports.writes
    if (!writes) return yield* refused(op, "unavailable", "this host keeps no drafts")
    const draft = yield* writes.drafts.get(id)
    const card = draft && (yield* writes.blob(draft.hash))
    if (!draft || !card || typeof card !== "object" || Array.isArray(card))
      return yield* refused(op, "rejected", `no draft ${id}: cards.list names the drafts made here`)
    return { draft, card: card as { readonly [k: string]: Schema.Json } }
  })

const FromCard = {
  card: Schema.optionalKey(
    CardId.annotate({
      description:
        "A card on the shelf by its id: its state, logic and storybook are used for any of stateSpec, logic and storybook left out.",
    }),
  ),
  draft: Schema.optionalKey(DraftId.annotate({ description: "A draft by its id, used as card is." })),
}
/** A world operation's input as the catalog takes it: the world named in the call, or a shelved or drafted card's. */
export const onShelf = <F extends Schema.Struct.Fields>(input: Schema.Struct<F>) =>
  input.mapFields((f) => ({ ...f, ...FromCard }))

/** What a world call names of its world. */
export interface WorldCall {
  readonly card?: CardId
  readonly draft?: string
  readonly stateSpec?: StateSpec
  readonly logic?: string
  readonly storybook?: StorybookSpec
}

/** The parts of a world a drafted card holds, as drafted (checked whole by the gate when it was drafted). */
const decodeParts = Schema.decodeUnknownEffect(
  Schema.Struct({
    state: Schema.optionalKey(StateSpec),
    logic: Schema.optionalKey(CardLogic),
    storybook: Schema.optionalKey(StorybookSpec),
  }),
)

/** The call with its card's state, logic and storybook in place of any of them it leaves out. */
export const fromShelf = <I extends WorldCall>(
  op: OpPath,
  input: I,
  ctx: OpContext,
): Effect.Effect<I, CapabilityError> =>
  Effect.gen(function* () {
    if (input.card !== undefined && input.draft !== undefined)
      return yield* refused(op, "rejected", "name a card or a draft, not both")
    let parts: { state?: StateSpec; logic?: CardLogic; storybook?: StorybookSpec }
    if (input.draft !== undefined) {
      const { card } = yield* readDraft(op, ctx, input.draft)
      parts = yield* decodeParts(card).pipe(Effect.mapError((e) => refused(op, "rejected", e.message)))
    } else if (input.card !== undefined) {
      const shelved = yield* (yield* shelfPort(op, ctx)).read(input.card)
      if (!shelved)
        return yield* refused(op, "rejected", `no card ${input.card} is on the shelf: cards.list names the cards there`)
      parts = shelved.card
    } else return input
    const { state, logic, storybook } = parts
    return {
      ...input,
      ...(input.stateSpec === undefined && state !== undefined && { stateSpec: state }),
      ...(input.logic === undefined && logic !== undefined && { logic: cardLogicSource(logic) }),
      ...(input.storybook === undefined && storybook !== undefined && { storybook }),
    }
  })
