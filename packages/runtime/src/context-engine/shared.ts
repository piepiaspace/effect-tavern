// Shared types, constants, and routing predicates for Context Engine (Stage A).
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import { prose as proseOf, textOf, type Turn } from "../journal.ts"
import { projectModelTranscript } from "../projection.ts"
import type { SceneEntry } from "../request.ts"
import type { OffstageAsk } from "../capabilities/prompt.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { CompiledState } from "../state.ts"
import type { CompiledLogic } from "../state-check.ts"
import type { StoryContextPort } from "./evidence.ts"

export const RECORD_STATE_SNAPSHOT_MAX_BYTES = 16 * 1024

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export interface ContextEngineDeps {
  readonly compiledState: CompiledState
  /** A stage's document over the standing context the engine runs in. */
  readonly ask: OffstageAsk
  readonly evidence: StoryContextPort
  readonly runCodeModeEffect?: RunCodeModeEffect
}

export interface DecideUsageAccumulator {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  calls: number
}

export const emptyDecideUsage = (): DecideUsageAccumulator => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  calls: 0,
})

export const decideUsageValue = (acc: DecideUsageAccumulator): Usage => ({
  input: acc.input,
  output: acc.output,
  cacheRead: acc.cacheRead,
  cacheWrite: acc.cacheWrite,
  ...(acc.reasoning ? { reasoning: acc.reasoning } : {}),
})

/** The recent scenes' prose, for the motifs pass: motifs are the wording prose keeps reaching for, and an interlude is
 *  not prose, so a step that wrote none is passed over here (lookup reads where the story stands instead: `lastScene`). */
export const recentScenes = (path: readonly Turn[]) => {
  const scenes: { input: string; prose: string }[] = []
  for (let i = path.length - 1; i >= 0 && scenes.length < 5; i--) {
    const text = proseOf(path[i])
    if (text.trim()) scenes.push({ input: path[i].input.text, prose: text })
  }
  return scenes.reverse()
}

/** Where the story stands, as lookup reads it: the model transcript's entries (projection.ts) from its last exchange on,
 *  that scene's line, what its action told and its prose, then what the world's steps told since, as one interlude; or
 *  that interlude alone when no turn of the epoch has prose. Never prose alone: after twenty steps with no prose, recall
 *  is asked about the scene twenty steps on, not the one they left. */
export const lastScene = (path: readonly Turn[]): SceneEntry[] => {
  const entries = projectModelTranscript(path)
  const from = Math.max(
    0,
    entries.findLastIndex((e) => e.kind === "exchange"),
  )
  const line = new Map(path.map((t) => [t.id, t.input.text]))
  return entries
    .slice(from)
    .map((e) =>
      e.kind === "interlude"
        ? { kind: "interlude", told: e.lines }
        : { kind: "exchange", line: line.get(e.nodeId) ?? "", told: e.lines, prose: textOf(e.assistant) },
    )
}

/** Auto-enable predicate for post-turn `record` Code Mode. */
export const shouldUseRecordCodeMode = ({
  compiledState,
  compiledLogic,
  model,
  hasSandbox,
}: {
  readonly compiledState: CompiledState
  readonly compiledLogic?: Pick<CompiledLogic, "hasNormalize">
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean => {
  if (!hasSandbox || model.tools === false) return false
  return compiledState.isComplex || Boolean(compiledLogic?.hasNormalize)
}

/** The card preview follows the same tool capability check as sandboxSessionFor. */
export const shouldUseLookupCodeMode = ({
  model,
  hasSandbox,
}: {
  readonly model: Pick<Model, "tools">
  readonly hasSandbox: boolean
}): boolean => hasSandbox && model.tools !== false
