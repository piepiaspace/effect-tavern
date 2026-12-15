// The card-author skill's complete view example (skills/card-author/examples/status-view.yaml) stays valid:
// zero lint diagnostics, its scenario plays, and `previewFrontendViews` projects its views cleanly.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { validateCard } from "../src/author.ts"
import { previewFrontendViews } from "../src/frontend/project.ts"
import { resolve as resolveLayer } from "../src/layer.ts"
import { NodeId } from "../src/ids.ts"
import { compileState } from "../src/state.ts"
import { parseCard } from "../support/author.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { runScenario } from "../support/scenario.ts"
import { viewNode } from "../support/view-node.ts"

const dir = resolve(import.meta.dirname, "../../../skills/card-author/examples")
const checked = validateCard(parseCard(readFileSync(resolve(dir, "status-view.yaml"), "utf8")), {
  preparePure: bunPreparePure,
})

test("The `hud` and `radio` views project state, meta, derived, and media cleanly on turn 2", async () => {
  assert.deepEqual(checked.diagnostics, [])
  const card = checked.card!
  const theaters = resolveLayer(card, plain).theaters
  const results = await runScenario(
    card,
    Bun.YAML.parse(readFileSync(resolve(dir, "status-view.scenario.yaml"), "utf8")),
  )
  assert.equal(results.length, 2)
  const last = results[1]
  const reports = previewFrontendViews({
    views: card.views ?? [],
    node: {
      id: NodeId.make(2),
      parent: NodeId.make(1),
      input: { text: "" },
      invocations: [],
      prose: "",
      theater: last.theaters,
      end: undefined as never,
      deliverySummary: [],
      changeSummary: { patches: 0, deliveries: 0, theaters: 0 },
      state: last.state,
      latestContext: { state: last.state, derived: { supply_total: 9 } },
    },
    theaters,
    compiledState: compileState(card.state),
    names: card.names ?? {},
    catalogs: card.catalogs,
    head: true,
  })
  const hud = reports.find((r) => r.id === "hud")!
  const radio = reports.find((r) => r.id === "radio")!
  assert.equal(hud.mounted, true)
  assert.equal(radio.mounted, true)
  assert.deepEqual(hud.snapshot?.value, ["请护林员进屋", "把门关上", "重新点灯"])
  assert.equal(hud.snapshot?.meta["/warmth"]?.band, "warm")
  assert.equal(hud.snapshot?.meta["/warmth"]?.bandLabel, "稳定")
  assert.equal(hud.snapshot?.meta["/warmth"]?.ratio, 0.6)
  assert.equal(hud.snapshot?.derived.supply_total, 9)
  assert.equal(Array.isArray(radio.snapshot?.value) ? radio.snapshot.value.length : -1, 2)
  assert.equal((radio.snapshot?.state as { weather?: string } | undefined)?.weather, "晴")
  assert.equal(radio.snapshot?.media.catalogs.faces?.stranger?.id, "stranger")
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
