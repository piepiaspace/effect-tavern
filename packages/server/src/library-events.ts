// Story public event projection + clean-completion `synced` frame builder for `library.ts`.
import type { WindowBudget } from "@effect-tavern/runtime/src/budget.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Rows } from "@effect-tavern/runtime/src/layer.ts"
import type { Activity, CardView, StoredStory } from "@effect-tavern/runtime/src/library.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { Failure, RunStart, StorySync, TimelineEvent } from "@effect-tavern/runtime/src/projection.ts"
import type { Phase, Session } from "@effect-tavern/runtime/src/session.ts"
import { timelineChange, type Out } from "@effect-tavern/runtime/src/story-turn.ts"
import { Stream } from "effect"
import { diagnose, publicFailure } from "./failure.ts"
import type { Code } from "./term/index.ts"

export type PublicError = Failure & { kind: "error"; code: Code; phase: Phase }
export type PublicEvent = TimelineEvent | PublicError | RunStart | StorySync

/** Maps internal turn events into public wire events and appends a `synced` frame on non-error clean completion. */
export const projectStoryEvents = ({
  story,
  session,
  stream,
  storedRow,
  readStory,
  budget,
  activity,
}: {
  story: StoryId
  session: Session
  stream: Stream.Stream<Out>
  storedRow: () => StoredStory | undefined
  readStory: () => { rows: Rows; policy: PipelinePolicy | undefined }
  budget: () => WindowBudget
  activity: () => Activity
}): Stream.Stream<PublicEvent> => {
  let errored = false
  return Stream.concat(
    stream.pipe(
      Stream.filter((e) => e.kind !== "call" && e.kind !== "exchange"),
      Stream.map((e): PublicEvent => {
        if (e.kind === "error") {
          errored = true
          const failure = diagnose(e.cause)
          return {
            kind: "error",
            phase: e.phase,
            ...publicFailure(failure),
            code: failure.facts.code,
            ...(failure.facts.code === "internal" && { story, at: e.at }),
          }
        }
        if (e.kind !== "change") return e
        return { kind: "change", ...timelineChange(session, e) }
      }),
    ),
    Stream.suspend(() => {
      if (errored) return Stream.empty
      let stored: StoredStory | undefined
      try {
        stored = storedRow()
      } catch {
        // Database may have been closed during shutdown while a stream was unwinding.
        return Stream.empty
      }
      if (!stored) return Stream.empty
      let standingInfo: Pick<CardView, "plan" | "window" | "pipeline"> | undefined
      try {
        const { rows, policy } = readStory()
        standingInfo = session.standing(rows, policy, budget())
      } catch {
        // Card may have been removed while the turn finished; omit standing fields so client falls back if needed.
      }
      return Stream.succeed<PublicEvent>({
        kind: "synced",
        story: { ...stored, ...activity() },
        revision: session.revision(),
        ...standingInfo,
      })
    }),
  )
}
