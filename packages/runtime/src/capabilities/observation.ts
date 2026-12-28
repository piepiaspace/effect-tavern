import { Schema } from "effect"
import { ExecutionMode } from "../plan.ts"
import { stageView, type StageViewOptions } from "../context-engine/stage-view.ts"
import { publicMaterial } from "../context-engine/public-view.ts"
import { historyOf } from "./engine.ts"
import { NoteJson, TranscriptTurn } from "./transcript.ts"

export const observationFields = {
  execution: Schema.optionalKey(ExecutionMode),
  turns: Schema.optionalKey(Schema.Array(TranscriptTurn)),
  notes: Schema.optionalKey(Schema.Array(NoteJson)),
}
/** What a caller handed in, as a stage reads it. `companion`: read by a card's own role, which gets the turns and the
 *  visible state; nothing says which of the notes a turn recalled, so it gets none. */
export const observeInput = (
  input: { turns?: readonly TranscriptTurn[]; notes?: readonly NoteJson[] },
  options: StageViewOptions = {},
  companion = false,
) => {
  const { path, notes, evidence } = historyOf(input.turns, input.notes)
  const given: StageViewOptions = {
    ...options,
    ...(input.turns && { anchorPath: path }),
    ...(input.notes && { notes }),
    ...(input.turns || input.notes ? { evidence } : {}),
  }
  return stageView(companion ? publicMaterial(given, {}) : given)
}
