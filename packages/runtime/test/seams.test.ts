import { committed, laid } from "../support/perform.ts"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { prepareCard } from "../src/assembly.ts"
import { validateCard } from "../src/author.ts"
import type { Card } from "../src/card.ts"
import { cardConds, cardTextSlots } from "../src/card-slots.ts"
import { dreamReference } from "../src/context-engine/dream.ts"
import { DREAM } from "../src/context-engine/prompts.ts"
import { makeRecalled, noteDirectory } from "../src/context-engine/notes-host.ts"
import { MAX_NOTE_BODY_BYTES, makeNoteFold, type NoteDeltaOp } from "../src/context-engine/notes.ts"
import { TOP } from "../src/decision.ts"
import { projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"
import { CardId, NodeId } from "../src/ids.ts"
import { requestDetailed } from "../src/request.ts"
import { makeSession, outcome, type Turn } from "../src/session.ts"
import { compileState } from "../src/state.ts"
import { checkCondAgainstState } from "../src/state-check.ts"
import { hashUtf8, type ObjectId } from "../src/storage.ts"
import {
  activeKnotViews,
  checkStorybook,
  decodeStorybook,
  planDiverts,
  projectedStorybook,
  settlePureDiverts,
} from "../src/storybook.ts"
import { view } from "../src/view.ts"
import { defaultAnswer, readStage, submit } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const said = (call: FakeCall) => call.prompt.map((m) => ({ role: m.role, text: fakeText(m) }))

const drain = (events: ReturnType<ReturnType<typeof makeSession>["prepareDream"]>) =>
  events ? Effect.runPromise(Stream.runDrain(events)) : Promise.resolve()

// ───────── Seam 1: Storybook pure `when`, cycles, end diverts, STATE_HOLE, atomic record, setField ─────────

test("Seam 1: checkStorybook forbids end diverts; settlePureDiverts handles multi-hop and cycles; planDiverts deduplicates pure+cue", () => {
  const badEnd = decodeStorybook({
    knots: [
      { id: "s", kind: "start", title: "Start", brief: "Begin.", diverts: [{ to: "e" }] },
      { id: "e", kind: "end", title: "End", brief: "Done.", diverts: [{ to: "s" }] },
    ],
  })
  const diags = checkStorybook(badEnd)
  assert.ok(diags.some((d) => d.path === "storybook.knots.e.diverts" && d.message.includes("cannot declare diverts")))

  // Multi-hop pure when chain: a -> b -> c settles to ["c"] in one fixpoint call
  const chain = decodeStorybook({
    knots: [
      {
        id: "a",
        kind: "start",
        title: "A",
        brief: "A.",
        diverts: [{ to: "b", when: { path: "/bond", op: "gte", value: 2 } }],
      },
      {
        id: "b",
        kind: "beat",
        title: "B",
        brief: "B.",
        diverts: [{ to: "c", when: { path: "/bond", op: "gte", value: 4 } }],
      },
      { id: "c", kind: "end", title: "C", brief: "C." },
    ],
  })
  assert.deepEqual(settlePureDiverts(chain, ["a"], { state: { bond: 5 } }, []), ["c"])
  assert.deepEqual(settlePureDiverts(chain, ["a"], { state: { bond: 2 } }, []), ["b"])

  // Cycle-safe pure when: a <-> b terminates cleanly
  const cyclic = decodeStorybook({
    knots: [
      { id: "a", kind: "start", title: "A", brief: "A.", diverts: [{ to: "b" }, { to: "e", cue: "done" }] },
      { id: "b", kind: "beat", title: "B", brief: "B.", diverts: [{ to: "a" }] },
      { id: "e", kind: "end", title: "E", brief: "E." },
    ],
  })
  const settled = settlePureDiverts(cyclic, ["a"], { state: {} }, [])
  assert.ok(settled.length === 1 && (settled[0] === "a" || settled[0] === "b"))

  // planDiverts omits redundant cueProbe when a pure divert already fires for the same (from, to)
  const both = decodeStorybook({
    knots: [
      {
        id: "s",
        kind: "start",
        title: "S",
        brief: "S.",
        diverts: [
          { to: "e", cue: "semantic cue" },
          { to: "e", when: { path: "/bond", op: "gte", value: 5 } },
        ],
      },
      { id: "e", kind: "end", title: "E", brief: "E." },
    ],
  })
  const planned = planDiverts(both, ["s"], { state: { bond: 5 } }, [])
  assert.deepEqual(planned.pureFired.get("s"), ["e"])
  assert.equal(planned.cueProbes.length, 0)
})

test("Seam 1: STATE_HOLE expansion, SourceRef metadata, turn-0 LLM greet projection, static greet initial settle, setField & atomic stageRevision", async () => {
  const book = decodeStorybook({
    knots: [
      {
        id: "s",
        kind: "start",
        title: "{{user}}的起程({{/bond}})",
        brief: "{{user}}当前好感{{/bond}}。",
        when: { path: "/bond", op: "gte", value: 0 },
        diverts: [{ to: "m", when: { path: "/bond", op: "gte", value: 5 } }],
      },
      {
        id: "m",
        kind: "beat",
        title: "中段({{/bond}})",
        brief: "{{user}}已达中段，好感{{/bond}}。",
        diverts: [{ to: "e", cue: "{{user}}在好感{{/bond}}时告别" }],
      },
      { id: "e", kind: "end", title: "终局", brief: "完结。" },
    ],
  })
  const card: Card = {
    ...chat,
    lore: [],
    persona: { name: "沈照" },
    storybook: book,
    greetings: [{ note: "直接高好感开场。", patches: [{ op: "replace", path: "/bond", value: 6 }] }],
  }

  // projectedStorybook + activeKnotViews expand STATE_HOLE and attach rawText/when to SourceRef
  const proj = projectedStorybook(book, ["s"], { state: { bond: 3 } }, [], { user: "沈照" })
  assert.equal(proj[0].title, "沈照的起程(3)")
  assert.equal(proj[0].text, "沈照当前好感3。")
  assert.equal(proj[0].rawText, "{{user}}当前好感{{/bond}}。")
  assert.deepEqual(proj[0].when, { path: "/bond", op: "gte", value: 0 })

  const views = activeKnotViews(book, ["s"], { user: "沈照" }, { state: { bond: 3 } })
  assert.equal(views?.[0].title, "沈照的起程(3)")

  const req = requestDetailed(
    { frame: [], input: { text: "hi" }, cardId: card.id },
    { stage: "narrate", fiction: [], history: [], told: [], storybook: proj },
  )
  const sbSpan = req.traces.flatMap((t) => t.spans).find((s) => s.source.path === "storybook.knots.s")
  assert.equal(sbSpan?.source.rawText, "{{user}}当前好感{{/bond}}。")
  assert.deepEqual(sbSpan?.source.when, { path: "/bond", op: "gte", value: 0 })

  // Turn-0 LLM greet with opening patches projects post-divert knot `m` into Zone 4 <storybook>
  const seenNarrate: string[] = []
  const seenCues: string[] = []
  const s = makeSession({
    card,
    rows: () => ({}),
    decision: () => ({
      modelId: "test-decision",
      decide: (_state, questions) => {
        for (const q of Object.values(questions)) seenCues.push(q.instructions)
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { probability: 0.1 }]))
        return Effect.succeed({
          answers: answers as never,
          usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 },
        })
      },
    }),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") {
          seenNarrate.push(
            said(call)
              .map((m) => m.text)
              .join("\n"),
          )
          return { text: "开场正文。" }
        }
        if (doc.phase === "record") return { text: JSON.stringify({ state: { bond: 6 }, events: [] }) }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const n0 = (await Effect.runPromise(outcome(s.perform({ kind: "greet", greeting: 0 })))).id
  assert.match(seenNarrate[0], /<storybook>[\s\S]*沈照已达中段，好感6。[\s\S]*<\/storybook>/)
  assert.ok(seenCues.some((q) => q.includes("沈照在好感6时告别")))
  // Single atomic amended commit for record + activeKnots => stageRevision === 1 (not 2)
  assert.equal(s.log.nodes.get(n0)!.stageRevision, 1)

  // Static greet with initial-state pure when (no opening patches/events) settles immediately
  const initBook = decodeStorybook({
    knots: [
      {
        id: "s",
        kind: "start",
        title: "S",
        brief: "S.",
        diverts: [{ to: "e", when: { path: "/bond", op: "gte", value: 0 } }],
      },
      { id: "e", kind: "end", title: "E", brief: "E." },
    ],
  })
  const sInit = makeSession({
    card: { ...chat, lore: [], storybook: initBook },
    rows: () => ({}),
    model: () => fake((call) => defaultAnswer(readStage(call), { options: [] })),
  })
  const r0 = laid(sInit, { text: "静默开场。" }).node!.id
  assert.equal(sInit.log.nodes.get(r0)!.activeKnots, undefined)
  assert.deepEqual(
    sInit.detail(r0).activeKnots?.map((k) => k.id),
    ["e"],
  )

  // setField re-derives pure when cleanly on target & strips stale activeKnots on descendants
  const r1 = (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: n0, input: { text: "继续。" } }))))
    .id
  committed(s.perform({ kind: "setField", node: n0, patches: [{ op: "replace", path: "/bond", value: 1 }] }))
  assert.equal(s.log.nodes.get(n0)!.activeKnots, undefined)
  assert.equal(s.log.nodes.get(r1)!.activeKnots, undefined)
  assert.deepEqual(
    s.detail(n0).activeKnots?.map((k) => k.id),
    ["s"],
  )

  // setField on a turn with a semantic cue landing preserves that cue landing
  const sCue = makeSession({
    card,
    rows: () => ({}),
    decision: () => ({
      modelId: "test-decision",
      decide: (_state, questions) => {
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { probability: 0.9 }]))
        return Effect.succeed({
          answers: answers as never,
          usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 },
        })
      },
    }),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "告别。" }
        if (doc.phase === "record") return { text: JSON.stringify({ state: { bond: 6 }, events: [] }) }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const c0 = (await Effect.runPromise(outcome(sCue.perform({ kind: "greet", greeting: 0 })))).id
  assert.deepEqual(sCue.log.nodes.get(c0)!.activeKnots, ["e"])
  committed(sCue.perform({ kind: "setField", node: c0, patches: [{ op: "replace", path: "/bond", value: 1 }] }))
  assert.deepEqual(sCue.log.nodes.get(c0)!.activeKnots, ["e"])
  assert.deepEqual(
    sCue.detail(c0).activeKnots?.map((k) => k.id),
    ["e"],
  )
})

