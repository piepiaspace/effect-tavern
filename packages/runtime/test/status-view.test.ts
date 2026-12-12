// The card-author skill's complete view example (skills/card-author/examples/status-view.yaml, #248) stays valid: the
// gate passes it with no diagnostic at all (no error, no warning), its scenario plays, and the scripted theater values
// reach the bindings its `radio` view reads, so the example a creator copies from never renders empty.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { validateCard } from "../src/author.ts"
import { resolve as resolveLayer } from "../src/layer.ts"
import { compileState } from "../src/state.ts"
import { compileCardViews } from "../src/view-template.ts"
import { readPath, viewBindings } from "../src/view-bindings.ts"
import { parseCard } from "../support/author.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { runScenario } from "../support/scenario.ts"
import { viewNode } from "../support/view-node.ts"

const dir = resolve(import.meta.dirname, "../../../skills/card-author/examples")
const checked = validateCard(parseCard(readFileSync(resolve(dir, "status-view.yaml"), "utf8")), {
  preparePure: bunPreparePure,
})
test("The `radio` view on the second turn: two rows, each with a picture from the `faces` catalog", async () => {
  assert.deepEqual(checked.diagnostics, [])
  const card = checked.card!
  const theaters = resolveLayer(card, plain).theaters
  const results = await runScenario(
    card,
    Bun.YAML.parse(readFileSync(resolve(dir, "status-view.scenario.yaml"), "utf8")),
  )
  assert.equal(results.length, 2)
  // The `radio` view on the second turn: two rows, each with a picture from the `faces` catalog.
  const views = compileCardViews(card.views)
  const radio = views.find((v) => v.id === "radio")!
  const last = results[1]
  const bindings = viewBindings({
    view: radio,
    node: { id: 2, state: last.state, theater: last.theaters },
    theaters,
    names: card.names,
  })
  assert.equal(readPath(bindings.scope, "value.length"), 2)
  assert.equal(readPath(bindings.scope, "state.weather"), "晴")
  assert.deepEqual(bindings.image("faces:voice.face", { voice: "value.1" }), {
    kind: "illustration",
    nodeId: 2,
    catalog: "faces",
    item: "stranger",
  })
  // The `hud` consumes the composer options: one consumed product, so `value` is the list its buttons fill from.
  // It also reads `meta.*` (bands/ratio), `derived.*` (world table sum), and `consts.*` (static quick actions).
  const hud = views.find((v) => v.id === "hud")!
  const hudScope = viewBindings({
    view: hud,
    node: { id: 2, state: last.state, theater: last.theaters },
    compiledState: compileState(card.state),
    theaters,
    names: card.names,
    context: { derived: { supply_total: 9 } },
  }).scope
  assert.deepEqual(readPath(hudScope, "value"), ["请护林员进屋", "把门关上", "重新点灯"])
  assert.equal(readPath(hudScope, "meta.warmth.band"), "warm")
  assert.equal(readPath(hudScope, "meta.warmth.bandLabel"), "稳定")
  assert.equal(readPath(hudScope, "meta.warmth.ratio"), 0.6)
  assert.equal(readPath(hudScope, "derived.supply_total"), 9)
  assert.equal(readPath(hudScope, "consts.chores.0.label"), "添一块柴")
})

test("card view --views prepares card logic before projecting views", async () => {
  const input = await viewNode(checked.card!)
  assert.deepEqual(
    input.views.map((view) => view.id),
    ["hud", "radio"],
  )
})

test("The minimal starter template also passes validation with zero diagnostics", () => {
  const starter = validateCard(parseCard(readFileSync(resolve(dir, "starter.yaml"), "utf8")), {
    preparePure: bunPreparePure,
  })
  assert.deepEqual(starter.diagnostics, [])
})
