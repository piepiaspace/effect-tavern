// Wave 3 (Stage C) Context Engine invariants:
// 1. The window's cut resting on a prewarmed handoff (prepareHandoff) + Zone 4 deliveries excluded from its cost
// 2. Parent Turn.motifs projected into narrate Zone 4 (right of history cache breakpoint)
// 3. News-Only state projection + host.state.get("full" | "news") & host.state.diff(sinceNodeId?)
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Effect, Schema, Stream } from "effect"
import { test } from "vite-plus/test"
import { assemble, prepareCard } from "../src/assembly.ts"
import type { Card } from "../src/card.ts"
import { createOffstageHost } from "../src/context-engine/host.ts"
import { createMemoryContextPort } from "../src/context-engine/memory-port.ts"
import { HANDOFF } from "../src/context-engine/prompts.ts"
import { makeDerived } from "../src/derived.ts"
import type { WindowBudgetPolicy } from "../src/budget.ts"
import { NodeId, PackId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { previewNarrate } from "../src/preview.ts"
import { prepareSandbox } from "../src/sandbox/index.ts"
import { makeSession, outcome } from "../src/session.ts"
import { compileState, newsState } from "../src/state.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const sandbox = await prepareSandbox(
  await Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).arrayBuffer(),
)

const isHandoff = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(HANDOFF)

test("a prewarmed handoff is written without cutting; past the ceiling the cut rests right after it", async () => {
  const proseChunk = "The harbour mist thickens around the stone pier. ".repeat(6)
  const asked: FakeCall[] = []
  const model: Model = fake((call): FakeReply => {
    asked.push(call)
    if (isHandoff(call))
      return {
        text: JSON.stringify({ handoff: "The travellers waited by the foggy stone pier until the bell struck." }),
      }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: proseChunk } : defaultAnswer(doc, { options: [] })
  })

  // chat Standing Head is ~660 tokens + ~85 tokens/turn:
  // 3 turns (~915) >= prewarm (850); 6 turns (~1170) <= ceiling (1220); 7 turns (~1255) > ceiling -> rests after n2
  const policy: WindowBudgetPolicy = { ceiling: 1220, prewarm: 850, keep: 4, stride: 1 }
  const card: Card = chat
  const s = makeSession({ card, rows: () => ({}), model: () => model, policy })

  const n0 = laid(s, { text: proseChunk }).node!.id
  const n1 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n0, input: { text: "Look around." } })))
  ).id
  const n2 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n1, input: { text: "Walk to the pier." } })))
  ).id

  // Crossed prewarm (850), below the ceiling (1220): the handoff is due; a dream is not (far short of its threshold)
  assert.equal(s.prepareHandoff(n1), undefined, "short of the prewarm mark")
  assert.equal(s.prepareDream(n2), undefined)
  const handoffEvents = s.prepareHandoff(n2)
  assert.ok(handoffEvents, "prewarm watermark makes the handoff due")
  await Effect.runPromise(Stream.runDrain(handoffEvents))
  assert.equal(s.log.nodes.get(n2)!.dreamt, undefined)
  assert.equal(s.log.nodes.get(n2)!.noteOps, undefined)
  assert.equal(s.log.nodes.get(n2)!.handoff, "The travellers waited by the foggy stone pier until the bell struck.")
  // Window is NOT cut yet on n2 -> n3 still sees full history without summary
  const n3 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n2, input: { text: "Listen to the bell." } })))
  ).id
  const narrated = () => asked.filter((c) => !isHandoff(c) && readStage(c).phase === "narrate")
  assert.doesNotMatch(narrated().at(-1)!.prompt.map(fakeText).join("\n"), /<story_summary>/)

  // Grow past the ceiling with enough turns to keep >= 4 exchanges after n2
  const n4 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n3, input: { text: "Check the lantern." } })))
  ).id
  const n5 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n4, input: { text: "Call out." } })))
  ).id
  const n6 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n5, input: { text: "Step forward." } })))
  ).id
  const n7 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n6, input: { text: "Open the gate." } })))
  ).id

  // Past the ceiling, the cut rests right after n2's handoff: the summary, then n3's line on
  const swappedCall = narrated().at(-1)!
  const allText = swappedCall.prompt.map(fakeText).join("\n")
  assert.match(allText, /The travellers waited by the foggy stone pier until the bell struck\./)
  assert.doesNotMatch(allText, /Walk to the pier\./)
  assert.match(allText, /Listen to the bell\./)
  const pinnedStart = n3
  const assistantReplies = swappedCall.prompt.filter((m) => m.role === "assistant")
  assert.ok(assistantReplies.length >= 1, "swapped narrate retains at least one fixed assistant reply anchor")

  // The next handoff carries the one before it as its summary and the turns after it
  let head = n7
  let next = s.prepareHandoff(head)
  for (const text of ["Wait.", "Turn back.", "Sit down.", "Sleep."]) {
    if (next) break
    head = (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: head, input: { text } })))).id
    next = s.prepareHandoff(head)
  }
  assert.ok(next, "the swapped window reaches its own prewarm mark")
  await Effect.runPromise(Stream.runDrain(next))
  const second = asked.filter(isHandoff).at(-1)!.prompt.map(fakeText).join("\n")
  assert.match(
    second,
    /<story_summary>\nThe travellers waited by the foggy stone pier until the bell struck\.\n<\/story_summary>/,
  )
  assert.doesNotMatch(second, new RegExp(`<turn id="${n2}">`), "turns the summary covers are not sent again")
  assert.match(second, new RegExp(`<turn id="${pinnedStart}">`))
})

