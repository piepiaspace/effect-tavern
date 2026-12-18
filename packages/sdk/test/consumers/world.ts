// Level 2, an outside app's world: a card's state, its code and its storybook compiled once, then stepped with no model
// and no story.
import { createWorld, type WorldSource } from "@effect-tavern/sdk/world"

export const walk = async (source: WorldSource, steps: number) => {
  const world = await createWorld(source)
  let state = world.initial
  let knots = world.story({ state }).activeKnots
  const told: string[] = []
  for (let node = 1; node <= steps; node++) {
    const out = world.act({ state, action: { type: "step" }, node, activeKnots: [...knots] })
    state = out.state
    knots = out.activeKnots ?? knots
    told.push(...(out.narrative ?? []))
  }
  return { state, knots, told, derived: world.derive(state) }
}
