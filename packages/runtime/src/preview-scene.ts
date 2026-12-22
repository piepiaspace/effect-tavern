import { expandGreeting, shownGreeting, type Card } from "./card.ts"
import { branchOf } from "./capabilities/transcript.ts"
import { NodeId } from "./ids.ts"
import type { Turn } from "./journal.ts"
import { expand, type Names } from "./names.ts"
import type { PreviewScene } from "./preview-request.ts"
import { Rejected } from "./rejected.ts"
import { StateError, type CompiledState } from "./state.ts"
import { activeKnotProblem } from "./storybook.ts"

/** The world as supplied and the transcript as narrated. No greeting, settlement or model decision is replayed. */
export const previewScene = (
  scene: PreviewScene,
  greetingIndex: number | null | undefined,
  card: Card,
  compiled: CompiledState,
) => {
  if (greetingIndex !== undefined)
    throw new Rejected({ message: "scene replaces the opening. Leave out the opening index." })
  const { activeKnots, history = [], events = [] } = scene
  if (activeKnots) {
    const problem = activeKnotProblem(card.storybook, activeKnots)
    if (problem) throw new Rejected({ message: "scene.activeKnots " + problem })
  }
  for (const [i, turn] of history.entries()) {
    if (turn.id < 0 || (i > 0 && turn.id <= history[i - 1].id))
      throw new Rejected({
        message: `scene.history[${i}].id must be nonnegative and increase along the transcript`,
      })
  }
  let state
  try {
    state = compiled.validate(scene.state)
  } catch (e) {
    if (e instanceof StateError) throw new Rejected({ message: "scene.state: " + e.message })
    throw e
  }
  const note =
    (history.length ? "Only the supplied transcript is used." : "No history or greeting is included.") +
    " Past lore deliveries, notes and model decisions are not reconstructed."
  return { path: branchOf(history), state, events, activeKnots, note }
}

export const staticGreetingTurn = (
  card: Card,
  names: Names,
  greetingIndex: number,
): {
  turn?: Turn
  patches?: (typeof card.greetings)[number]["patches"]
  events?: (typeof card.greetings)[number]["events"]
  note?: string
} => {
  const g = card.greetings[greetingIndex]
  if (!g) return {}
  const note = g.note?.trim() ? expand(g.note, names) : ""
  if (g.text?.trim() && !note) {
    const text = expand(g.text, names)
    const turn: Turn = {
      id: NodeId.make(0),
      parent: null,
      seed: 0,
      input: { text: "" },
      read: [],
      deliveries: [],
      proseStatus: "supplied",
      reply: [{ type: "text", text }],
      ...((g.patches?.length || g.events?.length) && { pre: { patches: g.patches ?? [], events: g.events ?? [] } }),
      theaters: {},
    }
    return { turn }
  }
  return { patches: g.patches, events: g.events, note: note || undefined }
}

export const previewGreetings = (card: Card, names: Names) =>
  card.greetings.map((g, index) => {
    const shown = expandGreeting(shownGreeting(g), names)
    return {
      index,
      label: shown.title || shown.text.split("\n")[0]?.slice(0, 60) || `Opening ${index + 1}`,
      noteOnly: !!shown.narrated,
    }
  })
