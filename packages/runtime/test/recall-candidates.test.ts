// Who a turn may recall on its own (#350 part one, FR-5, §3.4): one set, worked out before any model is chosen, from
// whether the player said something, what the turn's own steps told, what the request already holds, which judges are
// still open and which notes have left the window. The decision model is asked about it, the lookup model's document
// lists it, its sandbox reads it, and its commit lands nothing outside it, whatever model answers: a working decision
// model, none, one cooling down, one refused, one that failed. With no line, a plain entry (named by the line or not at
// all) is never recalled; with a line, it is.
import { laid } from "../support/perform.ts"
import { IN_PROCESS } from "../src/catalog/op.ts"
import { it } from "@effect/vitest"
import {
  fake,
  fakeDecision,
  fakeText,
  ModelError,
  type BoundDecision,
  type FakeCall,
  type FakeReply,
} from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { lookupOp } from "../src/capabilities/lookup.ts"
import { previewNarrate } from "../src/preview.ts"
import { routed } from "../src/capabilities/router.ts"
import type { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"
import { defaultAnswer, readStage, safetyBlocked, type StageDoc } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const PIER = "她踏上十年前分别的旧栈桥。"
const JUDGE = "她回到了旧地"
const SLEEVE = {
  key: "信物/旧栈桥",
  summary: "旧栈桥边她留下的袖扣",
  body: "分别那天她在旧栈桥边把一枚袖扣塞进你手里。",
}
const HERE = { key: "此刻/旅馆", summary: "旅馆里她刚说的话", body: "旅馆里她说明早就动身。" }
const entry = (id: string, judge?: string): Card["lore"][number] => ({
  id,
  title: `${id} title`,
  layers: [`${id} body`],
  unlock: { all: [] },
  offer: { any: [] },
  ...(judge && { judge }),
})
/** A plain entry the line would have to name, and an entry whose author's criterion reads the scene. */
const lore = [
  entry("pier"),
  { ...entry("j", JUDGE), sections: [{ id: "ledger", title: "Ledger", text: "Dock receipts." }] },
]
const card: Card = {
  ...chat,
  lore,
  theaters: [],
  logic: `export function act(state, action) { return { state, narrative: ${JSON.stringify(PIER)} } }`,
}
const said = (call: FakeCall) => call.prompt.map(fakeText).join("\n")
const submit = (d: StageDoc, value: unknown): FakeReply =>
  d.tools.includes("commit")
    ? { text: "", toolCalls: [{ name: "commit", input: value }] }
    : { text: JSON.stringify(value) }

type Pick = { readonly deliver: readonly string[]; readonly recallNotes?: readonly string[] }
/** A turn without player input excludes plain entries, sections, unknown IDs and notes still in the window. */
const OUT_OF_SET: readonly Pick[] = [
  { deliver: ["card:pier"] },
  { deliver: ["card:j#ledger"] },
  { deliver: ["card:ghost"] },
  { deliver: [], recallNotes: [HERE.key] },
]

const failing = (fail: () => ModelError): BoundDecision => ({
  modelId: "m",
  connection: "one",
  decide: () => Effect.fail(fail()),
})
const badRequest = () =>
  new ModelError({
    message: "Bad Request",
    cause: new Error("bad request"),
    fault: { code: "upstream", status: 400, message: "Bad Request", body: JSON.stringify({ error: { code: 400 } }) },
  })
/** A decision model that answers every question no, and keeps what it was asked. */
const declining = (asked: string[][]) =>
  fakeDecision(({ questions }) => {
    asked.push(Object.values(questions).map((q) => q.instructions))
    return Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "boolean" as const, probability: 0.05 }]))
  })

/** A story whose card walks (its act tells where it went): a turn with a line leaves the note SLEEVE, a chapter boundary
 *  puts that turn out of the window, and the chapter's opening leaves HERE, in the window. A step with no line then
 *  stands on the old pier with SLEEVE dormant, the plain entry and the judged one unread. */
const story = () => {
  const at = {
    decision: undefined as BoundDecision | undefined,
    pick: { deliver: [] } as Pick,
    docs: [] as string[],
  }
  const S = makeSession({
    card,
    rows: () => ({}),
    preparePure: bunPreparePure,
    decision: () => at.decision,
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase !== "lookup") return defaultAnswer(d, { options: [] })
        at.docs.push(said(o))
        return submit(d, at.pick)
      }),
  })
  const go = (s: ReturnType<typeof S.perform>) => {
    const rows: string[] = []
    return outcome(
      s.pipe(
        Stream.tap((e: Event) =>
          Effect.sync(() => {
            if (e.kind === "call" && e.via) rows.push(String((e.out as { error?: string }).error))
          }),
        ),
      ),
    ).pipe(Effect.map((node) => ({ node, rows })))
  }
  return Effect.gen(function* () {
    const root = laid(S, { text: "开局。" }).node!.id
    const t1 = (yield* go(S.perform({ kind: "advance", parent: root, input: { text: "收下袖扣。" } }))).node.id
    yield* Stream.runDrain(S.perform({ kind: "setNote", node: t1, ...SLEEVE }))
    const ch2 = laid(S, { text: "十年后，旅馆。" }, t1, { boundary: true }).node!.id
    yield* Stream.runDrain(S.perform({ kind: "setNote", node: ch2, ...HERE }))
    at.docs.length = 0
    const walk = (parent: NodeId, pick: Pick) => {
      at.pick = pick
      at.docs.length = 0
      return go(S.perform({ kind: "advance", parent, action: { type: "walk" } })).pipe(
        Effect.map(({ node, rows }) => ({ node, rows, docs: [...at.docs] })),
      )
    }
    const said = (parent: NodeId, text: string, pick: Pick) => {
      at.pick = pick
      at.docs.length = 0
      return go(S.perform({ kind: "advance", parent, input: { text } })).pipe(
        Effect.map(({ node, rows }) => ({ node, rows, docs: [...at.docs] })),
      )
    }
    return { at, ch2, walk, said }
  })
}