// ───────── Seam 2: cardTextSlots, cardConds, checkCondAgainstState ─────────

test("Seam 2: cardTextSlots/cardConds unify lint and view gates; checkCondAgainstState validates meta & lore", () => {
  const card: Card = {
    ...chat,
    storybook: decodeStorybook({
      knots: [
        {
          id: "s",
          kind: "start",
          title: "Start",
          brief: "请显示状态栏并且检查 bond >= 5。",
          diverts: [{ to: "e", when: { event: "story:climax" } }],
        },
        { id: "e", kind: "end", title: "End", brief: "Fin." },
      ],
    }),
  }
  assert.ok(cardTextSlots(card).some(([p]) => p === "storybook.knots.s.brief"))
  assert.ok(cardConds(card).some(([p]) => p === "storybook.knots.s.diverts[0].when"))

  // lint checks knot.brief with field-in-prose and inline-theater
  const diags = validateCard(card).diagnostics
  assert.ok(diags.some((d) => d.rule === "inline-theater" && d.path === "storybook.knots.s.brief"))
  assert.ok(diags.some((d) => d.rule === "field-in-prose" && d.path === "storybook.knots.s.brief"))

  // view gates include storybookConds
  const v = view(card, {})
  assert.ok(v.sections.some((sec) => sec.name === "gates" && sec.text.includes("storybook.knots.s.diverts[0].when")))

  // checkCondAgainstState handles meta.* and lore.* directly
  const compiled = compileState(card.state)
  const badMeta = checkCondAgainstState({ path: "meta.bond.nonexistent", is: 1 }, compiled, "test.when")
  assert.equal(badMeta.length, 1)
  assert.match(badMeta[0].message, /has no metadata nonexistent/)
  const okMeta = checkCondAgainstState({ path: "meta.bond.label", is: "Bond" }, compiled, "test.when")
  assert.equal(okMeta.length, 0)
  const badLore = checkCondAgainstState({ path: "lore.missing.floor", op: "gte", value: 1 }, compiled, "test.when", {
    loreIds: new Set(["li"]),
  })
  assert.equal(badLore.length, 1)
  assert.match(badLore[0].message, /not a counter of a declared lore entry/)
})

