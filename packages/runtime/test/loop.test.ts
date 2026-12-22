import { committed, laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { HatId, ProductId, type NodeId } from "../src/ids.ts"
import { windowBudget, type WindowBudget } from "../src/budget.ts"
import { projectModelTranscript } from "../src/projection.ts"
// The session (src/session.ts) on a scripted model, through its interface only: actions in, events out, nodes read
// back. Every stage's request shape (from `call` events) and the node's contents are asserted. The script answers by
// phase name and by what the request says; reveals, kills and cuts are queued per turn.
import {
  NoModel,
  ConnectionError,
  fake,
  fakeText,
  type FakeCall,
  type Message,
  type FakeReply,
} from "@effect-tavern/provider"
import { Cause, Effect, Stream } from "effect"
import assert from "node:assert/strict"
import * as Log from "../src/log.ts"
import type { Turn } from "../src/session.ts"
import { prose } from "../src/journal.ts"
import { cardView, makeSession, outcome, type Event } from "../src/session.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { chat, full, recordingPlayer as player } from "./cards/index.ts"
import { defaultAnswer, lookupAnswer, readStage } from "../support/script.ts"

// ───────── Scripted model ─────────
const narrations: Array<"plain" | "fire" | "kill" | "cut" | "long" | "slop"> = []
const records: Array<{ state?: Record<string, unknown>; events?: string[] }> = []
let n = 0
function script(o: FakeCall): FakeReply {
  const doc = readStage(o)
  const { phase, subject: want } = doc
  const last = o.prompt.at(-1)!
  let out: string
  let reason: "stop" | "length" = "stop"
  let delay: number | undefined
  switch (phase) {
    case "lookup":
      return lookupAnswer(o, /about (.+)/i.exec(want)?.[1])
    case "record": {
      if (doc.asked.length) {
        return defaultAnswer(doc, {
          options: ["O1", "O2", "O3", "O4"],
          inner: `INNER#${n}`,
        })
      }
      const next = records.shift() ?? {}
      const state: Record<string, unknown> = {
        scene: { place: `P#${n}`, present: [{ name: "B", mood: "calm" }] },
        ...(/^Player's line: (ask about|names) li/im.test(want) ? { people: [{ name: "Li", note: `N#${n}` }] } : {}),
        ...next.state,
      }
      return defaultAnswer(doc, {
        state,
        events: next.events ?? [`NOTE#${n}`],
      })
    }
    default: {
      if (last.role === "assistant") {
        out = " …and the rest."
        break
      } // resumed after a cut
      const how = narrations.shift() ?? "plain"
      const mayReveal = o.prompt.some((m) => fakeText(m).includes("白鹤刺青"))
      out = `PROSE#${++n}${how === "fire" && mayReveal ? " the sleeve tears, a crane tattoo" : ""}${how === "kill" ? " KILL" : ""}`
      if (how === "cut") {
        out += " partial"
        reason = "length"
      }
      if (how === "long") {
        out += " the road winds on through the bamboo".repeat(4)
        delay = 1
      }
      if (how === "slop") {
        out += `.${" The road winds on.".repeat(12)} His knuckles went white. Rain fell. Her knuckles stayed white.`
        delay = 1
      }
      break
    }
    case "polish":
      // a target that "went" white is rewritten, any other is echoed back unchanged
      out = JSON.stringify(
        Object.fromEntries(doc.targets.map(([id, s]) => [id, /went/.test(s) ? "He clenched his fist." : s])),
      )
  }
  return { text: out, cut: reason === "length", delay } // delay: a stop needs the stream to still be running
}

const stateOf = (node: { state: unknown }) => node.state as Record<string, unknown>

// ───────── Through the interface: every event kept, the node read off the end ─────────
const scripted = fake((o) => script(o))
const model = () => scripted
// No ceiling until the loop brings one: `keepTwo` sets it to what the last two exchanges before a turn cost, so that
// turn's narrator reads those two and no more.
let budget: WindowBudget = { ...windowBudget(), stride: 1 }
const S = makeSession({ card: full, rows: () => player, model, budget: () => budget }) // the RPG card
const keepTwo = (head: NodeId) => {
  const exchanges = projectModelTranscript(Log.chain(S.log, head)).slice(-2)
  assert.ok(exchanges.every((e) => e.kind === "exchange"))
  budget = { ...budget, ceiling: exchanges.reduce((s, e) => s + e.tokens, 0) }
}
test("scripted turns preserve streaming, state, deliveries, caching and branch edits", async () => {
  assert.equal(S.meta.hasPlayerCharacter, true) // the default channel the client opens on: undeclared is act
  const N = makeSession({ card: { ...full, hasPlayerCharacter: false }, rows: () => player, model })
  assert.equal(N.meta.hasPlayerCharacter, false)
  assert.deepEqual(N.layer.snippets, S.layer.snippets)
  // With no lore, it takes a prefill, so truncated prose can continue (the `cut` turn)
  const C = makeSession({ card: chat, rows: () => player, model: () => ({ ...scripted, prefill: true }) })
  // no state and every theater off: a turn is narrate alone, record has nothing to ask and makes no call
  const { state: _noState, ...chatBare } = chat
  const Q = makeSession({
    card: { ...chatBare, theaters: [] },
    rows: () => ({
      pack: {
        ...player.pack!,
        theaters: player.pack!.theaters!.map((p) => ({ ...p, on: false })),
      },
    }),
    model,
  })
  const program = Effect.gen(function* () {
    const c0 = yield* go(C.perform({ kind: "advance", parent: null, input: { text: "hello" } }))
    assert.deepEqual(calls(), ["narrate", "record", "record"])
    assert.deepEqual(c0.read, [])
    // The event stream: a stage announced before each call, the prose streamed by part, the node last.
    assert.deepEqual(
      events.filter((e) => e.kind === "stage").map((e) => e.phase),
      ["narrate", "record", "record"],
    )
    assert.deepEqual(
      made()
        .filter((e) => e.product)
        .map((e) => e.product),
      ["options"],
    )
    assert.equal(
      events
        .filter((e) => e.kind === "delta")
        .map((e) => (e.part.type === "text-delta" ? e.part.text : ""))
        .join(""),
      prose(c0),
    )
    // the last change carries the revision the story stands at once the turn has landed
    assert.deepEqual(events.at(-1), { kind: "change", node: C.node(c0.id), head: c0.id, revision: C.revision() })
    // Theaters: the default `inner` stays off; `options` is generated; state.scene is updated.
    assert.deepEqual(Object.keys(c0.theaters).sort(), ["options"])
    assert.deepEqual(c0.theaters.options, ["O1", "O2", "O3", "O4"])
    assert.deepEqual((C.context(c0.id).state as Record<string, unknown>).scene, {
      place: "P#1",
      present: [{ name: "B", mood: "calm" }],
    })

    let i = calls().length
    const t1 = yield* go(S.perform({ kind: "advance", parent: null, input: { text: "ask about li" } }))
    assert.ok(!str(prompts("lookup")[0]).includes("Index:"))
    assert.deepEqual(since(i), ["lookup", "narrate", "record", "record"])
    assert.deepEqual(t1.read, [{ id: "li", layer: 1 }])
    assert.equal(S.node(t1.id).delivered[0].text, full.lore.find((e) => e.id === "li")!.layers![0])
    assert.ok(
      str(lastNarr()).includes(full.lore.find((e) => e.id === "li")!.layers![0]) &&
        !str(lastNarr()).includes(full.lore.find((e) => e.id === "li")!.layers![1]),
    )
    assert.ok(str(lastNarr()).includes(full.fiction[1].text!))
    assert.deepEqual((S.context(t1.id).state as Record<string, unknown>).people, [{ name: "Li", note: "N#2" }])
    assert.deepEqual(t1.record?.events, ["NOTE#2"])

    // Turn 2 has no lookup delivery. Record settles bond -> 4 and strike:hit after the narrator receives the current scene.
    i = calls().length
    narrations.push("fire")
    records.push({ state: { bond: 4 }, events: ["strike:hit"] })
    const t2 = yield* go(S.perform({ kind: "advance", parent: t1.id, input: { text: "strike B", note: "NOTE#2" } }))
    assert.equal(stateOf(S.node(t2.id)).bond, 4)
    assert.deepEqual(since(i), ["narrate", "record", "record"])
    assert.deepEqual(S.node(t2.id).playerCatalog, [])
    assert.deepEqual(t2.read, [])
    assert.ok(str(lastNarr()).includes('"place":"P#2"'))
    assert.equal(t2.input.note, "NOTE#2")
    assert.ok(str(lastNarr()).includes("Player note: NOTE#2"))
    assert.ok(!str(lastNarr()).includes("<ledger>"))

    // Turn 3: history carries both lore layers; the previous note and tone are gone; head is byte-identical.
    i = calls().length
    records.push({ state: { bond: 8 }, events: ["NOTE#4"] })
    const t3 = yield* go(S.perform({ kind: "advance", parent: t2.id, input: { text: "speak about Li" } }))
    const v3 = str(lastNarr())
    assert.deepEqual(t3.read, [{ id: "li", layer: 2 }])
    assert.ok(
      v3.includes(full.lore.find((e) => e.id === "li")!.layers![1]) &&
        v3.includes(full.lore.find((e) => e.id === "li")!.layers![0]) &&
        v3.includes(prose(t2)),
    )
    assert.ok(!v3.includes("Player note: NOTE#2"))
    assert.ok(v3.includes(full.fiction[1].text!)) // bond was 4 when this head was built; the update lands after prose
    assert.equal(stateOf(S.node(t3.id)).bond, 8)
    assert.deepEqual(prompts("narrate").at(-1)!.slice(0, 2), prompts("narrate").at(-2)!.slice(0, 2))
    const [standing, fiction] = prompts("narrate").at(-1)!.map(msgText)
    assert.ok(standing.startsWith("<standing_context>"))
    assert.ok(standing.includes(full.persona!.text!))
    assert.ok(standing.includes(full.lore.find((e) => e.id === "setting")!.text!))
    assert.ok(standing.includes(player.pack!.entries![0].text))
    assert.equal(
      fiction,
      `<fiction>\n${full.fiction[0].text!}\n\n${full.fiction[1].text!}\n\n${full.fiction.at(-1)!.text!}\n</fiction>`,
    )
    assert.deepEqual(since(i), ["narrate", "record", "record"])
    // The fake speaks openai-compatible, which caches on its own: the zones request.ts marks (request.test.ts) reach it
    // as no breakpoint at all (provider cache.ts).
    assert.ok(
      prompts("narrate")
        .at(-1)!
        .every((m) => m.providerOptions?.anthropic === undefined),
    )

    // Truncation: one node, prose concatenated, two narrate calls, second prompt ends with the partial as assistant.
    i = calls().length
    narrations.push("cut")
    const t4 = yield* go(C.perform({ kind: "advance", parent: c0.id, input: { text: "more" } }))
    assert.deepEqual(since(i), ["narrate", "narrate", "record", "record"])
    assert.ok(prose(t4).endsWith("partial …and the rest."))
    const resumed = prompts("narrate").at(-1)!.at(-1)!
    assert.equal(resumed.role, "assistant")
    assert.deepEqual([C.log.nodes.size, S.log.nodes.size], [2, 3])

    i = calls().length
    narrations.push("kill")
    records.push({ state: { bond: 16 }, events: ["warmth:close"] })
    const t5 = yield* go(S.perform({ kind: "advance", parent: t3.id, input: { text: "finish him" } }))
    assert.equal(since(i).filter((s) => s === "narrate").length, 1)
    assert.match(prose(t5), /KILL/)
    // The band switched: bond reached 8 at t3's record, so t5's head reads the warm fragment and not the cool one.
    const v5 = str(lastNarr())
    assert.ok(v5.includes(full.fiction[2].text!) && !v5.includes(full.fiction[1].text!))
    // prefix intact: the frame message, and the fiction block's text up to the band
    assert.equal(msgText(prompts("narrate").at(-1)![0]), standing)
    assert.ok(msgText(prompts("narrate").at(-1)![1]).startsWith(`<fiction>\n${full.fiction[0].text!}\n\n`))
    // nothing to run from: an act of nothing, an edit of nothing
    for (const ex of [
      yield* Effect.exit(go(S.perform({ kind: "advance", parent: t3.id, input: { text: "" } }))),
      yield* Effect.exit(go(S.perform({ kind: "edit", node: t3.id }))),
    ])
      assert.ok(ex._tag === "Failure" && /a turn needs input|nothing to edit/.test(String(Cause.squash(ex.cause))))
    i = calls().length
    keepTwo(t5.id)
    const t6 = yield* go(S.perform({ kind: "advance", parent: t5.id, input: { text: "rest" } }))
    assert.ok(!str(lastNarr()).includes("<correction>"))
    // Record events carry into the next turn's lore gate: t5's "warmth:close" opens li's third layer on t6.
    assert.ok(S.node(t5.id).events.includes("warmth:close"))
    assert.deepEqual(since(i), ["narrate", "record", "record"])
    assert.ok(t6.read.some((d) => d.id === "li" && d.layer === 3))
    assert.ok(str(lastNarr()).includes(full.lore.find((e) => e.id === "li")!.layers![2]))
    assert.equal(stateOf(S.node(t6.id)).bond, 16)

    // The recent transcript in the loop: room for two exchanges, so t1 and t2 fall before the cut.
    const v6 = str(lastNarr())
    assert.ok(!v6.includes(prose(t1)) && !v6.includes(prose(t2)) && v6.includes(prose(t3)) && v6.includes(prose(t5)))
    assert.ok(
      v6.includes(full.lore.find((e) => e.id === "li")!.layers![1]) &&
        v6.includes(full.lore.find((e) => e.id === "li")!.layers![0]),
    ) // lore delivered on turns before the cut stays resident
    // Lore dedupe still sees the deliveries before the cut; advancing under the same room moves the cut forward.
    i = calls().length
    keepTwo(t6.id)
    const t7 = yield* go(S.perform({ kind: "advance", parent: t6.id, input: { text: "speak about Li" } }))
    assert.deepEqual(since(i), ["narrate", "record", "record"])
    assert.deepEqual(t7.read, [])
    keepTwo(t7.id)
    yield* go(S.perform({ kind: "advance", parent: t7.id, input: { text: "wait more" } }))
    const v8 = str(lastNarr())
    assert.ok(!v8.includes(prose(t3)) && v8.includes(prose(t6)))
    // A sibling of t7 re-renders the shorter path under t6, independent of t8's further cut.
    keepTwo(t6.id)
    const t7b = yield* go(S.perform({ kind: "swipe", node: t7.id }))
    const v7b = str(lastNarr())
    assert.deepEqual([t7b.parent, t7b.input], [t6.id, t7.input])
    assert.ok(v7b.includes(prose(t5)) && v7b.includes(prose(t6)) && !v7b.includes(prose(t2)))
    budget = { ...budget, ceiling: null }

    // Reword keeps the frozen direction and deliveries under the same parent.
    i = calls().length
    const w = yield* go(S.perform({ kind: "reword", node: t2.id }))
    assert.deepEqual(since(i), ["narrate", "record", "record"])
    assert.deepEqual([w.parent, w.read, w.deliveries, w.input.note], [t2.parent, t2.read, t2.deliveries, t2.input.note])
    assert.deepEqual([t2.sibling, t7b.sibling, w.sibling], [undefined, "swipe", "reword"]) // which action made it, for a version list
    // a reword with a word to the narrator: it rides as this sibling's note, in the request and on the record
    const w2 = yield* go(S.perform({ kind: "reword", node: t2.id, note: "plainer" }))
    assert.equal(w2.input.note, "NOTE#2\nplainer") // joined to the note the turn already had
    assert.ok(str(lastNarr()).includes("plainer"))

    // A greeting with an opening: its patches fold into the state before the first turn (the head reads the warm band,
    // not the initial cool one), and its events are carried into that turn's gate: bond 8 floors li at layer 2, so the
    // window opens layer 3 on turn 1 of this branch over layers 1 and 2 nobody read.
    const g = laid(S, {
      text: "G",
      patches: [{ op: "replace", path: "/bond", value: 8 }],
      events: ["warmth:close"],
    }).node!
    assert.equal(stateOf(g).bond, 8)
    i = calls().length
    const t9 = yield* go(S.perform({ kind: "advance", parent: g.turn.id, input: { text: "wait" } }))
    assert.deepEqual(since(i), ["lookup", "narrate", "record", "record"])
    assert.deepEqual(t9.read, [
      { id: "li", layer: 1 },
      { id: "li", layer: 2 },
      { id: "li", layer: 3 },
    ])
    assert.ok(str(lastNarr()).includes(full.lore.find((e) => e.id === "li")!.layers![2]))
    assert.ok(
      full.lore
        .find((e) => e.id === "li")!
        .layers!.slice(0, 2)
        .every((l) => str(lastNarr()).includes(l)),
    )
    assert.deepEqual(S.node(t9.id).playerCatalog, []) // nothing under the window is left unread
    assert.ok(str(lastNarr()).includes(full.fiction[2].text!) && str(lastNarr()).includes("G"))
    // A reword reads t9's read back with the window's layers already in it: delivered once, not twice.
    assert.deepEqual((yield* go(S.perform({ kind: "reword", node: t9.id }))).read, t9.read)
    i = calls().length
    for (const t of S.log.nodes.values()) S.node(t.id) // replay: every projection from recorded outputs, no call
    assert.equal(calls().length, i)
    // An opening edited: the player's prose replaces the greeting's in a sibling root, the opening's effects kept, no
    // call made (there is no line or note for record to read the prose against).
    const ge = yield* go(S.perform({ kind: "edit", node: g.turn.id, text: "G2" }))
    assert.deepEqual([since(i), ge.parent, prose(ge), ge.pre, ge.sibling], [[], null, "G2", g.turn.pre, "edit"])
    assert.equal(stateOf(S.node(ge.id)).bond, 8)

    const size = S.log.nodes.size
    const d = yield* go(
      S.perform({ kind: "runStage", node: t3.id, stage: "theater", product: ProductId.make("inner") }),
    )
    assert.deepEqual(since(i), ["record"])
    const demanded = str(made().at(-1)!.msgs)
    assert.ok(demanded.includes(prose(t3)))
    assert.match(demanded, /inner: What the character thought/)
    assert.ok(/^INNER#\d+$/.test(d.theaters.inner as string))
    i = calls().length
    yield* go(S.perform({ kind: "runStage", node: t3.id, stage: "theater", product: ProductId.make("options") }))
    assert.deepEqual(since(i), ["record"])
    assert.equal(S.log.nodes.size, size)
    assert.equal(S.node(t5.id).turn.theaters.inner, undefined)
    assert.equal(S.node(t3.id).turn.theaters.inner, d.theaters.inner) // the amended node is what the path sees

    // ───────── Player actions on a node ─────────
    // Edit settles the player's prose on a sibling of t2, using its frozen pre-turn context.
    i = calls().length
    const e = yield* go(S.perform({ kind: "edit", node: t2.id, text: "EDITED: the sleeve tears, a crane tattoo" }))
    assert.deepEqual(since(i), ["record", "record"])
    assert.deepEqual(
      [e.parent, e.read, e.input.note, prose(e)],
      [t2.parent, t2.read, t2.input.note, "EDITED: the sleeve tears, a crane tattoo"],
    )
    assert.equal(e.sibling, "edit")
    assert.ok(str(prompts("record").at(-1)!).includes("EDITED"))
    // edit with the line revised and the prose kept: the same sibling shape, the record redone over the new words
    i = calls().length
    const r = yield* go(S.perform({ kind: "edit", node: t2.id, input: { text: "REVISED line" } }))
    assert.deepEqual(since(i), ["record", "record"])
    assert.deepEqual(
      [r.parent, r.input.text, prose(r), r.input.note, r.sibling],
      [t2.parent, "REVISED line", prose(t2), undefined, "edit"],
    )
    assert.ok(str(prompts("record").at(-1)!).includes("REVISED line"))
    // edit whose prose breaks a rule: the player's words stand when record runs
    i = calls().length
    const v = yield* go(S.perform({ kind: "edit", node: t2.id, text: "EDITED: KILL" }))
    assert.deepEqual([since(i), prose(v)], [["record", "record"], "EDITED: KILL"])

    // setField: a patch applied on t3; out-of-range value is refused and leaves node untouched.
    i = calls().length
    assert.throws(() =>
      committed(S.perform({ kind: "setField", node: t3.id, patches: [{ op: "replace", path: "/bond", value: 999 }] })),
    )
    assert.equal(
      stateOf(
        committed(S.perform({ kind: "setField", node: t3.id, patches: [{ op: "replace", path: "/bond", value: 20 }] }))
          .node!,
      ).bond,
      20,
    )
    assert.equal(calls().length, i)

    // Card lore is model-only by default; it never leaks into the player's menu.
    const p0 = laid(S, { text: "G", patches: [{ op: "replace", path: "/bond", value: 8 }] }).node!
    assert.deepEqual(S.node(p0.id).playerCatalog, [])
    const t10 = yield* go(S.perform({ kind: "advance", parent: p0.id, input: { text: "wait" } }))
    // stop: the player halts the prose while it streams (the signal completes on the first delta). The text so far is the
    // reply, nothing after narrate runs, the node says `stopped`; "go on" is a note child that reads the partial back.
    i = calls().length
    narrations.push("long")
    const halt = makeSignal()
    const t12 = yield* go(
      S.perform({ kind: "advance", parent: t10.id, input: { text: "wait" } }, halt.signal).pipe(
        Stream.tap((e) => Effect.sync(() => e.kind === "delta" && halt.send({ kind: "stop" }))),
      ),
    )
    assert.deepEqual(since(i), ["lookup", "narrate"])
    assert.equal(t12.proseStatus, "stopped")
    assert.ok(prose(t12).startsWith("PROSE#") && prose(t12).length < 100, prose(t12))
    assert.equal(made().findLast((e) => e.phase === "narrate")!.out, prose(t12)) // the narrate call reports what was kept
    const t13 = yield* go(S.perform({ kind: "advance", parent: t12.id, input: { text: "", note: "继续。" } }))
    assert.ok(str(lastNarr()).includes(prose(t12)) && t13.proseStatus === "generated")

    // an option is sent as any typed input is (the client fills the box): a child of c0 with that text as its line; on
    // a note card the same send is a direction, never a line in the story
    const t11 = yield* go(C.perform({ kind: "advance", parent: c0.id, input: { text: "O2" } }))
    assert.deepEqual([t11.parent, t11.input], [c0.id, { text: "O2" }])
    const n0 = yield* go(N.perform({ kind: "advance", parent: null, input: { text: "", note: "开场" } }))
    const n1 = yield* go(N.perform({ kind: "advance", parent: n0.id, input: { text: "", note: "O2" } }))
    assert.deepEqual(n1.input, { text: "", note: "O2" })
    i = calls().length
    const q0 = yield* go(Q.perform({ kind: "advance", parent: null, input: { text: "hello" } }))
    assert.deepEqual([since(i), q0.theaters], [["narrate"], {}])

    // ───────── Derived lore counters in the window (§8 item 4), and a card's theater override ─────────
    const echo = {
      id: "echo",
      layers: ["E1", "E2", "E3"],
      unlock: { all: [] },
      offer: {
        all: [
          { path: "lore.echo.since", op: "gte", value: 2 },
          { path: "lore.echo.shown", op: "lt", value: 2 },
        ],
      },
    } as const
    const E = makeSession({
      card: {
        ...full,
        lore: [...full.lore, echo],
        theaters: [
          ...(full.theaters ?? []),
          { ...player.pack!.theaters!.find((p) => p.id === "options")!, text: "ASK#options" },
        ],
      },
      rows: () => player,
      model,
    })
    narrations.push("fire")
    const a = yield* go(E.perform({ kind: "advance", parent: null, input: { text: "wait" } }))
    assert.ok(a.read.some((d) => d.id === "echo" && d.layer === 2))
    assert.ok(made().some((e) => e.product === "options" && str(e.msgs).includes("ASK#options")))

    // ───────── Stages bound to connections: a named stage gets its model, the rest the default ─────────
    let light = 0
    const lookup = fake((o) => (light++, script(o)))
    const B = makeSession({ card: full, rows: () => player, model: (p) => (p === "lookup" ? lookup : scripted) })
    const before = made().length
    yield* go(B.perform({ kind: "advance", parent: null, input: { text: "about li" } }))
    const phases = made()
      .slice(before)
      .map((e) => e.phase)
    assert.deepEqual([light, phases.filter((p) => p === "lookup").length], [1, 1])
    assert.ok(phases.includes("narrate") && phases.includes("record")) // unnamed: the default answered them
    // ───────── The connection's hat, resolved per request by id; a tail-placed player fragment ─────────
    const H = makeSession({
      card: full,
      rows: () => ({
        pack: {
          ...player.pack!,
          entries: [...player.pack!.entries!, { activation: "always", id: "taste", text: "TASTE-TAIL", at: "tail" }],
        },
      }),
      model: () => ({ ...scripted, hat: "h" }),
      hat: (id) =>
        id === "h"
          ? { id: HatId.make(id), name: "h", narrate: { tail: [{ role: "user", text: "HAT-TAIL" }] } }
          : undefined,
    })
    yield* go(H.perform({ kind: "advance", parent: null, input: { text: "about li" } }))
    assert.deepEqual(lastNarr().slice(-2).map(msgText), [
      `<writing_tail>\n<item>\nTASTE-TAIL\n</item>\n</writing_tail>`,
      "HAT-TAIL",
    ])
    assert.ok(!str(prompts("record").at(-1)!).includes("TAIL"))

    // ───────── Polish: code finds lexicon hits in the final prose, one call rewrites those sentences only ─────────
    let polishing = {
      pack: {
        ...player.pack!,
        lexicon: [{ id: "knuckles", pattern: "knuckles.{0,18}?white", tag: "cliche" as const, enabled: true }],
      },
    }
    const P = makeSession({
      card: chat,
      rows: () => polishing,
      model,
    })
    i = calls().length
    narrations.push("slop")
    const p1 = yield* go(P.perform({ kind: "advance", parent: null, input: { text: "hello" } }))
    assert.deepEqual(since(i), ["narrate", "polish", "record", "record"])
    const asked = str(prompts("polish").at(-1)!)
    assert.ok(
      asked.includes('<target id="hit-1" tags="cliche" hits="knuckles went white">His knuckles went white.</target>'),
      asked,
    )
    assert.ok(asked.includes("<guide>") && asked.includes("- cliche:") && !/A: |PROSE#\d+\n/.test(asked.split("\n")[0]))
    assert.ok(prose(p1).endsWith(" He clenched his fist. Rain fell. Her knuckles stayed white."), prose(p1))
    assert.ok(
      str(prompts("record").at(-1)!).includes("He clenched his fist.") &&
        !/went white/.test(str(prompts("record").at(-1)!)),
    )
    // The player's toggle off: no call, the prose stands.
    polishing = { pack: { ...polishing.pack, lexicon: polishing.pack.lexicon.map((e) => ({ ...e, enabled: false })) } }
    i = calls().length
    narrations.push("slop")
    const p2 = yield* go(P.perform({ kind: "advance", parent: p1.id, input: { text: "hello" } }))
    assert.deepEqual([since(i), /went white/.test(prose(p2))], [["narrate", "record", "record"], true])
    polishing = { pack: { ...polishing.pack, lexicon: polishing.pack.lexicon.map((e) => ({ ...e, enabled: true })) } }
    // The player's own prose (an edit) is never rewritten, hits or not.
    i = calls().length
    const p3 = yield* go(P.perform({ kind: "edit", node: p1.id, text: prose(p2) }))
    assert.deepEqual([since(i), prose(p3)], [["record", "record"], prose(p2)])
    // A stopped stream is not polished: halted past the floor, the hits in the kept prose stand.
    i = calls().length
    narrations.push("slop")
    const enough = makeSignal()
    let streamed = ""
    const p4 = yield* go(
      P.perform({ kind: "advance", parent: p1.id, input: { text: "hello" } }, enough.signal).pipe(
        Stream.tap((e) =>
          Effect.sync(() => {
            if (e.kind === "delta" && e.part.type === "text-delta") streamed += e.part.text
            if (/went white/.test(streamed)) enough.send({ kind: "stop" })
          }),
        ),
      ),
    )
    assert.deepEqual([since(i), p4.proseStatus, /went white/.test(prose(p4))], [["narrate"], "stopped", true])

    // An ancestor edit validates every branch before writing. Reopening restores every branch.
    let saved: Log.Snapshot<Turn> | undefined
    const store: Log.Store<Turn> = {
      read: () => saved,
      write: (_, log) => {
        saved = Log.snapshot(log)
      },
    }
    const opts = {
      card: {
        ...chat,
        fiction: [],
        state: {
          schema: {
            type: "object",
            properties: { hp: { type: "integer", minimum: 0, maximum: 10 } },
            required: ["hp"],
          },
          initial: { hp: 10 },
        },
      },
      rows: () => player,
      model,
      store,
    }
    const tree = makeSession(opts)
    const root = laid(tree, { text: "opening" }).node!.id
    const branch = yield* go(tree.perform({ kind: "advance", parent: root, input: { text: "strike" } }))
    yield* go(tree.perform({ kind: "advance", parent: root, input: { text: "rest" } })) // head is on the other branch
    const correction = committed(
      tree.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/hp", value: 0 }] }),
    )
    assert.ok(correction.invalidated?.includes(branch.id))
    assert.equal(stateOf(tree.node(branch.id)).hp, 0)
    assert.equal(tree.snapshot().nodes.length, 3)
    committed(tree.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/hp", value: 5 }] }))
    assert.equal(stateOf(tree.node(branch.id)).hp, 5)
    const reopened = makeSession(opts)
    assert.deepEqual(reopened.snapshot(), tree.snapshot())
    assert.equal(
      (yield* go(reopened.perform({ kind: "advance", parent: branch.id, input: { text: "strike" } }))).parent,
      branch.id,
    )

    // A dynamic opening (#148): a greeting with a note, the player's opening patches on an `x-start` field after the
    // greeting's patches, and the player's note after the card's.
    const dyn = makeSession({
      card: {
        ...full,
        greetings: [
          { text: "SHOWN", note: "OPEN the scene", events: ["warmth:close"] },
          { text: "STATIC", events: ["warmth:close"] },
        ],
      },
      rows: () => player,
      model,
    })
    i = calls().length
    const d0 = yield* go(
      dyn.perform({ kind: "greet", patches: [{ op: "replace", path: "/bond", value: 8 }], note: "a wish" }),
    )
    assert.deepEqual(since(i), ["lookup", "narrate", "record", "record"])
    assert.deepEqual(
      [d0.parent, d0.input, d0.pre],
      [
        null,
        { text: "", note: "OPEN the scene\n\na wish" },
        { patches: [{ op: "replace", path: "/bond", value: 8 }], events: ["warmth:close"] },
      ],
    )
    assert.equal(stateOf(dyn.node(d0.id)).bond, 8)
    assert.ok(str(lastNarr()).includes(full.fiction[2].text!) && !str(lastNarr()).includes("SHOWN")) // text not prepended
    assert.ok(d0.read.some((d) => d.id === "li" && d.layer === 3))
    // Record receives the same direction derived from input.note as narration; its scene still consists of the published prose.
    assert.ok(str(prompts("record").at(-1)!).includes(`Player note: ${d0.input.note}`))
    // a swipe and a reword of the dynamic root keep its opening, and their state is the opened one
    const ds = yield* go(dyn.perform({ kind: "swipe", node: d0.id }))
    const dr = yield* go(dyn.perform({ kind: "reword", node: d0.id }))
    assert.deepEqual([ds.pre, dr.pre, ds.sibling, dr.sibling], [d0.pre, d0.pre, "swipe", "reword"])
    assert.deepEqual([stateOf(dyn.node(ds.id)).bond, stateOf(dyn.node(dr.id)).bond], [8, 8])
    // a text greeting without a note stays static (no call), the player's opening appended to its patches
    i = calls().length
    const st = yield* go(
      dyn.perform({ kind: "greet", greeting: 1, patches: [{ op: "replace", path: "/bond", value: 8 }] }),
    )
    assert.deepEqual(
      [since(i), prose(st), st.pre],
      [[], "STATIC", { patches: [{ op: "replace", path: "/bond", value: 8 }], events: ["warmth:close"] }],
    )
    // the opening's events reach one gate: the narrated root's own, never again on its turn 1; a static root has no gate,
    // so its turn 1 reads them (li offered there, not under the dynamic root)
    const d1 = yield* go(dyn.perform({ kind: "advance", parent: d0.id, input: { text: "wait" } }))
    const s1 = yield* go(dyn.perform({ kind: "advance", parent: st.id, input: { text: "wait" } }))
    assert.deepEqual(d1.read, [])
    assert.ok(s1.read.some((d) => d.id === "li" && d.layer === 3))
    // only `x-start` fields: hp is not one
    assert.match(
      (yield* Effect.flip(
        Stream.runDrain(dyn.perform({ kind: "greet", patches: [{ op: "replace", path: "/hp", value: 5 }] })),
      )).message,
      /hp|not a field the player sets|start/i,
    )
    // a card with no greetings opens from the player's note alone; with neither, there is nothing to open
    const bare = makeSession({ card: { ...full, greetings: [] }, rows: () => player, model })
    assert.equal((yield* go(bare.perform({ kind: "greet", note: "start here" }))).input.note, "start here")
    assert.match((yield* Effect.flip(Stream.runDrain(bare.perform({ kind: "greet" })))).message, /no greeting 0/)
    // the client sees the note's first line where a greeting has no text, never the note itself
    assert.deepEqual(cardView({ ...full, greetings: [{ note: "line one\nline two" }] }).greetings, [
      { text: "line one", narrated: true },
    ])
    // what an opening sets at the start is the runtime's business: a client is told its name and its words
    assert.deepEqual(
      cardView({
        ...full,
        greetings: [
          { title: "第一夜", text: "门开了。", patches: [{ op: "replace", path: "/hp", value: 5 }], events: ["开门"] },
        ],
      }).greetings,
      [{ title: "第一夜", text: "门开了。" }],
    )
  })
  await Effect.runPromise(program)
  for (const error of [
    new NoModel(),
    new ConnectionError({ code: "provider-no-key", message: "missing fixture key" }),
  ]) {
    const session = makeSession({
      card: chat,
      rows: () => player,
      model: () => {
        throw error
      },
    })
    const failure = await Effect.runPromise(
      Effect.flip(Stream.runDrain(session.perform({ kind: "advance", parent: null, input: { text: "hello" } }))),
    )
    assert.equal(failure, error)
  }
})

const events: Event[] = []

const made = () => events.filter((e) => e.kind === "call")

const calls = () => made().map((e) => e.phase)

const prompts = (phase: string) =>
  made()
    .filter((e) => e.phase === phase && !e.product)
    .map((e) => e.msgs)

const lastNarr = () => prompts("narrate").at(-1)!

const since = (i: number) => calls().slice(i)

const msgText = (m: Message) =>
  typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join("")

const str = (p: readonly Message[]) => p.map(msgText).join("\n")

const go = (s: Stream.Stream<Event, unknown>) =>
  outcome(s.pipe(Stream.tap((e) => Effect.sync(() => void events.push(e)))))
