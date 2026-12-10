import { Predicate, Schema } from "effect"
import { Effect_ } from "./card.ts"
import { NodeId, ProductId, ResourceId } from "./ids.ts"
import { StageNotebook } from "./journal.ts"
import { PatchStageId, PostStageId } from "./stage-state.ts"

const InputSchema = Schema.Struct({
  text: Schema.String,
  note: Schema.optionalKey(Schema.String),
  invoke: Schema.optionalKey(Schema.Array(ResourceId)),
})
/** One stage of a node: run it (`runStage`; a theater names the product it
 *  asks for) or decline it (`skipStage`). A product is representable on the theater member alone. */
export const StageAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: Schema.Literals([...PatchStageId.literals, "passage"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: Schema.Literal("theater"),
    product: Schema.optionalKey(ProductId),
  }),
  Schema.Struct({ kind: Schema.Literal("skipStage"), node: NodeId, stage: PostStageId }),
])
export type StageAction = typeof StageAction.Type
export const Action = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("act"),
    parent: Schema.optionalKey(Schema.NullOr(NodeId)), // absent: under head; null: a root
    input: InputSchema,
  }),
  // a new root from the card's opening, with the player's start effects and note (Session.begin)
  Schema.Struct({
    kind: Schema.Literal("greet"),
    greeting: Schema.optionalKey(Schema.Int),
    opening: Schema.optionalKey(Schema.Array(Effect_)),
    note: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("checkout"), node: Schema.NullOr(NodeId) }), // head to a version's newest leaf, or an empty line
  Schema.Struct({ kind: Schema.Literal("swipe"), node: NodeId }),
  Schema.Struct({ kind: Schema.Literal("reword"), node: NodeId, note: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    kind: Schema.Literal("edit"),
    node: NodeId,
    text: Schema.optionalKey(Schema.String), // the prose rewritten
    input: Schema.optionalKey(InputSchema), // the player's line revised, the prose kept
  }),
  Schema.Struct({ kind: Schema.Literal("setField"), node: NodeId, effects: Schema.Array(Effect_) }),
  ...StageAction.members,
  Schema.Struct({
    kind: Schema.Literal("setNotebook"),
    node: NodeId,
    notebook: StageNotebook,
  }),
])
export type Action = typeof Action.Type
const decode = Schema.decodeUnknownSync(Action)
// Every notebook field is optional. Stripping a misspelled key would turn a replacement into a clear.
export const decodeAction = (input: unknown) =>
  decode(input, Predicate.isObject(input) && input.kind === "setNotebook" ? { onExcessProperty: "error" } : undefined)