// ───────── Seam 4: CAS recalled notes atomic binding, note fallback, noteDirectory({ grouped: false }), dreamReference <derived>, story.tried ─────────

test("Seam 4: recalled notes filter missing CAS hashes, session.note falls back to recalledNotes, noteDirectory ungrouped, dreamReference includes <derived>", async () => {
  const freeCard: Card = { ...chat, lore: [], state: undefined }
  const bodies = new Map<ObjectId, string>()
  const missingBody = "vanished body"
  const keptBody = "kept body"
  const keptHash = hashUtf8(keptBody)
  const missingHash = hashUtf8(missingBody)
  bodies.set(keptHash, keptBody)
  // Intentionally omit missingHash from CAS before recall!

  const s = makeSession({
    card: freeCard,
    rows: () => ({}),
    evidence: {
      searchHistory: () => ({ anchorNodeId: null, hits: [], truncated: false }),
      readHistoryWindow: () => ({ anchorNodeId: null, aroundNodeId: NodeId.make(0), turns: [], truncated: false }),
      readNoteBodies: (hashes) => {
        const out = new Map<ObjectId, string>()
        for (const h of hashes) {
          const hit = bodies.get(h)
          if (hit !== undefined) out.set(h, hit)
        }
        return out
      },
    },
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "lookup") {
          return submit(doc, { deliver: [], recallNotes: ["笔记/存在", "笔记/已丢失"] })
        }
        if (doc.phase === "narrate") return { text: "ok" }
        return defaultAnswer(doc, { options: [] })
      }),
  })

  const root = laid(s, { text: "开局。" }).node!.id
  committed(s.perform({ kind: "setNote", node: root, key: "笔记/存在", summary: "ok", body: keptBody }))
  committed(s.perform({ kind: "setNote", node: root, key: "笔记/已丢失", summary: "gone", body: missingBody }))
  // Simulate GC removing missingHash from CAS
  bodies.delete(missingHash)
  const ch2 = laid(s, { text: "第二章。" }, root, { boundary: "chapter" }).node!.id
  const t2 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "查笔记。" } })))
  ).id

  // Only the note present in CAS is persisted in recalledNotes
  assert.deepEqual(
    s.log.nodes.get(t2)!.recalledNotes?.map((n) => n.key),
    ["笔记/存在"],
  )

  // Now forget 笔记/存在 at t2; session.note(t2, "笔记/存在") still reads its recalled snapshot from CAS!
  committed(s.perform({ kind: "forgetNote", node: t2, key: "笔记/存在" }))
  assert.equal(s.note(t2, "笔记/存在").body, keptBody)

  // noteDirectory({ grouped: false }) lists >64 notes individually without collapsing
  const dummyTurn: Turn = {
    id: NodeId.make(1),
    parent: null,
    input: { text: "go" },
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: "prose" }],
    theaters: {},
  }
  const noteOps: NoteDeltaOp[] = Array.from({ length: 70 }, (_, i) => ({
    op: "upsert",
    note: {
      key: `人物/${i}`,
      summary: `s${i}`,
      bodyHash: keptHash,
      turnRefs: [dummyTurn.id],
      updatedAtTurn: dummyTurn.id,
    },
  }))
  const manyNotes = makeNoteFold()([{ ...dummyTurn, noteOps }])
  assert.equal(noteDirectory(manyNotes, { grouped: true }).length, 1)
  assert.equal(noteDirectory(manyNotes, { grouped: false }).length, 70)

  // Non-sandbox dreamReference includes <derived>
  const ref = dreamReference([dummyTurn], new Map(), { derived: { danger: "high" } }).join("\n")
  assert.match(ref, /<derived>\n\{"danger":"high"\}\n<\/derived>/)
  const refCode = dreamReference([dummyTurn], new Map(), {
    derived: { danger: "high" },
    hostApi: "declare namespace host {}",
  }).join("\n")
  assert.doesNotMatch(refCode, /<derived>/)
})

