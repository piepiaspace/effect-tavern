// Wave 3 (Stage C) Context Engine invariants:
// 1. The recent transcript measured alone, the standing context counted beside it, Zone 4 deliveries in neither
// 2. Parent Turn.motifs projected into narrate Zone 4 (right of history cache breakpoint)
// 3. News-Only state projection + host.state.get("full" | "news") & host.state.diff(sinceNodeId?)
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import { test } from "vite-plus/test"
import { assemble, prepareCard } from "../src/assembly.ts"
import type { Card } from "../src/card.ts"
import { createOffstageHost } from "../src/context-engine/host.ts"
import { createMemoryContextPort } from "../src/context-engine/memory-port.ts"
import { makeDerived } from "../src/derived.ts"
import { windowBudget } from "../src/budget.ts"
import { NodeId, PackId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { previewNarrate } from "../src/preview.ts"
import { projectModelTranscript } from "../src/projection.ts"
import { prepareSandbox } from "../src/sandbox/index.ts"
import { makeSession, outcome } from "../src/session.ts"
import { compileState, newsState } from "../src/state.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const sandbox = await prepareSandbox(
  await Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).arrayBuffer(),
)

test("the window measures the transcript alone; the standing head is counted beside it, Zone 4 deliveries in neither", () => {
  const card: Card = {
    ...chat,
    fiction: [{ id: "f1", role: "system", text: "Standing world lore. ".repeat(40) }],
  }
  const A = assemble(prepareCard(card, 0), {})
  const D = makeDerived(() => A, {
    budget: (nonHistory) => windowBudget({ contextTokens: 3000 }, {}, nonHistory),
    hat: () => undefined,
  })
  const t0: Turn = {
    id: NodeId.make(0),
    parent: null,
    input: { text: "hi" },
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "hello" }],
    theaters: {},
  }
  const t0WithHugeDelivery: Turn = {
    ...t0,
    deliveries: [
      {
        resourceId: "r1" as never,
        title: "Big",
        text: "X".repeat(20_000),
        revision: "1",
        source: "card",
        residency: "turn",
      },
    ],
  }
  const wPlain = D.at([t0]).window()
  const wDelivered = D.at([t0WithHugeDelivery]).window()
  assert.equal(wPlain.tokens, projectModelTranscript([t0])[0].tokens, "the window holds the transcript's own tokens")
  assert.ok(wPlain.nonHistory > 200, "the standing head, the card's fiction in it, is counted beside the history")
  assert.deepEqual(
    [wDelivered.tokens, wDelivered.nonHistory],
    [wPlain.tokens, wPlain.nonHistory],
    "Zone 4 deliveries inflate neither: they are the turn's, counted when its request is assembled",
  )
  // a request that carries more than the standing cost only narrows the window
  assert.equal(D.at([t0]).window(5_000).nonHistory, 5_000)
  assert.equal(D.at([t0]).window(1).nonHistory, wPlain.nonHistory)
})

test("parent Turn.motifs are projected into narrate Zone 4 when echo is enabled and not on a boundary", async () => {
  const narratePrompts: FakeCall[] = []
  const model: Model = fake((call): FakeReply => {
    const doc = readStage(call)
    if (doc.phase === "narrate") {
      narratePrompts.push(call)
      return { text: "She stepped into the courtyard." }
    }
    return defaultAnswer(doc, { options: [] })
  })
  const s = makeSession({ card: chat, rows: () => ({}), model: () => model })
  const root = laid(s, { text: "A lantern flickered." }).node!.id
  // Attach active motifs onto root (as sleep/review would)
  ;(s.log.nodes as Map<NodeId, Turn>).set(root, {
    ...s.log.nodes.get(root)!,
    motifs: ["flickering lantern", "cold iron"],
  })

  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "Look up." } })))
  const call = narratePrompts.at(-1)!
  // Zone 4 is the system message immediately after the user input message
  const turnMsg = call.prompt.at(-1)!
  assert.equal(turnMsg.role, "system")
  assert.match(fakeText(turnMsg), /<avoid_motifs>/)
  assert.match(fakeText(turnMsg), /flickering lantern; cold iron/)

  // When echo suppression is disabled, motifs are not projected
  const sOff = makeSession({
    card: chat,
    rows: () => ({ pack: { id: PackId.make("p"), name: "p", polish: { echo: false } } }),
    model: () => model,
  })
  const r2 = laid(sOff, { text: "A lantern flickered." }).node!.id
  ;(sOff.log.nodes as Map<NodeId, Turn>).set(r2, { ...sOff.log.nodes.get(r2)!, motifs: ["flickering lantern"] })
  await Effect.runPromise(outcome(sOff.perform({ kind: "advance", parent: r2, input: { text: "Look up." } })))
  const offAll = narratePrompts.at(-1)!.prompt.map(fakeText).join("\n")
  assert.doesNotMatch(offAll, /<avoid_motifs>/)
})

