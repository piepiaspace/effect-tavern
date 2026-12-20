// The body of `POST /preview` (api.ts): the server decodes it with `PreviewRequest` and reads the two candidates
// through their own gates (a candidate that fails is `invalid-candidate`), so the schema keeps them unknown while the
// client's view of the same body, `PreviewPayload`, names them as what it sends.
import { Schema } from "effect"
import { TranscriptTurn } from "./capabilities/transcript.ts"
import { StateValue } from "./state.ts"
import { KnotId } from "./storybook.ts"
import type { Card } from "./card.ts"
import type { Hat } from "./fragment.ts"
import { CardId, HatId, NodeId, ResourceId, StoryId } from "./ids.ts"

/** A snapshot for one hypothetical narrate request. Only the transcript comes from history. */
export const PreviewScene = Schema.Struct({
  state: StateValue,
  activeKnots: Schema.optionalKey(Schema.Array(KnotId)),
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  history: Schema.optionalKey(Schema.Array(TranscriptTurn)),
})
export type PreviewScene = typeof PreviewScene.Type

const PreviewInput = Schema.Struct({
  text: Schema.String,
  note: Schema.optional(Schema.String),
  invoke: Schema.optional(Schema.Array(ResourceId)),
})
const PreviewHead = {
  hatId: Schema.optional(Schema.NullOr(HatId)),
  candidateHat: Schema.optional(Schema.Unknown),
  input: Schema.optional(PreviewInput),
}
export const PreviewAssumed = {
  assumedReads: Schema.optional(Schema.Array(Schema.String)),
}
/** The facet a preview cuts: the hat alone; a card at an opening or scene (`cardId` or `candidateCard`); a story's node (`nodeId`
 *  absent: the story's head; null: before its first turn). */
export const PreviewRequest = Schema.Union([
  Schema.Struct({ ...PreviewHead, facet: Schema.Literal("hat") }),
  Schema.Struct({
    ...PreviewHead,
    ...PreviewAssumed,
    facet: Schema.Literal("card"),
    cardId: Schema.optional(CardId),
    candidateCard: Schema.optional(Schema.Unknown),
    scene: Schema.optional(PreviewScene),
    greetingIndex: Schema.optional(Schema.NullOr(Schema.Int)),
    fields: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    events: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    ...PreviewHead,
    ...PreviewAssumed,
    facet: Schema.Literal("story"),
    storyId: StoryId,
    nodeId: Schema.optional(Schema.NullOr(NodeId)),
  }),
])
export type PreviewRequest = typeof PreviewRequest.Type

type Candidates<R> = R extends { readonly facet: "card" }
  ? Omit<R, "candidateHat" | "candidateCard"> & { readonly candidateHat?: Hat; readonly candidateCard?: Card }
  : Omit<R, "candidateHat"> & { readonly candidateHat?: Hat }
/** `PreviewRequest` as the client sends it: the candidates are a hat and a card. */
export type PreviewPayload = Candidates<PreviewRequest>
