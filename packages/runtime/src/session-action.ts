import { Schema } from "effect"
import { NodeId, ProductId, ResourceId, RunId } from "./ids.ts"
import { PatchStageId, PostStageId } from "./stage-state.ts"
import { JsonPatchSchema } from "./state.ts"

const InputSchema = Schema.Struct({
  text: Schema.String,
  note: Schema.optionalKey(Schema.String),
  invoke: Schema.optionalKey(Schema.Array(ResourceId)),
})
/** One stage of a node: run it (`runStage`; a theater names the product it
 *  asks for) or decline it (`skipStage`). A product is representable on the theater member alone. A skip that names a
 *  run (`runId`) is for that run in flight alone: it does nothing once that run has ended (server turn.ts). */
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
  Schema.Struct({
    kind: Schema.Literal("skipStage"),
    node: NodeId,
    stage: PostStageId,
    runId: Schema.optionalKey(RunId),
  }),
])
export type StageAction = typeof StageAction.Type
export const Action = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("act"),
    parent: Schema.optionalKey(Schema.NullOr(NodeId)), // absent: under head; null: a root
    input: InputSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("greet"),
    greeting: Schema.optionalKey(Schema.Int),
    patches: Schema.optionalKey(JsonPatchSchema),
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
  Schema.Struct({ kind: Schema.Literal("setField"), node: NodeId, patches: JsonPatchSchema }),
  Schema.Struct({
    kind: Schema.Literal("logicAct"),
    node: NodeId,
    type: Schema.String,
    payload: Schema.optionalKey(Schema.Json),
  }),
  ...StageAction.members,
  // a note of the branch written whole, on the node the player is at (context-engine/notes.ts)
  Schema.Struct({
    kind: Schema.Literal("setNote"),
    node: NodeId,
    key: Schema.String,
    summary: Schema.String,
    body: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("forgetNote"), node: NodeId, key: Schema.String }),
])
export type Action = typeof Action.Type
const decode = Schema.decodeUnknownSync(Action)
export const decodeAction = (input: unknown) => decode(input)
