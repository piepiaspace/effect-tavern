// Every player action as one typed command (#348 §3.3): a new turn from its sources, a sibling, a node amended in place
// from one source, a stage of a node run or declined, the head moved, the branch's notes written. Session `perform`
// takes each to one stream.
import { Schema } from "effect"
import { NodeId, ProductId, ResourceId, RunId } from "./ids.ts"
import { PipelinePolicy } from "./plan.ts"
import { PatchStageId, PostStageId } from "./stage-state.ts"
import { JsonPatchSchema } from "./state.ts"

const InputSchema = Schema.Struct({
  text: Schema.String,
  note: Schema.optionalKey(Schema.String),
  invoke: Schema.optionalKey(Schema.Array(ResourceId)),
})

/** A move through the card's code (`card.logic.act`): its type and what it carries. */
export const LogicTrigger = Schema.Struct({ type: Schema.String, payload: Schema.optionalKey(Schema.Json) })
export type LogicTrigger = typeof LogicTrigger.Type

/** A new turn: a child of `parent` (head when absent, a root when null), made of at least one source. `action` runs
 *  through the card's code before anything else, and what it does is the turn's own before the plan is read, so a knot
 *  it moves into decides this very turn's stages. `input` is what the player meant: the narrator's cue, never read as
 *  something that happened. `facts` and `prose` are what happened, set down by the caller: record and the theaters read
 *  them as the established scene; `prose` stands as the turn's prose and nothing is narrated. `stages` asks for stages
 *  over the card and its knots; one the turn cannot run, or the story's policy closes, is refused or closed (plan.ts). */
export const AdvanceCommand = Schema.Struct({
  kind: Schema.Literal("advance"),
  parent: Schema.optionalKey(Schema.NullOr(NodeId)),
  input: Schema.optionalKey(InputSchema),
  action: Schema.optionalKey(LogicTrigger),
  facts: Schema.optionalKey(Schema.String),
  prose: Schema.optionalKey(Schema.String),
  stages: Schema.optionalKey(PipelinePolicy),
})
export type AdvanceCommand = typeof AdvanceCommand.Type

/** One stage of a node: run it (`runStage`; a theater names the product it asks for) or decline it (`skipStage`). A
 *  product is representable on the theater member alone. `narrate` runs on a node whose prose failed, or was stopped
 *  before any, with nothing after it: on the pre it stored, its action never rolled again. A skip that names a run (`runId`) is for that run in flight
 *  alone: it does nothing once that run has ended (server turn.ts). */
export const StageCommand = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: Schema.Literals(["narrate", ...PatchStageId.literals, "passage"]),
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
export type StageCommand = typeof StageCommand.Type

export const SessionCommand = Schema.Union([
  AdvanceCommand,
  Schema.Struct({
    kind: Schema.Literal("greet"),
    greeting: Schema.optionalKey(Schema.Int),
    patches: Schema.optionalKey(JsonPatchSchema),
    note: Schema.optionalKey(Schema.String),
  }),
  /** The whole turn again under the same parent: its action is rolled again. */
  Schema.Struct({ kind: Schema.Literal("swipe"), node: NodeId }),
  /** The prose again over what the turn established before it: its action's outcome stands. A word to the narrator
   *  (`note`, "plainer") joins the input's note, this sibling's only. */
  Schema.Struct({ kind: Schema.Literal("reword"), node: NodeId, note: Schema.optionalKey(Schema.String) }),
  /** The player's own prose (`text`), or their line revised with the prose kept (`input`): a sibling settled over it,
   *  never polished. */
  Schema.Struct({
    kind: Schema.Literal("edit"),
    node: NodeId,
    text: Schema.optionalKey(Schema.String),
    input: Schema.optionalKey(InputSchema),
  }),
  /** A move through the card's code on the head node, in place. */
  Schema.Struct({ kind: Schema.Literal("amendAct"), node: NodeId, action: LogicTrigger }),
  /** The player's own edit of state fields on a node, in place. */
  Schema.Struct({ kind: Schema.Literal("setField"), node: NodeId, patches: JsonPatchSchema }),
  ...StageCommand.members,
  // head to a version's newest leaf, or an empty line
  Schema.Struct({ kind: Schema.Literal("checkout"), node: Schema.NullOr(NodeId) }),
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
export type SessionCommand = typeof SessionCommand.Type
const decode = Schema.decodeUnknownSync(SessionCommand)
export const decodeCommand = (input: unknown) => decode(input)
