// compactHandoff: a prose handoff of a window of turns about to leave the narrator's view, so the story reads on across
// the cut. It folds in the window's earlier handoff when there is one.
import { modelError } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Schema } from "effect"
import { HandoffOutput, handoffReference, hasTurnText, newestTurns } from "../context-engine/dream.ts"
import { HANDOFF } from "../context-engine/prompts.ts"
import type { Hat } from "../fragment.ts"
import { door, ModelRouter } from "./env.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import type { Turn } from "../journal.ts"
import { epoch } from "../projection.ts"
import { branchOf, TranscriptTurn, transcriptOf } from "./transcript.ts"

export const HandoffInput = Schema.Struct({
  /** The window's turns, oldest first; the newest within the request's ceiling are read. */
  turns: Schema.Array(TranscriptTurn),
  /** The handoff that already covers what came before the window. */
  priorHandoff: Schema.optionalKey(Schema.String),
  standingContext: Schema.optionalKey(OffstageContext),
})
export type HandoffInput = typeof HandoffInput.Type
export { HandoffOutput }

/** What a handoff of `path` reads: the turns of its epoch since its last handoff, read on from that one, so the cut that
 *  rests on the new one has no gap. A story's (pipeline/stages/dreamer.ts) and an app's store's (context-engine.ts). */
export const handoffWindow = (path: readonly Turn[]): Pick<HandoffInput, "turns" | "priorHandoff"> => {
  const turns = epoch(path)
  const last = turns.findLastIndex((t) => t.handoff?.trim())
  return {
    turns: turns.slice(last + 1).map(transcriptOf),
    ...(last >= 0 && { priorHandoff: turns[last].handoff! }),
  }
}

/** The handoff's document for the model that writes it: the window's newest turns with text, after the earlier
 *  handoff. None when no turn has text. */
export const handoffDocument = (input: HandoffInput, hatOf: (id: string) => Hat | undefined) => {
  const turns = branchOf(input.turns).filter(hasTurnText)
  if (!turns.length) return undefined
  return offstageFor(
    input.standingContext ?? {},
    hatOf,
  )({
    stage: "direct",
    sleep: "handoff",
    reference: handoffReference(newestTurns(turns), input.priorHandoff),
    task: HANDOFF,
  })
}

export const compactHandoff = (input: HandoffInput) =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const document = handoffDocument(input, router.hat)
    if (!document) return yield* modelError(new Error("no turn to hand off"))
    const out = yield* router.object("direct", HandoffOutput, document, { task: "handoff" })
    const handoff = out.handoff.trim()
    if (!handoff) return yield* modelError(new Error("the handoff came back empty"))
    return { handoff } satisfies HandoffOutput
  })

export const handoffDoor = /* @__PURE__ */ door({
  name: "handoff",
  about: "a prose handoff of the turns leaving the narrator's view",
  input: HandoffInput,
  output: HandoffOutput,
  run: compactHandoff,
})
