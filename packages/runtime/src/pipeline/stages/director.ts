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
const Motifs = Schema.Struct({ motifs: Schema.optionalKey(Schema.Array(Schema.String)) })
const EditorialNotes = Schema.Struct({ ...StageNotebook.fields, ...Motifs.fields })
const DEVIATION =
  "Does the player's new input sharply redirect the story away from the previous scene, stage directions or established outline? Answer yes only for a material change of course that needs fresh direction. An ordinary continuation, pause or stylistic request is no."

/** A turn consumes the preceding direction once. Outline and offscreen progress can outlive quiet turns
 *  and transcript cuts. A player's replacement is authoritative for every field, even when empty. */
const branchNotebook = (path: readonly Turn[], nextDirection?: string): StageNotebook | undefined => {
  let beats: StageNotebook["beats"]
  let offscreen: StageNotebook["offscreen"]
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i]
    if (beats === undefined && node.notebook?.beats !== undefined) beats = node.notebook.beats
    if (offscreen === undefined && node.notebook?.offscreen !== undefined) offscreen = node.notebook.offscreen
    if (node.notebookEdited || (beats !== undefined && offscreen !== undefined)) break
  }
  return nextDirection || beats?.length || offscreen?.length
    ? {
        ...(nextDirection && { nextDirection }),
        ...(beats?.length && { beats }),
        ...(offscreen?.length && { offscreen }),
      }
    : undefined
}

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
      state,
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
    boundary: boolean,
  ) =>
    Effect.gen(function* () {
      const parent = !boundary ? path.at(-1) : undefined
      const ready = parent?.notebook?.nextDirection
      if (!spec) return ready
      const notebook = branchNotebook(path, ready)
      const first = !parent || (!parent.notebook && parent.parent === null && !parent.input.text && !parent.input.note)
      if (!first && !lookedUp) {
        const material = [
          tag("scene", prose(parent)),
          playbook && tag("playbook", playbook),
          notebook && tag("notebook", JSON.stringify(notebook)),
          tag("input", [input.text, input.note].filter(Boolean).join("\n")),
        ]
          .filter(Boolean)
          .join("\n\n")
        const deviated = yield* calls.decisionPass(
          emit,
          "direct",
          material,
          { deviation: { type: "boolean", instructions: DEVIATION } },
          (answers) => {
            const p = probabilityOf(answers.deviation)
            return { lines: [{ label: DEVIATION, p, band: [HI, HI] }], ...(p !== null && { value: p > HI }) }
          },
          { semantic: true },
        )
        if (!deviated) return ready
      }
      const result = yield* calls.obj(
        emit,
        "direct",
        Direction,
        guide(boundary ? [] : recentScenes(epoch(path)), state, input, notebook, recalled),
      )
      return result.nextDirection?.trim() || undefined
    })

  /** Nodes are immutable and replaced on amendment. Compare the captured branch, including the anchor's notebook,
   *  and the assembly immediately before the synchronous write, even if a provider returns after cancellation. */
  const prepareNotebook = (nodeId: NodeId, active: () => boolean): Events | undefined => {
    const path = story.chain(nodeId)
    const node = path.at(-1)!
    if (node.end !== "end" || (node.stages?.record && node.stages.record.status !== "committed")) return
    const history = recentScenes(epoch(path))
    const review = history.length >= 3 && scene.layer().polish?.echo !== false
    const direct = !!spec && !node.notebookEdited
    // Free chat can inherit a lexicon. A dormant rule alone never starts a model call.
    if (!direct && (!review || (node.rawProse === undefined && !calls.hasDecision()))) return
    const current = () => active() && path.every((t) => story.held.log.nodes.get(t.id) === t)
    return emitting(
      (emit) =>
        Effect.gen(function* () {
          const state = scene.derived.at(path).context()
          const inherited = direct ? branchNotebook(path.slice(0, -1)) : undefined
          const notes: typeof EditorialNotes.Type = yield* calls.obj(
            emit,
            "direct",
            direct ? (review ? EditorialNotes : StageNotebook) : Motifs,
            direct
              ? guide(history, state, node.input, inherited, node.deliveries, review ? "review" : "notebook")
              : calls.ask(state, node.input, { stage: "direct", sleep: "motifs", history }),
          )
          const direction = notes.nextDirection?.trim()
          const progress = notes.beats?.map((s) => s.trim()).filter(Boolean)
          const movements = notes.offscreen?.map((s) => s.trim()).filter(Boolean)
          const motifs = review ? [...new Set(notes.motifs?.map((s) => s.trim()).filter(Boolean))] : []
          const notebook: StageNotebook = {
            ...(direction && { nextDirection: direction }),
            ...(progress !== undefined && (progress.length > 0 || inherited?.beats?.length) && { beats: progress }),
            ...(movements !== undefined &&
              (movements.length > 0 || inherited?.offscreen?.length) && { offscreen: movements }),
          }
          const changeSet = {
            ...(Object.keys(notebook).length && { notebook }),
            ...(motifs.length && { motifs }),
          }
          // A quiet turn adds nothing to the branch. Rerecord already invalidated the machine's previous outputs.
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
