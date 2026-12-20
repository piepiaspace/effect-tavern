import { Schema } from "effect"
import { FaultCode, mask, readFault, type Fault } from "@effect-tavern/provider/src/fault.ts"
import { NoModel } from "@effect-tavern/provider/src/connection-errors.ts"
import type { TurnError } from "./session.ts"
import { ProductId } from "./ids.ts"
// What a node keeps of its stages: outcomes only. A stage that has not run, ran
// to an ordinary end with nothing to say, or was cut by a Stop or a crash leaves no key; what runs now is the running
// turn's (server turn.ts: the `stage` events and `attach`), never stored. runtime, server and client read this file.

/** The stages that patch their own node in place. */
export const PatchStageId = Schema.Literals(["polish", "record"])
export type PatchStageId = typeof PatchStageId.Type

/** The stages after narrate that a player action names (`runStage`, `skipStage`). */
export const PostStageId = Schema.Literals(["polish", "record", "theater", "passage"])
export type PostStageId = typeof PostStageId.Type

/** "committed": the stage produced and its product is on the node; "failed": it tried and failed, and the node held no
 *  committed product of it; "skipped": the player said no to it on this node (a Stop leaves the key absent instead). */
export const StageStatus = Schema.Literals(["committed", "failed", "skipped"])
export type StageStatus = typeof StageStatus.Type

export const StageRecord = Schema.Struct({
  status: StageStatus,
  code: Schema.optionalKey(Schema.Union([FaultCode, Schema.Literal("no-model")])),
  error: Schema.optionalKey(Schema.String), // a failed stage's short reason; the call (in the node's trace) has the rest
  failedProducts: Schema.optionalKey(Schema.Array(ProductId)), // theater: the automatic products that failed
})
export type StageRecord = typeof StageRecord.Type

/** How a tool stage's call finished short of its protocol (its `out.degraded`): out of steps, its last `inspect` was
 *  taken as the commit. */
export type Degraded = "inspect_as_commit"

/** A node's stage outcomes, sparse. lookup is keyed once the turn's lookup settled, its snapshot (deliveries, `read`,
 *  recalled notes) on the node: `committed`, or `failed` when it degraded and the turn went on without it; a reword or
 *  an edit carries its original's. No key: no lookup settled on the node (a greeting, or a run that ended before its
 *  lookup did), so a narrate retry looks up once; with one, the retry narrates from what is stored, with no call.
 *  narrate is keyed only when its prose failed (`proseStatus: "failed"`, with the fault) or was cut off upstream
 *  (`"truncated"`). */
export const StageMap = Schema.Struct({
  lookup: Schema.optionalKey(StageRecord),
  narrate: Schema.optionalKey(StageRecord),
  polish: Schema.optionalKey(StageRecord),
  record: Schema.optionalKey(StageRecord),
  theater: Schema.optionalKey(StageRecord),
  passage: Schema.optionalKey(StageRecord),
})
export type StageMap = typeof StageMap.Type
export type StageKey = keyof StageMap

/** How a node's prose stands. "pending": its pre and plan are on the node, its prose still to come, while the run that
 *  wrote it holds the story (opening a story turns any left behind by a crash into "failed"); "generated": narrate
 *  wrote it (polished or not); "supplied": it came with the turn (a greeting's or a passage's text, a caller's, the
 *  player's own edit); "omitted": the turn's plan writes no prose; "failed": the run ended before any prose (narrate
 *  or its lookup failed, or the process died); "stopped": the player halted it, mid-stream or before a word;
 *  "truncated": upstream cut it after some prose (a content filter, a failed continuation, a broken stream), and the
 *  part written stands. A "failed" node, or a "stopped" one with no prose, narrates again in place (`runStage`
 *  narrate), from the lookup it landed when `stages.lookup` says one settled. Whether the story ends there is the
 *  node's `over`, apart from this. */
export const ProseStatus = Schema.Literals([
  "pending",
  "generated",
  "supplied",
  "omitted",
  "failed",
  "stopped",
  "truncated",
])
export type ProseStatus = typeof ProseStatus.Type

/** The player action that created a sibling. */
export const SiblingKind = Schema.Literals(["swipe", "reword", "edit"])
export type SiblingKind = typeof SiblingKind.Type

/** A node's stages with one stage's outcome set (or removed with `undefined`); no key left is no map. */
export const withStage = (
  stages: StageMap | undefined,
  key: StageKey,
  record: StageRecord | undefined,
): StageMap | undefined => {
  const { [key]: _, ...rest } = stages ?? {}
  const next: StageMap = record ? { ...rest, [key]: record } : rest
  return Object.keys(next).length ? next : undefined
}

/** A node with one stage's outcome set (or its key removed with `undefined`). */
export const setStage = <T extends { readonly stages?: StageMap }>(
  t: T,
  key: StageKey,
  record: StageRecord | undefined,
): T => {
  const { stages: _, ...rest } = t
  const stages = withStage(t.stages, key, record)
  return (stages ? { ...rest, stages } : rest) as T
}

/** A stage's failure on its node, from the fault that ended it. */
export const faulted = (fault: Fault, code: StageRecord["code"] = fault.code): StageRecord => ({
  status: "failed",
  code,
  error: mask(fault.message),
})

export const failed = (e: TurnError): StageRecord => {
  const fault = readFault(e)
  return faulted(fault, e instanceof NoModel ? e.code : fault.code)
}