test("Seam 4: a failed automatic dream backs off without losing the unkept turns", async () => {
  const LONG_TEXT = "雨声不断落下。".repeat(3500)
  let failDream = true
  const s = makeSession({
    card: { ...chat, lore: [], state: undefined },
    rows: () => ({}),
    model: () =>
      fake((call) => {
        if (fakeText(call.prompt.at(-1)!).includes(DREAM)) {
          if (failDream) return { text: "not valid json" }
          return { text: JSON.stringify({ notes: [] }) }
        }
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "短句。" }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: LONG_TEXT }).node!.id
  const t1 = (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "继续。" } }))))
    .id
  await assert.rejects(drain(s.prepareDream(t1)))
  assert.equal(s.prepareDream(t1), undefined, "same node is not retried immediately")

  // Next turn adds only a few tokens, yet total unkept tokens since last actual dreamt node still exceed threshold
  failDream = false
  const t2 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: t1, input: { text: "再来一句。" } })))
  ).id
  assert.equal(s.prepareDream(t2), undefined, "a short follow-up is inside automatic backoff")
  const nextDream = s.prepareDream(t2, true)
  assert.ok(nextDream, "manual dreaming still sees the unkept turns")
  await drain(nextDream)
  assert.equal(s.log.nodes.get(t2)!.dreamt, true)
})

