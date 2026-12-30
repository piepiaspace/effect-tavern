import { Schema } from "effect"
import { ExecutionMode } from "../plan.ts"
import { stageView, type StageViewOptions } from "../context-engine/stage-view.ts"
import { historyOf } from "./engine.ts"
import { NoteJson, TranscriptTurn } from "./transcript.ts"

export const observationFields = {
  execution: Schema.optionalKey(ExecutionMode),
  turns: Schema.optionalKey(Schema.Array(TranscriptTurn)),
  notes: Schema.optionalKey(Schema.Array(NoteJson)),
}
/** What a caller handed in, as a stage reads it. All of it: which of its story to show is the caller's to say, where a
 *  story's own stage is cut to what the turn made public (pipeline/scene.ts `observation`). */
export const observeInput = (
  input: { turns?: readonly TranscriptTurn[]; notes?: readonly NoteJson[] },
  options: StageViewOptions = {},
) => {
  const { path, notes, evidence } = historyOf(input.turns, input.notes)
  return stageView({
    ...options,
    ...(input.turns && { anchorPath: path }),
    ...(input.notes && { notes }),
    ...(input.turns || input.notes ? { evidence } : {}),
  })
}
