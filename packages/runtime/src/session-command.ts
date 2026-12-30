// Every player write as one typed command (#348 §3.3): a new turn from its sources, a sibling, a node amended in place
// from one source, a stage of a node run or declined, the head moved, a node and what follows it dropped, the branch's
// notes written or kept, a turn's media made. Session `perform` is the story's one write and takes each to one stream. The same algebra is
// every caller's: an HTTP action (`POST /`), the CLI (`tavern story do`), the SDK's story session and a view's
// bridge (frontend/protocol.ts `command`) all send a `WireCommand`, and a story's turn holder (story-turn.ts `start`)
// is the one door: decoded once, its revision checked, its node resolved (`commandAt`), then run. A command added here
// is on every door at once.
import { Schema } from "effect"
import { TurnInput } from "./prompt-input.ts"
import { NodeId, ProductId, RunId } from "./ids.ts"
import { PipelinePolicy } from "./plan.ts"
import { Rejected } from "./rejected.ts"
import { Revision } from "./revision.ts"
import { PatchStageId, PostStageId } from "./stage-state.ts"
import { JsonPatchSchema } from "./state.ts"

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
  input: Schema.optionalKey(TurnInput),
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
        input: Schema.optionalKey(TurnInput),
        ...guard,
      }),
      /** A move through the card's code on the head node, in place: a fact of that node from now on. */
      Schema.Struct({ kind: Schema.Literal("act"), node, action: LogicTrigger, ...guard }),
      /** The player's own edit of state fields on a node, in place. */
      Schema.Struct({ kind: Schema.Literal("setField"), node, patches: JsonPatchSchema, ...guard }),
      /** The turn read as polish left it (`shown`) or as the narrator wrote it, in place: both takes are kept. */
      Schema.Struct({ kind: Schema.Literal("showPolished"), node, shown: Schema.Boolean, ...guard }),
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
      /** The node and everything after it gone for good: dropping a root ends its thread. */
      Schema.Struct({ kind: Schema.Literal("drop"), node, ...guard }),
      /** The player's own "keep the notes up to here", now and whatever little there is: in the background, beside
       *  the turns that follow (story-turn.ts), never over prose still being written. */
      Schema.Struct({ kind: Schema.Literal("dream"), node, ...guard }),
      /** A turn's pictures and sound made, or made again, by a media companion (`agent`, a role id; every one that can
       *  when unsaid): all of what it makes there, or the one `item` named by its `itemId`, in its place. In the background too,
       *  and beside a turn in flight. */
      Schema.Struct({
        kind: Schema.Literal("media"),
        node,
        agent: Schema.optionalKey(Schema.String),
        item: Schema.optionalKey(Schema.String),
        ...guard,
      }),
      /** One picture or sound taken off the turn, by its `itemId`, beside a turn in flight. What the turn says and every
       *  other item stand. */
      Schema.Struct({ kind: Schema.Literal("removeMedia"), node, itemId: Schema.String, ...guard }),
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

/** What a stop is of (`POST /stop`): the run in flight, the one `runId` names alone; or, naming a turn (`node`), the media
 *  being made for it instead, all of it or one companion's or one item's. */
export const StopQuery = {
  runId: Schema.optionalKey(RunId),
  node: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  item: Schema.optionalKey(Schema.String),
}

/** The kinds about a node of the story's own, read off the algebra itself: a caller may leave that node out for the
 *  head. A checkout always names its place (null being one of its own), an advance its parent or none. */
const headed: ReadonlySet<string> = new Set(
  own.all.flatMap((m) => (m.fields.kind.literal !== "checkout" && "node" in m.fields ? [m.fields.kind.literal] : [])),
)

/** The one mapping from what a caller sends to what the story runs: an unsaid node is `head`; one on an empty story
 *  is refused. Runs after the revision check, so a caller who saw another story is told so before this. */
export const commandAt = (c: WireCommand, head: NodeId | null): SessionCommand => {
  if (!headed.has(c.kind) || ("node" in c && c.node !== undefined)) return c as SessionCommand
  if (head === null) throw new Rejected({ message: `${c.kind}: the story has no turn to name` })
  return { ...c, node: head } as SessionCommand
}