// ───────── Seam 5: a turn past the ceiling + live card pipeline.dream ─────────

test("Seam 5: a turn that alone outgrows the ceiling leaves no history rather than a window over it", () => {
  const mkTurn = (id: number, text: string): Turn => ({
    id: NodeId.make(id),
    parent: id === 0 ? null : NodeId.make(id - 1),
    input: { text: id === 0 ? "" : "go" },
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text }],
    theaters: {},
  })
  const path = [
    mkTurn(0, "a"),
    mkTurn(1, "b"),
    mkTurn(2, "c"),
    mkTurn(3, "d"),
    mkTurn(4, "e"),
    mkTurn(5, "huge ".repeat(600)),
  ]
  const entries = projectModelTranscript(path)
  const w = resolveDeterministicWindow(entries, { ceiling: 200, stride: 1 })
  assert.deepEqual([w.entries, w.tokens, w.cutAfter], [[], 0, 5], "the latest exchange alone is past the ceiling")
  // one more turn under it, and the window holds that turn alone: the huge one never comes back in part
  const after = projectModelTranscript([...path, mkTurn(6, "f")])
  const w2 = resolveDeterministicWindow(after, { ceiling: 200, stride: 1 })
  assert.deepEqual(w2.entries, after.slice(-1))
})

test("Seam 5: closing the live card's pipeline.dream while prepareDream is in flight aborts commit cleanly", async () => {
  let cardDoc: Card = {
    ...chat,
    id: CardId.make("live-dream"),
    lore: [],
    state: undefined,
    pipeline: { dream: true },
  }
  let prepared = prepareCard(cardDoc, 1)
  let flipCard: (() => void) | undefined
  const s = makeSession({
    card: () => prepared,
    rows: () => ({}),
    model: () =>
      fake((call: FakeCall): FakeReply => {
        if (fakeText(call.prompt.at(-1)!).includes(DREAM)) {
          flipCard?.()
          flipCard = undefined
          return { text: JSON.stringify({ notes: [{ key: "人物/甲", summary: "s", body: "b", turnRefs: [0] }] }) }
        }
        return defaultAnswer(readStage(call), { options: [] })
      }),
  })
  const root = laid(s, { text: "雨声不断落下。".repeat(3500) }).node!.id
  flipCard = () => {
    cardDoc = { ...cardDoc, pipeline: { dream: false } }
    prepared = prepareCard(cardDoc, 2)
  }
  const evs = s.prepareDream(root)
  assert.ok(evs)
  await drain(evs)
  assert.equal(s.log.nodes.get(root)!.dreamt, undefined, "a live card's dream: false must abort commit")
  assert.equal(s.log.nodes.get(root)!.noteOps, undefined)
})