test("newsState keeps non-zero initial state and zero transitions while collapsing dormant subtrees; host.state.diff hides private paths", async () => {
  const initial: Schema.Json = {
    hp: 100,
    act: 1,
    location: "码头",
    secret: { code: "hidden-init" },
    quests: {
      main: { active: false, step: 0 },
      side: { unlocked: false, items: [] },
    },
    flags: [],
  }
  const current: Schema.Json = {
    hp: 0,
    act: 1,
    location: "码头",
    secret: { code: "hidden-updated" },
    quests: {
      main: { active: true, step: 0 },
      side: { unlocked: false, items: [] },
    },
    flags: [],
  }
  // On untouched initial state: non-zero fields remain, dormant zero/empty subtrees collapse
  assert.deepEqual(newsState(initial, initial), {
    hp: 100,
    act: 1,
    location: "码头",
    secret: { code: "hidden-init" },
  })
  // Explicit transition to zero (hp: 100 -> 0) is preserved; dormant quests.main.step & quests.side collapse
  assert.deepEqual(newsState(initial, current), {
    hp: 0,
    act: 1,
    location: "码头",
    secret: { code: "hidden-updated" },
    quests: { main: { active: true } },
  })

  const compiled = compileState({
    schema: {
      type: "object",
      properties: {
        hp: { type: "number" },
        act: { type: "number" },
        location: { type: "string" },
        secret: {
          type: "object",
          "x-hidden": true,
          properties: { code: { type: "string" } },
        },
        quests: {
          type: "object",
          properties: {
            main: { type: "object", properties: { active: { type: "boolean" }, step: { type: "number" } } },
            side: {
              type: "object",
              properties: { unlocked: { type: "boolean" }, items: { type: "array", items: { type: "string" } } },
            },
          },
        },
        flags: { type: "array", items: { type: "string" } },
      },
    },
    initial,
  })
  const visibleCurrent = compiled.visibleState(current)
  assert.deepEqual(compiled.newsState(visibleCurrent), {
    hp: 0,
    act: 1,
    location: "码头",
    quests: { main: { active: true } },
  })

  const t0: Turn = {
    id: NodeId.make(0),
    parent: null,
    input: { text: "start" },
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "opening" }],
    record: {
      patches: [
        { op: "replace", path: "/hp", value: 90 },
        { op: "replace", path: "/secret/code", value: "hidden-step-0" },
      ],
      events: [],
    },
    theaters: {},
  }
  const t1: Turn = {
    ...t0,
    id: NodeId.make(1),
    parent: NodeId.make(0),
    record: {
      patches: [
        { op: "replace", path: "/hp", value: 0 },
        { op: "replace", path: "/secret/code", value: "hidden-updated" },
        { op: "replace", path: "/quests/main/active", value: true },
      ],
      events: [],
    },
  }
  const log = Log.of({ nodes: [t0, t1], head: t1.id })
  const host = createOffstageHost({
    anchorNodeId: t1.id,
    anchorPath: [t0, t1],
    evidence: createMemoryContextPort(() => log, new Map()),
    notes: new Map(),
    state: visibleCurrent,
    compiled,
    projectState: compiled.visibleState,
    derived: {},
  })

  const res = await Effect.runPromise(
    sandbox.runCodeModeEffect(
      `
        const full = host.state.get();
        const news = host.state.get("news");
        const lastDiff = await host.state.diff();
        const sinceInit = await host.state.diff(null);
        const since0 = await host.state.diff(0);
        let badMode = false;
        try { host.state.get("bogus"); } catch (e) { badMode = true; }
        let offBranch = false;
        try { await host.state.diff(999); } catch (e) { offBranch = true; }
        return { full, news, lastDiff, sinceInit, since0, badMode, offBranch };
      `,
      host.tools,
      new AbortController().signal,
      { snapshot: host.snapshot },
    ),
  )
  const val = res.value as Record<string, unknown>
  assert.deepEqual(val.full, visibleCurrent)
  assert.deepEqual(val.news, { hp: 0, act: 1, location: "码头", quests: { main: { active: true } } })
  assert.deepEqual(val.lastDiff, val.since0)
  const diffPaths = (val.sinceInit as { path: string }[]).map((op) => op.path)
  assert.ok(diffPaths.includes("/hp") && diffPaths.includes("/quests/main/active"))
  assert.ok(!diffPaths.some((p) => p.includes("secret")), "hidden paths never leak or crash host.state.diff")
  assert.equal(val.badMode, true)
  assert.equal(val.offBranch, true)
})

test("dormant all-zero newsState omits empty state tags and previewNarrate projects activeMotifs", () => {
  const dormant = compileState({
    schema: {
      type: "object",
      properties: {
        score: { type: "number" },
        secret: { type: "string", "x-hidden": true },
      },
    },
    initial: { score: 0, secret: "hidden" },
  })
  assert.deepEqual(dormant.newsState({ score: 0, secret: "changed" }), {})
  assert.equal(dormant.newsStateText({ score: 0, secret: "changed" }), undefined)
  assert.equal(dormant.newsStateText({ score: 5, secret: "changed" }), '{"score":5}')

  // previewNarrate projects parent Turn.motifs into <avoid_motifs> identically to narration.ts
  const t0: Turn = {
    id: NodeId.make(0),
    parent: null,
    input: { text: "start" },
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "A lantern flickered." }],
    theaters: {},
    motifs: ["flickering lantern", "cold iron"],
  }
  const pv = previewNarrate({
    card: chat,
    rows: {},
    connection: { format: "openai-compatible", prefill: true, reasoningBack: false, routingSource: "stage" },
    facet: "story",
    storyId: "s1" as never,
    nodeId: t0.id,
    storyPath: [t0],
    branchHead: t0.id,
    input: { text: "Look up." },
  })
  const allPreview = pv.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
  assert.match(allPreview, /<avoid_motifs>/)
  assert.match(allPreview, /flickering lantern; cold iron/)
})