const landed = (t: Turn) => ({
  deliveries: t.deliveries.map((d) => d.resourceId),
  notes: (t.recalledNotes ?? []).map((n) => n.key),
})
/** The lookup model's document: the catalog it may read and the notes it may recall. */
const offered = (doc: string) => ({
  pier: doc.includes("card:pier"),
  j: doc.includes("card:j"),
  ledger: doc.includes("card:j#ledger"),
  sleeve: doc.includes(SLEEVE.key),
  here: doc.includes(HERE.key),
})

it.effect("with no line, the same candidates reach the lookup model whatever became of the decision pass", () =>
  Effect.forEach(
    [
      ["no decision model", undefined, false, undefined],
      [
        "uncertain judge",
        fakeDecision(() => ({ u0: { type: "boolean", probability: 0.5 }, n0: { type: "boolean", probability: 0.05 } })),
        false,
        undefined,
      ],
      ["refused", failing(safetyBlocked), false, "blocked:safety"],
      ["failed", failing(badRequest), false, "Bad Request"],
      ["cooling down", failing(safetyBlocked), true, "backoff:blocked"],
    ] as const,
    ([name, decision, chained, row]) =>
      Effect.gen(function* () {
        const { at, ch2, walk } = yield* story()
        at.decision = decision
        let parent = ch2
        // two refused turns in a row cool the branch down: the turns after them are not sent
        const warm = chained ? [{ deliver: [] }, { deliver: [] }] : []
        yield* Effect.forEach(warm, (pick) => walk(parent, pick).pipe(Effect.map((t) => (parent = t.node.id))))
        yield* Effect.forEach(OUT_OF_SET, (pick) =>
          walk(parent, pick).pipe(
            Effect.map((t) => {
              if (chained) parent = t.node.id
              if (row !== undefined) assert.deepEqual(t.rows, [row], name)
              assert.equal(t.docs.length > 0, true, `${name}: the lookup model is asked`)
              assert.deepEqual(
                offered(t.docs[0]),
                { pier: false, j: true, ledger: false, sleeve: true, here: false },
                `${name}: ${t.docs[0]}`,
              )
              assert.deepEqual(landed(t.node), { deliveries: [], notes: [] }, `${name}: ${JSON.stringify(pick)}`)
            }),
          ),
        )
        // what is in the set lands
        const ok = yield* walk(parent, { deliver: ["card:j"], recallNotes: [SLEEVE.key] })
        assert.deepEqual(landed(ok.node), { deliveries: ["card:j"], notes: [SLEEVE.key] }, name)
      }),
  ),
)

it.effect("a dedicated decision pass is asked about the candidate set alone", () =>
  Effect.gen(function* () {
    // a native decision model settles the turn over the judged entry and the dormant note, never the plain entry
    const native: string[][] = []
    const settled = yield* story()
    settled.at.decision = declining(native)
    const t = yield* settled.walk(settled.ch2, { deliver: [] })
    assert.equal(native.length, 1)
    assert.deepEqual(
      native[0].map((q) => [q.includes(JUDGE), q.includes(SLEEVE.key), q.includes("pier")]),
      [
        [true, false, false],
        [false, true, false],
      ],
    )
    assert.deepEqual(t.docs, [], "it settles the turn")
  }),
)

it.effect("with a line, a plain entry is the lookup model's to recall as ever", () =>
  Effect.gen(function* () {
    const { ch2, said: say } = yield* story()
    const t = yield* say(ch2, "去旧栈桥看看。", { deliver: ["card:pier"] })
    assert.deepEqual(offered(t.docs[0]), { pier: true, j: true, ledger: true, sleeve: true, here: false })
    assert.deepEqual(landed(t.node).deliveries, ["card:pier"])
    const section = yield* say(ch2, "翻开栈桥的账簿。", { deliver: ["card:j#ledger"] })
    assert.deepEqual(landed(section.node).deliveries, ["card:j", "card:j#ledger"])
    // a note still in the window is not the line's to recall either
    const kept = yield* say(ch2, "去旧栈桥看看。", { deliver: [], recallNotes: [HERE.key] })
    assert.deepEqual(landed(kept.node).notes, [])
  }),
)

