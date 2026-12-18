// Every player action as one typed command (#348 §3.3): a new turn from its sources, a sibling, a node amended in place
// from one source, a stage of a node run or declined, the head moved, the branch's notes written. Session `perform`
// takes each to one stream. The same algebra is every caller's: an HTTP action (`POST /`), the CLI (`tavern story
// do`) and a view's bridge (frontend/protocol.ts `command`) all send a `WireCommand`, and `commandAt` is the one
// mapping from it to the command the story runs, so a command added here is on every door at once.
import { Schema } from "effect"
import { NodeId, ProductId, ResourceId, RunId } from "./ids.ts"
import { PipelinePolicy } from "./plan.ts"
import { Revision } from "./revision.ts"
import { PatchStageId, PostStageId } from "./stage-state.ts"
import { JsonPatchSchema } from "./state.ts"
export { commandAt } from "./session-command-head.ts"

const InputSchema = Schema.Struct({
  text: Schema.String,
  note: Schema.optionalKey(Schema.String),
  invoke: Schema.optionalKey(Schema.Array(ResourceId)),
})

/** A move through the card's code (`card.logic.act`): its type and what it carries. */
export const LogicTrigger = Schema.Struct({ type: Schema.String, payload: Schema.optionalKey(Schema.Json) })
export type LogicTrigger = typeof LogicTrigger.Type

/** The revision the caller decided on (revision.ts): a command that names one the story has moved past is refused
 *  before anything runs. Unsaid, the command runs on the story as it stands. */
const guard = { expectedRevision: Schema.optionalKey(Revision) }

/** A new turn: a child of `parent` (head when absent, a root when null), made of at least one source. `action` runs
 *  through the card's code before anything else, and what it does is the turn's own before the plan is read, so a knot
 *  it moves into decides this very turn's stages. `input` is what the player meant: the narrator's cue, never read as
 *  something that happened. `facts` and `prose` are what happened, set down by the caller: record and the theaters read
 *  them as the established scene; `prose` stands as the turn's prose and nothing is narrated. `stages` asks for stages
 *  over the card and its knots; one the turn cannot run, or the story's policy closes, is refused or closed (plan.ts).
 *  On an empty story it is the first turn. */
export const AdvanceCommand = Schema.Struct({
  kind: Schema.Literal("advance"),
  parent: Schema.optionalKey(Schema.NullOr(NodeId)),
  input: Schema.optionalKey(InputSchema),
  action: Schema.optionalKey(LogicTrigger),
  facts: Schema.optionalKey(Schema.String),
  prose: Schema.optionalKey(Schema.String),
  stages: Schema.optionalKey(PipelinePolicy),
  ...guard,
})
export type AdvanceCommand = typeof AdvanceCommand.Type

/** The algebra over `node`: the story's own commands name the node each is about, a caller's may leave it to the
 *  head (`commandAt`). */
const over = <N extends Schema.Top>(node: N) => {
  /** One stage of a node: run it (`runStage`; a theater names the product it asks for) or decline it (`skipStage`). A
   *  product is representable on the theater member alone. `narrate` runs on a node whose prose failed, or was stopped
   *  before any, with nothing after it: on the pre it stored, its action never rolled again. A skip that names a run
   *  (`runId`) is for that run in flight alone: it does nothing once that run has ended (server turn.ts). */
  const stage = [
    Schema.Struct({
      kind: Schema.Literal("runStage"),
      node,
      stage: Schema.Literals(["narrate", ...PatchStageId.literals, "passage"]),
      ...guard,
    }),
    Schema.Struct({
      kind: Schema.Literal("runStage"),
      node,
      stage: Schema.Literal("theater"),
      product: Schema.optionalKey(ProductId),
      ...guard,
    }),
    Schema.Struct({
      kind: Schema.Literal("skipStage"),
      node,
      stage: PostStageId,
      runId: Schema.optionalKey(RunId),
      ...guard,
    }),
  ] as const
  return {
    stage,
    all: [
      AdvanceCommand,
      Schema.Struct({
        kind: Schema.Literal("greet"),
        greeting: Schema.optionalKey(Schema.Int),
        patches: Schema.optionalKey(JsonPatchSchema),
        note: Schema.optionalKey(Schema.String),
        ...guard,
      }),
      /** The whole turn again under the same parent: its action is rolled again. */
      Schema.Struct({ kind: Schema.Literal("swipe"), node, ...guard }),
      /** The prose again over what the turn established before it: its action's outcome stands. A word to the narrator
       *  (`note`, "plainer") joins the input's note, this sibling's only. */
      Schema.Struct({ kind: Schema.Literal("reword"), node, note: Schema.optionalKey(Schema.String), ...guard }),
      /** The player's own prose (`text`), or their line revised with the prose kept (`input`): a sibling settled over
       *  it, never polished. */
      Schema.Struct({
        kind: Schema.Literal("edit"),
        node,
        text: Schema.optionalKey(Schema.String),
        input: Schema.optionalKey(InputSchema),
        ...guard,
      }),
      /** A move through the card's code on the head node, in place: a fact of that node from now on. */
      Schema.Struct({ kind: Schema.Literal("act"), node, action: LogicTrigger, ...guard }),
      /** The player's own edit of state fields on a node, in place. */
      Schema.Struct({ kind: Schema.Literal("setField"), node, patches: JsonPatchSchema, ...guard }),
      ...stage,
      // head to a version's newest leaf, or an empty line: always named, null being a place of its own
      Schema.Struct({ kind: Schema.Literal("checkout"), node: Schema.NullOr(NodeId), ...guard }),
      // a note of the branch written whole, on the node the player is at (context-engine/notes.ts)
      Schema.Struct({
        kind: Schema.Literal("setNote"),
        node,
        key: Schema.String,
        summary: Schema.String,
        body: Schema.String,
        ...guard,
      }),
      Schema.Struct({ kind: Schema.Literal("forgetNote"), node, key: Schema.String, ...guard }),
    ] as const,
  }
}

const own = over(NodeId)
export const StageCommand = Schema.Union(own.stage)
export type StageCommand = typeof StageCommand.Type
export const SessionCommand = Schema.Union(own.all)
export type SessionCommand = typeof SessionCommand.Type

/** A command as a caller sends it: a `SessionCommand` whose `node`, where it names one, may be left out to mean the
 *  head as the story holds it when the command runs (`commandAt`). Named with the revision it was decided on, that
 *  head is the one the caller saw. */
export const WireCommand = Schema.Union(over(Schema.optionalKey(NodeId)).all)
export type WireCommand = typeof WireCommand.Type
export const decodeCommand = Schema.decodeUnknownSync(WireCommand)