test("Seam 4: dormant note reads are deferred until recall selection, deduplicated, capped at TOP, and drop vanishing blobs", async () => {
  let cardDoc: Card = { ...chat, lore: [], state: undefined, pipeline: { lookup: false } }
  let prepared = prepareCard(cardDoc, 1)
  const setLookup = (lookup: boolean, version: number) => {
    cardDoc = { ...cardDoc, pipeline: { lookup } }
    prepared = prepareCard(cardDoc, version)
  }

  const bodies = new Map<ObjectId, string>()
  const encoder = new TextEncoder()
  const reads: { readonly hashes: readonly ObjectId[]; readonly bytes: number }[] = []

  const resetReads = () => {
    reads.length = 0
  }

  let onLookup: ((doc: ReturnType<typeof readStage>) => FakeReply) | undefined

  const s = makeSession({
    card: () => prepared,
    rows: () => ({}),
    evidence: {
      searchHistory: () => ({ anchorNodeId: null, hits: [], truncated: false }),
      readHistoryWindow: () => ({ anchorNodeId: null, aroundNodeId: NodeId.make(0), turns: [], truncated: false }),
      readNoteBodies: (hashes) => {
        const out = new Map<ObjectId, string>()
        let bytes = 0
        for (const h of hashes) {
          const hit = bodies.get(h)
          if (hit !== undefined) {
            out.set(h, hit)
            bytes += encoder.encode(hit).byteLength
          }
        }
        reads.push({ hashes: [...hashes], bytes })
        return out
      },
    },
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "lookup" && onLookup) return onLookup(doc)
        if (doc.phase === "narrate") return { text: "ok" }
        return defaultAnswer(doc, { options: [] })
      }),
  })

  // Seed 200 dormant notes (4 KiB..16 KiB each), with notes 0 and 1 sharing the exact same body hash.
  const root = laid(s, { text: "开局。" }).node!.id
  const sharedBody = "S".repeat(8 * 1024)
  const noteHashes = new Map<string, ObjectId>()
  for (let i = 0; i < 200; i++) {
    const key = `笔记/${i}`
    const size = 4 * 1024 + ((i * 61) % (12 * 1024 + 1))
    const body = i <= 1 ? sharedBody : `${i}:`.padEnd(size, "x")
    const hash = hashUtf8(body)
    bodies.set(hash, body)
    noteHashes.set(key, hash)
    committed(s.perform({ kind: "setNote", node: root, key, summary: `摘要${i}`, body }))
  }
  const ch2 = laid(s, { text: "第二章。" }, root, { boundary: "chapter" }).node!.id

  // 1. Skipped turn (pipeline.lookup = false -> reading.skipped): 0 readNoteBodies calls, 0 bytes fetched
  resetReads()
  onLookup = undefined
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "跳过回忆。" } })))
  assert.equal(reads.length, 0, "skipped turn must not read dormant note bodies")

  // Enable lookup for remaining turns
  setLookup(true, 2)

  // 2. Empty-selection turn: 0 readNoteBodies calls, 0 bytes fetched
  resetReads()
  onLookup = (doc) => submit(doc, { deliver: [], recallNotes: [] })
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "随便聊聊。" } })))
  assert.equal(reads.length, 0, "empty recall selection must not read dormant note bodies")

  // 3. Recall turn selecting TOP notes including 2 notes sharing a bodyHash: 1 call, <= TOP unique hashes, bounded bytes
  resetReads()
  const requested = Array.from({ length: TOP }, (_, i) => `笔记/${i}`)
  onLookup = (doc) => submit(doc, { deliver: [], recallNotes: requested })
  const tRecall = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "回想旧事。" } })))
  ).id
  assert.equal(reads.length, 1, "recall turn should read note bodies once at commit")
  const [recallRead] = reads
  assert.equal(recallRead.hashes.length, new Set(recallRead.hashes).size, "readNoteBodies hashes must be deduplicated")
  assert.equal(recallRead.hashes.length, TOP - 1, "2 of the TOP selected notes share one bodyHash")
  assert.ok(recallRead.hashes.length <= TOP)
  assert.ok(recallRead.bytes <= recallRead.hashes.length * MAX_NOTE_BODY_BYTES)
  assert.equal(s.log.nodes.get(tRecall)!.recalledNotes?.length, TOP, "all TOP snapshots are kept")

  // 4. Blob disappears during lookup before commitValidatedOnce: dropped cleanly from recalledNotes and recalledBodies
  resetReads()
  const vanishedKey = "笔记/10"
  const keptKey = "笔记/11"
  onLookup = (doc) => {
    bodies.delete(noteHashes.get(vanishedKey)!)
    return submit(doc, { deliver: [], recallNotes: [keptKey, vanishedKey] })
  }
  const tVanished = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "查消失的笔记。" } })))
  ).id
  assert.equal(reads.length, 1)
  assert.equal(reads[0].hashes.length, 2)
  assert.deepEqual(
    s.log.nodes.get(tVanished)!.recalledNotes?.map((n) => n.key),
    [keptKey],
  )

  // Verify makeRecalled directly drops vanished blobs from both recalledNotes and recalledBodies
  const direct = makeRecalled({
    evidence: {
      searchHistory: () => ({ anchorNodeId: null, hits: [], truncated: false }),
      readHistoryWindow: () => ({ anchorNodeId: null, aroundNodeId: NodeId.make(0), turns: [], truncated: false }),
      readNoteBodies: (hashes) => {
        const out = new Map<ObjectId, string>()
        for (const h of hashes) {
          const hit = bodies.get(h)
          if (hit !== undefined) out.set(h, hit)
        }
        return out
      },
    },
  })([
    { key: keptKey, summary: "kept", bodyHash: noteHashes.get(keptKey)!, turnRefs: [root] },
    { key: vanishedKey, summary: "gone", bodyHash: noteHashes.get(vanishedKey)!, turnRefs: [root] },
  ])
  assert.deepEqual(
    direct.recalledNotes.map((n) => n.key),
    [keptKey],
  )
  assert.deepEqual([...direct.recalledBodies.keys()], [noteHashes.get(keptKey)!])
})