test("the window's cost excludes Zone 4 deliveries and includes the Standing Head baseline", () => {
  const card: Card = {
    ...chat,
    fiction: [{ id: "f1", role: "system", text: "Standing world lore. ".repeat(40) }],
  }
  const A = assemble(prepareCard(card, 0), {})
  const policy: WindowBudgetPolicy = { ceiling: 3000, prewarm: 2000, keep: 4, stride: 1 }
  const D = makeDerived(
    () => A,
    () => policy,
  )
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
  assert.ok(wPlain.tokens > 50, "Standing Head baseline is counted in window tokens")
  assert.equal(wDelivered.tokens, wPlain.tokens, "Zone 4 deliveries do not inflate the transcript's cost")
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
    initialState: compiled.initial,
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

test("a prewarm handoff reads the full active window, even past an earlier dreamt turn", async () => {
  const proseChunk = "The harbour mist thickens around the stone pier. ".repeat(6)
  const handoffPrompts: string[] = []
  const model: Model = fake((call): FakeReply => {
    if (isHandoff(call)) {
      handoffPrompts.push(call.prompt.map(fakeText).join("\n"))
      return { text: JSON.stringify({ handoff: "Complete epoch handoff covering n0..n2." }) }
    }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: proseChunk } : defaultAnswer(doc, { options: [] })
  })
  const anthropicModel: Model = { ...model, format: "anthropic" }
  const policy: WindowBudgetPolicy = { ceiling: 1600, prewarm: 850, keep: 4, stride: 1 }
  const s = makeSession({ card: chat, rows: () => ({}), model: () => anthropicModel, policy })
  const n0 = laid(s, { text: "UNIQUE_EARLIER_TURN_ZERO" }).node!.id
  const n1 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n0, input: { text: "Walk to dock." } })))
  ).id
  // Simulate an earlier dream having marked n1.dreamt = true without a handoff
  ;(s.log.nodes as Map<NodeId, Turn>).set(n1, { ...s.log.nodes.get(n1)!, dreamt: true })
  const n2 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n1, input: { text: "Check the bell." } })))
  ).id

  const events = s.prepareHandoff(n2)
  assert.ok(events, "prewarm makes the handoff due even when n1 was already dreamt")
  await Effect.runPromise(Stream.runDrain(events))
  assert.equal(handoffPrompts.length, 1)
  assert.match(
    handoffPrompts[0],
    /UNIQUE_EARLIER_TURN_ZERO/,
    "the handoff reads the active window's turns before the last dreamt marker",
  )
  assert.equal(s.log.nodes.get(n2)!.handoff, "Complete epoch handoff covering n0..n2.")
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
