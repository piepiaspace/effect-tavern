// The wire's events applied to the open story (`apply`) the moment they arrive: the store is where the story stands,
// its prose as far as it has come; how fast the native reader draws that prose is the reader's own (reveal.ts). With
// the turn's end put away (`settle`, `clear`, `dismiss`).
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { Revision } from "@effect-tavern/runtime/src/revision.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import { registry } from "./atom.ts"
import { cancelRevise, landRevise, revising, withdraw } from "./composition.ts"
import { stories } from "./library.ts"
import { latest } from "./reading-line.ts"
import {
  revision as storyRevision,
  demanded,
  draft,
  draftText,
  error,
  type Id,
  log,
  lost,
  openStreams,
  runNode,
  runPlan,
  stage,
  type Wire,
} from "./turn-state.ts"

let written: Id | null = null // the node the run in flight wrote pending, its draft streaming over it
export const updateTimeline = (e: L.Change<Node> & { updated?: readonly Node[]; revision?: Revision }) => {
  if (e.revision !== undefined) registry.set(storyRevision, e.revision)
  registry.update(log, (l) => {
    const next = L.apply(l, e)
    if (!e.updated?.length) return next
    const nodes = new Map(next.nodes)
    for (const n of e.updated) nodes.set(n.id, n)
    return { ...next, nodes }
  })
  const revised = registry.get(revising)
  if (revised && !registry.get(log).nodes.has(revised.node)) cancelRevise()
}

/** The open story's row in the listing as its stream says (a stage, or the turn over): the server writes `busy` too,
 *  but the client reads it again only at a stream's end or the sidebar's poll, and a tab's dot must not wait. A story
 *  left mid-turn keeps its row as it was until the next listing. */
export const running = (phase: Phase | null): void =>
  registry.update(stories, (l) =>
    l?.current == null
      ? l
      : { ...l, stories: l.stories.map((s) => (s.id === l.current && s.busy !== phase ? { ...s, busy: phase } : s)) },
  )
/** One event of the open story's stream, applied the moment it arrives. */
export const apply = (e: Wire): void => {
  switch (e.kind) {
    case "streamEnd":
      // the stage goes first: a read below flushes, and a demand released while its stage still showed would read as
      // a turn in flight and unmount the head's `latest` views
      registry.set(stage, null)
      registry.set(runNode, null)
      if (!registry.get(error)) {
        registry.set(demanded, null)
        // the run ended with a draft nothing landed (withdrawn before its node was written): the line back in its box
        if (registry.get(draft)) {
          withdraw()
          clearDraft()
        }
      }
      running(null)
      return
    case "plan": // the plan the turn froze: what the story runs until the run is over (turn-state.ts `storyPlan`)
      registry.set(runPlan, e.plan)
      return
    case "attach":
      // the turn as it stands: its prose so far, the live deltas on from there. `fresh` is the server's: an act's line
      // that fails from here goes back in the box, a swipe's or an edit's is already on its node.
      if (e.draft) {
        const { text, ...meta } = e.draft
        const own = registry.get(draft) // the same turn, sent from here: what it was sent with is this client's alone
        registry.set(
          draft,
          own?.composition && own.parent === meta.parent
            ? { ...meta, composition: own.composition, revision: own.revision }
            : meta,
        )
        registry.set(draftText, text)
      } else {
        landRevise()
        registry.set(draft, null)
        registry.set(draftText, "")
      }
      registry.set(stage, e.phase)
      registry.set(runNode, e.node ?? null)
      written = e.node !== undefined && registry.get(log).nodes.get(e.node)?.proseStatus === "pending" ? e.node : null
      if (written !== null) landRevise()
      running(e.phase)
      return
    case "stage": {
      registry.set(stage, e.phase)
      running(e.phase)
      // A narrate names where its prose streams: the run's own draft (an act's line, its invocations) over the node it
      // wrote pending; a passage, its draft landed, starts a new draft under its parent. A narrate without a target
      // (session.ts prefill resume) and appends to the prose already written.
      if (e.phase === "narrate") {
        const target = e.draft
        if (target) {
          const open = registry.get(draft)
          registry.set(draft, open ? { ...open, thinking: undefined } : { parent: target.parent, input: target.input })
          registry.set(draftText, "")
        }
      }
      return
    }
    case "delta":
      if (e.part.type === "reasoning-delta") {
        const d = registry.get(draft)
        if (d && !d.thinking && !registry.get(draftText))
          registry.update(draft, (cur) => (cur ? { ...cur, thinking: true } : cur))
      }
      if (e.part.type === "text-delta" && e.part.text) {
        const d = registry.get(draft)
        if (d) {
          if (d.thinking) registry.update(draft, (cur) => (cur ? { ...cur, thinking: undefined } : cur))
          const chunk = e.part.text
          registry.update(draftText, (t) => t + chunk)
        }
      }
      return
    case "change": {
      const id = e.node?.id
      updateTimeline(e)
      written = e.node?.proseStatus === "pending" ? e.node.id : id === written ? null : written
      if (id !== undefined && registry.get(openStreams)) registry.set(runNode, id)
      // written before its first call: the draft streams on over it until it lands (App.tsx draws it in its place)
      if (e.node && id === written) {
        // a move with no line put up no draft: its node, once it owes prose, opens it (story-turn.ts `reduce` alike)
        if (!registry.get(draft)) {
          registry.set(draft, { parent: e.node.parent, input: e.node.input })
          registry.set(draftText, "")
        }
        return landRevise()
      }
      if (id !== undefined || !registry.get(draft)) {
        landDraft()
        if (!registry.get(openStreams)) {
          registry.set(stage, null)
          running(null)
        }
      }
      return
    }
    case "error": {
      const phase =
        e.phase ??
        registry.get(stage) ??
        (registry.get(latest)?.node.stages?.record?.status === "failed" ? "record" : undefined)
      const { kind: _, phase: __, ...failure } = e
      registry.set(error, {
        ...failure,
        ...(phase && { phase }),
        ...(registry.get(runNode) !== null && { node: registry.get(runNode)! }),
      })
      registry.set(stage, null)
      registry.set(runNode, null)
      running(null)
      withdraw()
      return
    }
  }
}

const clearDraft = (): void => {
  registry.set(draft, null)
  registry.set(draftText, "")
  registry.set(lost, false)
}
const landDraft = (): void => {
  landRevise()
  clearDraft()
  registry.set(error, null)
}
const clearTurn = (): void => {
  written = null
  registry.set(runPlan, null)
  registry.set(stage, null)
  registry.set(runNode, null)
  registry.set(demanded, null)
}
/** The turn put away with nothing landed. */
export const clear = (): void => {
  clearTurn()
  clearDraft()
}
/** The story was left or the server confirmed that its turn ended. */
export const settle = (): void => {
  clearTurn()
  landDraft()
}
/** The ghost of a failed turn put away. */
export const dismiss = (): void => {
  registry.set(demanded, null)
  registry.set(draft, null)
  registry.set(draftText, "")
  registry.set(error, null)
}
