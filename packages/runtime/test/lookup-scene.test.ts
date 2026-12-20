// Lookup reads where the story stands (context-engine/shared.ts `lastScene`): the model transcript's last scene and
// what the world's steps told since, never the last prose alone. The code-mode host's history reads the same told
// lines. Motifs and polish stay on prose.
import { laid } from "../support/perform.ts"
import { IN_PROCESS } from "../src/catalog/op.ts"
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { lastScene, recentScenes } from "../src/context-engine/shared.ts"
import { createMemoryEvidencePort } from "../src/context-engine/memory-port.ts"
import { prose } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { makeSession, outcome } from "../src/session.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { lookupOp } from "../src/capabilities/lookup.ts"
import { routed } from "../src/capabilities/router.ts"
import { chat, full, recordingPlayer } from "./cards/index.ts"

const SCENE = "院中只剩风声，同伴靠在廊柱下。"
/** The wuxia card, its lore offered on every turn, and a walk whose steps tell what they found. */
const walker: Card = {
  ...full,
  lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)),
  logic: `
    export function act(state, action) {
      const n = action.payload
      return { state, narrative: n === 20 ? "第20步：恶龙倒在桥头。" : "第" + n + "步：雾里没有动静。" }
    }
  `,
}
const said = (call: FakeCall) => call.prompt.map(fakeText).join("\n")

it.effect("after twenty steps with no prose, the scene lookup reads is where they reached, not where they left", () =>
  Effect.gen(function* () {
    const model = fake((o) => {
      const d = readStage(o)
      return d.phase === "narrate" ? { text: SCENE } : defaultAnswer(d, { options: [] })
    })
    const S = makeSession({
      card: walker,
      rows: () => recordingPlayer,
      model: () => model,
      preparePure: bunPreparePure,
    })
    const root = laid(S, walker.greetings[0]).node!
    let at = (yield* outcome(S.perform({ kind: "advance", parent: root.id, input: { text: "我拔剑。" } }))).id
    const steps = Array.from({ length: 20 }, (_, i) => i + 1)
    yield* Effect.forEach(
      steps,
      (i) =>
        outcome(
          S.perform({ kind: "advance", parent: at, action: { type: "step", payload: i }, stages: { narrate: false } }),
        ).pipe(Effect.map((t) => void (at = t.id))),
      { discard: true },
    )
    const path = Log.chain(S.log, at)

    // the transcript's last exchange, then one interlude of everything the steps told
    const scene = lastScene(path)
    assert.deepEqual(
      scene.map((s) => [s.kind, s.told.length]),
      [
        ["exchange", 0],
        ["interlude", 20],
      ],
    )
    assert.deepEqual(scene[0].kind === "exchange" && [scene[0].line, scene[0].prose], ["我拔剑。", SCENE])
    // motifs and polish read prose alone: the steps are passed over, and they push no scene out
    assert.deepEqual(
      recentScenes(path).map((s) => s.prose),
      [prose(S.log.nodes.get(root.id)!), SCENE],
    )

    // the code-mode host's history window reads the same told lines
    const port = createMemoryEvidencePort(() => S.log)
    const win = port.readHistoryWindow({ anchorNodeId: at, aroundNodeId: at, before: 1, after: 0 })
    assert.deepEqual(
      win.turns.map((t) => [t.prose, t.told]),
      [
        ["", ["第19步：雾里没有动静。"]],
        ["", ["第20步：恶龙倒在桥头。"]],
      ],
    )
  }),
)

const entry = (id: string, body: string): Card["lore"][number] => ({
  id,
  title: body,
  layers: [body],
  unlock: { all: [] },
  offer: { any: [] },
})

it.effect("the lookup model reads the last scene, then what the steps told since, as an interlude", () =>
  Effect.gen(function* () {
    // more entries than a catalog lists whole: the lookup model is asked
    const card: Card = {
      ...chat,
      lore: [entry("bridge", "The bridge."), ...Array.from({ length: 257 }, (_, i) => entry(`f${i}`, "Filler."))],
      theaters: [],
    }
    let doc = ""
    const model = fake((o) => {
      doc ||= said(o)
      return { text: JSON.stringify({ deliver: [] }) }
    })
    const turns = [
      { id: 0, input: "我拔剑。", prose: SCENE },
      ...Array.from({ length: 20 }, (_, i) => ({ id: i + 1, told: [`第${i + 1}步。`], prose: "" })),
    ]
    yield* routed(lookupOp.run({ card, turns, input: { text: "桥头那是什么？" } }, IN_PROCESS), { model })
    const scene = doc.indexOf(SCENE)
    const told = doc.indexOf("<world_interlude>\n第1步。")
    assert.ok(scene >= 0 && told > scene, doc)
    assert.ok(doc.includes("第20步。"))
  }),
)
