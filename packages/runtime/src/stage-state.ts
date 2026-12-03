import { Schema } from "effect"
import { FaultCode } from "@effect-tavern/provider/src/fault.ts"
import { ProductId } from "./ids.ts"
// What a node keeps of its stages: outcomes only (docs/turn-pipeline-sdd-brief.md §2.1). A stage that has not run, ran
// to an ordinary end with nothing to say, or was cut by a Stop or a crash leaves no key; what runs now is the running
// turn's (server turn.ts: the `stage` events and `attach`), never stored. runtime, server and client read this file.

/** The stages that patch their own node in place. */
export const PatchStageId = Schema.Literals(["check", "polish", "record"])
export type PatchStageId = typeof PatchStageId.Type

/** The stages after narrate that a player action names (`runStage`, `skipStage`). */
export const PostStageId = Schema.Literals(["check", "polish", "record", "theater", "passage"])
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

/** A node's stage outcomes, sparse. decide never has a key: a failed decide lands no node. lookup and direct are keyed
 *  only when they degraded (failed, the turn went on without them); narrate only when its prose was cut off upstream
 *  (`end: "truncated"`). */
export const StageMap = Schema.Struct({
  lookup: Schema.optionalKey(StageRecord),
  direct: Schema.optionalKey(StageRecord),
  narrate: Schema.optionalKey(StageRecord),
  check: Schema.optionalKey(StageRecord),
  polish: Schema.optionalKey(StageRecord),
  record: Schema.optionalKey(StageRecord),
  theater: Schema.optionalKey(StageRecord),
  passage: Schema.optionalKey(StageRecord),
})
export type StageMap = typeof StageMap.Type
export type StageKey = keyof StageMap

/** How a turn's prose ended: "end", ordinary; "over", the story's end (the card's `rules.over`, a passage's `end`): no
 *  child; "stopped", the player halted it mid-stream; "truncated", upstream cut it after some prose (a content filter, a
 *  failed continuation, a broken stream), and the part written stands. */
export const TurnEnd = Schema.Literals(["end", "over", "stopped", "truncated"])
export type TurnEnd = typeof TurnEnd.Type

/** Which action made a sibling version: "rewrite" is the pipeline's own, when check found the first draft broke a guard
 *  rule or missed a MUST; the first draft stays as the version before it. */
export const SiblingKind = Schema.Literals(["swipe", "reword", "edit", "rewrite"])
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
