import { Effect, Schema } from "effect"
import type { NodeId } from "../../ids.ts"
import { HI, probabilityOf } from "../../decision.ts"
import { epoch } from "../../history.ts"
import { lines } from "../../names.ts"
import { StageNotebook, prose, type Input } from "../../journal.ts"
import { tag } from "../../request.ts"
import type { DeliverySnapshot } from "../../context.ts"
import type { callsFor } from "../calls.ts"
import { emitting, type Emit } from "../events.ts"
import type { Reading, Scene } from "../scene.ts"
import type { StoryLog } from "../story.ts"
import type { Events, Turn } from "../../session.ts"

const Direction = Schema.Struct({ nextDirection: Schema.optionalKey(Schema.String) })
const EditorialNotes = Schema.Struct({
  ...StageNotebook.fields,
  motifs: Schema.optionalKey(Schema.Array(Schema.String)),
})

const recentScenes = (path: readonly Turn[]) => {
  const scenes: { input: string; prose: string }[] = []
  for (let i = path.length - 1; i >= 0 && scenes.length < 5; i--) {
    const text = prose(path[i])
    if (text.trim()) scenes.push({ input: path[i].input.text, prose: text })
  }
  return scenes.reverse()
}

export const directorFor = (scene: Scene, story: StoryLog, calls: ReturnType<typeof callsFor>) => {
  const spec = scene.card.director
  const playbook = typeof spec === "object" ? scene.named(spec.playbook) : undefined
  const guide = (
    history: ReturnType<typeof recentScenes>,
    state: Reading["pre"],
    input: Input,
    notebook: StageNotebook | undefined,
    recalled: readonly DeliverySnapshot[],
    sleep?: "notebook" | "review",
  ) =>
    calls.ask(state, input, {
      stage: "direct",
      sleep,
      playbook,
      rules: lines(scene.card.guard, scene.layer().names),
      history,
      state: JSON.stringify(state),
      notebook,
      recalled: recalled.map((entry) => entry.text),
    })

  const direction = (
    emit: Emit,
    path: readonly Turn[],
    state: Reading["pre"],
    input: Input,
    recalled: readonly DeliverySnapshot[],
    lookedUp: boolean,
  ) =>
    Effect.gen(function* () {
      const parent = path.at(-1)
      const notebook = parent?.notebook
      const ready = notebook?.nextDirection
      if (!spec) return ready
      const first = !notebook && (!parent || (path.length === 1 && !parent.input.text && !parent.input.note))
      if (!first && !lookedUp) {
        const criterion = typeof spec === "object" && spec.deviationJudge?.trim()
        if (!criterion || !ready) return ready
        const material = [
          tag("scene", prose(parent)),
          tag("stage_directions", ready),
          tag("input", [input.text, input.note].filter(Boolean).join("\n")),
        ].join("\n\n")
        const deviated = yield* calls.decisionPass(
          emit,
          "direct",
          material,
          { deviation: { type: "boolean", instructions: scene.named(criterion) } },
          (answers) => {
            const p = probabilityOf(answers.deviation)
            return { lines: [{ label: criterion, p, band: [HI, HI] }], value: p !== null && p > HI }
          },
          { semantic: true },
        )
        if (!deviated) return ready
      }
      const result = yield* calls.obj(
        emit,
        "direct",
        Direction,
        guide(recentScenes(path), state, input, notebook, recalled),
      )
      return result.nextDirection?.trim() || undefined
    })

  /** Nodes are immutable and replaced on amendment. Compare the captured branch, including the anchor's notebook,
   *  and the assembly immediately before the synchronous write, even if a provider returns after cancellation. */
  const prepareNotebook = (nodeId: NodeId, active: () => boolean): Events | undefined => {
    const path = story.chain(nodeId)
    const node = path.at(-1)!
    if (node.end !== "end" || (node.stages?.record && node.stages.record.status !== "committed")) return
    const current = () => active() && path.every((t) => story.held.log.nodes.get(t.id) === t)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const state = scene.derived.at(path).context()
          const recent = epoch(path)
          const history = recentScenes(recent)
          const review = history.length >= 3
          const notes: typeof EditorialNotes.Type = yield* calls.obj(
            emit,
            "direct",
            review ? EditorialNotes : StageNotebook,
            guide(history, state, node.input, recent.at(-2)?.notebook, node.deliveries, review ? "review" : "notebook"),
          )
          const direction = notes.nextDirection?.trim()
          const progress = notes.beats?.filter((s) => s.trim())
          const movements = notes.offscreen?.filter((s) => s.trim())
          const motifs = review ? [...new Set(notes.motifs?.map((s) => s.trim()).filter(Boolean))] : []
          const notebook = {
            ...(direction && { nextDirection: direction }),
            ...(progress?.length && { beats: progress }),
            ...(movements?.length && { offscreen: movements }),
          }
          const changeSet = {
            ...(Object.keys(notebook).length && { notebook }),
            ...(motifs.length && { motifs }),
          }
          // A quiet rerecord leaves an existing notebook (including a player edit) intact.
          if (!Object.keys(changeSet).length || !current()) return
          const change = scene.amend(nodeId, (cur) => ({ node: { ...cur, ...changeSet }, fold: false }), emit)!
          yield* emit({ kind: "change", ...change })
        }),
      (left) => {
        if (left.length && current()) story.file(nodeId, left)
      },
    )
  }
  return { direction, prepareNotebook }
}
