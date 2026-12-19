// The node `card view --views` reads a card's views on, built the way the reader gets it: a real session on the fake
// model (scenario.ts), projected by the session's own `timelineNode` and drawn by `cardView`'s compiled views, layer and
// catalogs; and the story before its first turn, its guards judged by the session's own `timeline().empty`. Nothing here
// re-derives the projection.
import { committed } from "./perform.ts"
import type { Card } from "../src/card.ts"
import type { Layer } from "../src/layer.ts"
import * as Log from "../src/log.ts"
import { cardView } from "../src/session.ts"
import { prepareCard } from "../src/assembly.ts"
import { overrides } from "../src/view.ts"
import type { FrontendPreviewInput } from "../src/frontend/project.ts"
import { plain } from "./rows.ts"
import { bunPreparePure } from "./sandbox.ts"
import { decodeScenario, playScenario } from "./scenario.ts"

export interface At {
  greeting?: number // the opening to read (default 0, none on a card without one: the empty story alone); not with a scenario
  state?: Record<string, string> // fields set on the node read, as the player's 改数值 does
  scenario?: unknown // a scenario value (card test's format): its last step's node, or `step`'s
  step?: number // 1-based
  pack?: Layer // optional writing pack mounted for the scenario run and view projection
}

/** The views' input at the node read (none on a card with no opening and no scenario: its story starts empty), and the
 *  same story before its first turn (`empty`, the input with no node), what a reader shows before any opening. */
export const viewNode = async (
  card: Card,
  at: At = {},
): Promise<FrontendPreviewInput & { where: string; readonly before?: FrontendPreviewInput }> => {
  if (!card.views?.length) throw new Error(`${card.id} declares no views: there is nothing to preview`)
  let session: Awaited<ReturnType<typeof playScenario>>["session"]
  let where: string
  if (at.scenario !== undefined) {
    if (at.greeting !== undefined)
      throw new Error("--greeting reads an opening; a scenario names its own opening (its greeting key)")
    const steps = decodeScenario(at.scenario).steps
    const count = Array.isArray(steps) ? steps.length : 0
    const upTo = at.step ?? count
    if (!Number.isInteger(upTo) || upTo < 1 || upTo > count)
      throw new Error(
        count
          ? `--step ${at.step}: the scenario has ${count} step(s); give 1 to ${count}`
          : "the scenario has no steps: a view is read on the node a step leaves",
      )
    ;({ session } = await playScenario(card, at.scenario, { upTo, check: false, ...(at.pack && { pack: at.pack }) }))
    where = `after scenario step ${upTo} of ${count}`
  } else {
    if (at.step !== undefined) throw new Error("--step picks a step of a scenario: give --scenario with it")
    const i = at.greeting ?? (card.greetings.length ? 0 : undefined)
    if (i !== undefined && !card.greetings[i])
      throw new Error(
        card.greetings.length
          ? `--greeting ${i}: the card has ${card.greetings.length} opening(s), 0 to ${card.greetings.length - 1}`
          : `--greeting ${i}: ${card.id} has no opening; its story starts empty`,
      )
    ;({ session } = await playScenario(card, { ...(i !== undefined && { greeting: i }), steps: [] }))
    where = i === undefined ? "an empty story" : `opening ${i}`
  }
  const head = session.log.head
  if (head !== null) {
    const patches = overrides(session.compiledState, session.node(head).state, at.state)
    if (patches.length) committed(session.perform({ kind: "setField", node: head, patches: patches }))
  } else if (at.state) throw new Error("--state sets fields on a turn: an empty story has none")
  const history = Log.path(session.log).map((t) => session.timelineNode(t.id))
  const prepared = prepareCard(card, 0, undefined, { preparePure: bunPreparePure })
  const view = cardView(prepared, at.pack ? { pack: at.pack } : plain)
  const base: FrontendPreviewInput = {
    views: view.views ?? [],
    theaters: view.layer.theaters,
    compiledState: session.compiledState,
    names: view.layer.names,
    catalogs: view.catalogs,
    head: true,
    greetings: card.greetings.length,
    empty: session.timeline().empty,
  }
  if (head === null) return { ...base, where }
  const node = history.at(-1) ?? session.timelineNode(head)
  return { ...base, node, history, where, ...(at.scenario === undefined && { before: base }) }
}