/** The capability called alone: the history's turn 7 holds HERE, turn 1 (no longer in it) held SLEEVE. */
const alone = {
  card: { ...chat, lore, theaters: [] } satisfies Card,
  notes: [
    { key: SLEEVE.key, summary: SLEEVE.summary, text: SLEEVE.body, turnRefs: [1] },
    { key: HERE.key, summary: HERE.summary, text: HERE.body, turnRefs: [7] },
  ],
  turns: [{ id: 7, input: "我们在旅馆歇下。", prose: "旅馆的灯昏黄。" }],
}

it.effect("called alone, the lookup lands nothing outside the set, and its sandbox reads nothing outside it", () =>
  Effect.gen(function* () {
    const run = (pick: Pick, text = "") => {
      const docs: string[] = []
      const model = fake((o) => (docs.push(said(o)), submit(readStage(o), pick)))
      return routed(lookupOp.run({ ...alone, input: { text }, turnNarrative: [PIER] }, IN_PROCESS), {
        model,
      }).pipe(Effect.map((out) => ({ out, docs })))
    }
    yield* Effect.forEach(OUT_OF_SET, (pick) =>
      run(pick).pipe(
        Effect.map(({ out, docs }) => {
          assert.deepEqual(
            offered(docs[0]),
            { pier: false, j: true, ledger: false, sleeve: true, here: false },
            docs[0],
          )
          assert.deepEqual(
            [out.deliveries.map((d) => d.resourceId), out.recalledNotes.map((n) => n.key)],
            [[], []],
            JSON.stringify(pick),
          )
        }),
      ),
    )
    // with a line the plain entry is in the set
    const named = yield* run({ deliver: ["card:pier"] }, "去旧栈桥看看。")
    assert.deepEqual(
      named.out.deliveries.map((d) => d.resourceId),
      ["card:pier"],
    )

    // Code Mode: the sandbox's catalog, search, reads and notes are the set's
    const probe = `
      const out = {}
      out.catalog = (await host.lore.catalog()).flatMap((u) => [u.resourceId, ...(u.sections ?? []).map((s) => s.resourceId)])
      out.search = (await host.lore.search("pier")).map((u) => u.resourceId)
      out.ledger = await host.lore.search("ledger")
      try { await host.lore.read(["card:j#ledger"]); out.section = "read" } catch { out.section = "refused" }
      try { await host.lore.read(["card:pier"]); out.pier = "read" } catch { out.pier = "refused" }
      out.notes = (await host.notes.list()).notes.map((n) => n.key)
      out.found = (await host.notes.search("旅馆")).notes.map((n) => n.key)
      try { await host.notes.read([${JSON.stringify(HERE.key)}]); out.here = "read" } catch { out.here = "refused" }
      return out`
    const asked: FakeCall[] = []
    const model = fake((o) => {
      asked.push(o)
      return asked.length === 1
        ? { text: "", toolCalls: [{ name: "code_run", input: { code: probe } }] }
        : { text: "", toolCalls: [{ name: "commit", input: { deliver: [] } }] }
    })
    yield* routed(
      lookupOp.run({ ...alone, execution: "agent", input: { text: "" }, turnNarrative: [PIER] }, IN_PROCESS),
      { model },
      { preparePure: bunPreparePure, runCodeMode: bunRunCodeModeEffect },
    )
    assert.equal(asked.length, 2)
    const [tool] = asked[1].prompt.filter((m) => m.role === "tool")
    const part = (tool.content as readonly { output?: { value?: string } }[])[0].output!.value!
    assert.deepEqual(JSON.parse(part).value, {
      catalog: ["card:j"],
      search: [],
      ledger: [],
      section: "refused",
      pier: "refused",
      notes: [SLEEVE.key],
      found: [],
      here: "refused",
    })
  }),
)

it.effect("the Prompt Tree's assumed reads are the lookup model's: from the same set, none of it with no line", () =>
  Effect.sync(() => {
    const at = (text: string) => {
      const res = previewNarrate({
        card: { ...chat, lore, theaters: [] },
        rows: {},
        connection: { format: "openai-compatible", prefill: true, reasoningBack: false },
        facet: "card",
        input: { text },
        assumedReads: ["card:pier", "card:j"],
      })
      if (res.facet !== "card") throw new Error("a card preview")
      return res
    }
    const quiet = at("")
    assert.deepEqual(quiet.upstream.lookup.readableIds, [])
    assert.deepEqual(quiet.upstream.lookup.assumedReads, [])
    assert.deepEqual(
      quiet.upstream.lookup.rejectedReads.map((r) => r.resourceId),
      ["card:pier", "card:j"],
    )
    assert.ok(quiet.resources.every((r) => !r.modelSelectable && !r.inCatalog && !r.simulatedRead))
    const said = at("去旧栈桥看看。")
    assert.deepEqual(said.upstream.lookup.readableIds, ["card:pier", "card:j"])
    assert.deepEqual(said.upstream.lookup.assumedReads, ["card:pier", "card:j"])
    assert.ok(said.resources.every((r) => r.simulatedRead && r.residencyStatus === "delivered_this_turn"))
  }),
)
