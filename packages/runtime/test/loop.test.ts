import { test } from "vite-plus/test"
import { HatId, ProductId, memoryResourceId } from "../src/ids.ts"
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
import { cardView, makeSession, outcome, perform, type Event } from "../src/session.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { chat, full, recordingPlayer as player } from "./cards/index.ts"
import { defaultAnswer, lookupAnswer, readStage } from "../support/script.ts"

// ───────── Scripted model ─────────
const narrations: Array<"plain" | "fire" | "kill" | "cut" | "long" | "slop"> = []
const warmths: string[] = [] // scripted readout answers; default "flat"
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
    case "direct":
      out = JSON.stringify({ nextDirection: `TONE#${n}` })
      break
    case "record": {
      // Each readout question is answered from the script, else "flat"; the script knows the wuxia card's product shapes.
      const answers = Object.fromEntries(
        doc.questions.map(({ id, options }) => {
          const chosen =
            id === "warmth"
              ? (warmths.shift() ?? "flat")
              : /strike B/.test(want) && options.includes("hit")
                ? "hit"
                : options[0]
          return [id, chosen]
        }),
      )
      const canned: Record<string, unknown> = {
        notes: `NOTE#${n}`,
        options: ["O1", "O2", "O3", "O4", "O5"], // five: the cap cuts to four
        scene: { place: `P#${n}`, present: [{ name: "B", mood: "calm" }] },
        // "names li" rows Li too, on a line the lookup script does not read from
        people: /^Player's line: (ask about|names) li/im.test(want) ? [{ name: "Li", note: `N#${n}` }] : [],
        inner: `INNER#${n}`,
      }
      return defaultAnswer(doc, { ...canned, answers })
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

// ───────── Through the interface: every event kept, the node read off the end ─────────
const scripted = fake((o) => script(o))
const model = () => scripted
// Scripted prose is a few tokens a turn, so a budget of 0 folds as early as `keep` and `block` allow: two turns kept,
// the boundary a block of two behind them.
const policy = { budget: 0, keep: 2, block: 2 }
const S = makeSession({ card: full, rows: () => player, model, policy }) // the RPG card
test("scripted turns preserve streaming, state, deliveries, caching and branch edits", async () => {
  assert.equal(S.meta.hasPlayerCharacter, true) // the default channel the client opens on: undeclared is act
  const N = makeSession({ card: { ...full, hasPlayerCharacter: false }, rows: () => player, model })
  assert.equal(N.meta.hasPlayerCharacter, false)
  assert.deepEqual(N.layer.snippets, S.layer.snippets)
  // With no readouts, lore or director, it takes a prefill, so truncated prose can continue (the `cut` turn)
  const C = makeSession({ card: chat, rows: () => player, model: () => ({ ...scripted, prefill: true }) })
  // every product off and no readouts: a turn is narrate alone, record has nothing to ask and makes no call
  const Q = makeSession({
    card: { ...chat, products: [] },
    rows: () => ({
      pack: {
        ...player.pack!,
        products: player.pack!.products!.map((p) => ({ ...p, on: false })),
      },
    }),
    model,
  })
  const program = Effect.gen(function* () {
    const c0 = yield* go(C.act(null, { text: "hello" }))
    assert.deepEqual(calls(), ["narrate", "record", "record"])
    assert.deepEqual([c0.read, c0.direction], [[], undefined])
    assert.deepEqual(c0.answers, {}) // no readouts declared: record only takes the products
    assert.ok(!/Questions/.test(str(prompts("record")[0])))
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
    assert.deepEqual(events.at(-1), { kind: "change", node: C.node(c0.id), head: c0.id })
    // Products: the default `inner` stays off; `options` (switched on by the card) is capped by code to four; the feed
    // record `scene` is stored whole; unchanged `people` is absent this turn.
    assert.deepEqual(Object.keys(c0.products).sort(), ["notes", "options"])
    assert.deepEqual(c0.products.options, ["O1", "O2", "O3", "O4"])
    assert.deepEqual(C.context(c0.id).world.scene, { place: "P#1", present: [{ name: "B", mood: "calm" }] })
    assert.ok(
      /^notes: One or two plain sentences/m.test(str(prompts("record")[0])) &&
        /^scene: 当前场景所在的位置/m.test(str(prompts("record")[0])),
    )

    let i = calls().length
    const t1 = yield* go(S.act(null, { text: "ask about li" }))
    // the lookup's index names every entry by its hook, a lore entry's first sentence included
    assert.ok(!str(prompts("lookup")[0]).includes("Index:"))
    assert.deepEqual(since(i), ["lookup", "direct", "narrate", "record", "record"])
    assert.deepEqual(t1.read, [{ id: "li", layer: 1 }])
    assert.equal(S.node(t1.id).delivered[0].text, full.lore.find((e) => e.id === "li")!.layers![0])
    assert.ok(
      str(lastNarr()).includes(full.lore.find((e) => e.id === "li")!.layers![0]) &&
        !str(lastNarr()).includes(full.lore.find((e) => e.id === "li")!.layers![1]),
    )
    // Readout: asked at record, answered by enum, no number anywhere the prose stages can see.
    assert.equal(t1.answers.warmth, "flat")
    const rec1 = str(prompts("record").at(-1)!)
    assert.ok(/Questions: warmth: 这一幕里裴青舟对待你的态度/.test(rec1) && !/bond|State:/.test(rec1))
    assert.ok(str(lastNarr()).includes(full.fiction[1].text!) && !/bond/.test(str(lastNarr())))
    assert.deepEqual(Object.values(S.context(t1.id).world.people as object), [{ name: "Li", note: "N#2" }]) // a recall row: readable by later lookups
    assert.equal(t1.products.notes, "NOTE#2") // one sentence a turn (#82)

    // Recall pins must be readable: neither a row still in the tail nor an invented index reaches the model.
    const beforePin = calls().length
    const failures = yield* Effect.forEach([`people@${t1.id}#0`, `people@${t1.id}#999`, "people@999#0"], (pin) =>
      Effect.exit(go(S.act(t1.id, { text: "invoke", invoke: [memoryResourceId(ProductId.make("people"), pin)] }))),
    )
    for (const failed of failures) {
      assert.equal(failed._tag, "Failure")
      if (failed._tag === "Failure") assert.match(Cause.pretty(failed.cause), /not invocable/)
    }
    assert.equal(calls().length, beforePin)

    // Turn 2 has no lookup delivery. Record settles the strike after the narrator receives the current scene.
    i = calls().length
    narrations.push("fire")
    warmths.push("warm")
    const t2 = yield* go(S.act(t1.id, { text: "strike B", note: "NOTE#2" }))
    assert.deepEqual([t2.answers.warmth, S.node(t2.id).state.bond], ["warm", 4])
    assert.deepEqual(since(i), ["lookup", "narrate", "record", "record"])
    assert.deepEqual(S.node(t2.id).playerCatalog, []) // the row's node is in the tail
    assert.deepEqual(t2.read, [])
    assert.ok(/^Current: scene=place: P#2; present: name=B, mood=calm$/m.test(str(lastNarr())))
    assert.ok(
      /^Current: scene=/m.test(str(prompts("record").at(-1)!)) && !/^Current/m.test(str(prompts("direct").at(-1)!)),
    )
    assert.equal(t2.direction, "Player note: NOTE#2")
    assert.ok(str(lastNarr()).includes(t2.direction))
    assert.ok(!str(lastNarr()).includes("<ledger>"))

    // Turn 3: history carries both lore layers; the previous note and tone are gone; head is byte-identical. The input
    // asks about Li, but t1's row is still in the tail: nothing to look up.
    i = calls().length
    warmths.push("warm")
    const t3 = yield* go(S.act(t2.id, { text: "speak about Li" }))
    const v3 = str(lastNarr())
    assert.deepEqual(t3.read, [{ id: "li", layer: 2 }])
    assert.ok(
      v3.includes(full.lore.find((e) => e.id === "li")!.layers![1]) &&
        v3.includes(full.lore.find((e) => e.id === "li")!.layers![0]) &&
        v3.includes(prose(t2)),
    )
    assert.ok(!v3.includes("Player note: NOTE#2"))
    assert.ok(v3.includes(full.fiction[1].text!)) // bond was 4 when this head was built; the answer lands after the prose
    assert.equal(S.node(t3.id).state.bond, 8)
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
    assert.deepEqual(since(i), ["lookup", "direct", "narrate", "record", "record"])
    // Cache breakpoints: the head's last message and the last history message (t2's reply, what next turn resends
    // verbatim) carry markers; this turn's input and tail do not.
    const marks = prompts("narrate")
      .at(-1)!
      .map((m) => (m.providerOptions?.anthropic as { cacheControl?: unknown } | undefined)?.cacheControl !== undefined)
    const at = (i: number) => msgText(prompts("narrate").at(-1)![i])
    assert.deepEqual(
      [
        marks.at(-1),
        marks.filter(Boolean).length,
        at(marks.indexOf(true)).startsWith("<fiction>"), // the head's last message
        at(marks.lastIndexOf(true)),
      ],
      [false, 2, true, prose(t2)],
    )

    // Truncation: one node, prose concatenated, two narrate calls, second prompt ends with the partial as assistant.
    i = calls().length
    narrations.push("cut")
    const t4 = yield* go(C.act(c0.id, { text: "more" }))
    assert.deepEqual(since(i), ["narrate", "narrate", "record", "record"])
    assert.ok(prose(t4).endsWith("partial …and the rest."))
    const resumed = prompts("narrate").at(-1)!.at(-1)!
    assert.equal(resumed.role, "assistant")
    assert.deepEqual([C.log.nodes.size, S.log.nodes.size], [2, 3])

    i = calls().length
    narrations.push("kill")
    warmths.push("close")
    const t5 = yield* go(S.act(t3.id, { text: "finish him" }))
    assert.equal(since(i).filter((s) => s === "narrate").length, 1)
    assert.match(prose(t5), /KILL/)
    // The band switched: bond reached 8 at t3's record, so t5's head reads the warm fragment and not the cool one.
    const v5 = str(lastNarr())
    assert.ok(v5.includes(full.fiction[2].text!) && !v5.includes(full.fiction[1].text!))
    // prefix intact: the frame message, and the fiction block's text up to the band
    assert.equal(msgText(prompts("narrate").at(-1)![0]), standing)
    assert.ok(msgText(prompts("narrate").at(-1)![1]).startsWith(`<fiction>\n${full.fiction[0].text!}\n\n`))
    // nothing to run from: an act of nothing, an edit of nothing
    for (const ex of [yield* Effect.exit(go(S.act(t3.id, { text: "" }))), yield* Effect.exit(go(S.edit(t3.id, {})))])
      assert.ok(ex._tag === "Failure" && /empty input|nothing to edit/.test(String(Cause.squash(ex.cause))))
    i = calls().length
    const t6 = yield* go(S.act(t5.id, { text: "rest" }))
    assert.ok(!str(lastNarr()).includes("<correction>"))
    // A readout option can emit an event. It shows in the ledger the structured stages read next turn, and it opens a
    // window on that next turn: t5's "close" is carried into t6's gate, li's third layer is offered, the new layer is delivered.
    // At four turns on the path the first block (t1, t2) folds, and t1's people row enters the lookup's Index.
    assert.ok(S.node(t5.id).events.includes("warmth:close"))
    assert.deepEqual(since(i), ["direct", "narrate", "record", "record"])
    assert.ok(!str(prompts("lookup").at(-1)!).includes("Index:"))
    assert.ok(t6.read.some((d) => d.id === "li" && d.layer === 3))
    assert.ok(str(lastNarr()).includes(full.lore.find((e) => e.id === "li")!.layers![2]))
    assert.equal(S.node(t6.id).state.bond, 16)

    // Compression in the loop: at 4 turns on the path, the first block (t1, t2) is folded.
    const v6 = str(lastNarr())
    assert.ok(
      v6.includes("Summary:") &&
        !v6.includes(prose(t1)) &&
        !v6.includes(prose(t2)) &&
        v6.includes(prose(t3)) &&
        v6.includes(prose(t5)),
    )
    assert.ok(
      v6.includes(full.lore.find((e) => e.id === "li")!.layers![1]) &&
        v6.includes(full.lore.find((e) => e.id === "li")!.layers![0]),
    ) // lore delivered inside the folded range survives in the fold
    const summary = (v: string) => v.match(/Summary:[^]*?(?=\n(?:user|assistant):|$)/)?.[0]
    // Boundary moves in blocks: one more turn keeps the same summary; lore dedupe still sees the folded deliveries (li is
    // fully delivered on the folded nodes), and the lookup reads t1's row, now folded.
    i = calls().length
    const t7 = yield* go(S.act(t6.id, { text: "speak about Li" }))
    assert.deepEqual(since(i), ["narrate", "record", "record"])
    assert.deepEqual(t7.read, [])
    assert.ok(!t7.deliveries.some((d) => d.source === "memory")) // t3 delivered this revision, still in the window
    assert.match(str(lastNarr()), /entityId=e_\w+, name=Li, note=N#2/)
    assert.ok(str(lastNarr()).includes("Summary:") && str(lastNarr()).includes(prose(t3)))
    yield* go(S.act(t7.id, { text: "wait more" }))
    const v8 = str(lastNarr())
    assert.ok(!v8.includes("name=Li, note=N#2")) // the snapshot on t3 has left the window
    assert.ok(!v8.includes(prose(t3)) && v8.includes(prose(t6)))
    // The view is a function of (path, policy), not of what other branches have cached: a sibling of t7 re-renders the
    // shorter path and still folds only the first block, even though a longer fold was just built for t8.
    const t7b = yield* go(S.swipe(t7.id))
    const v7b = str(lastNarr())
    assert.deepEqual([t7b.parent, t7b.input], [t6.id, t7.input])
    assert.ok(v7b.includes(prose(t3)) && v7b.includes(prose(t5)) && !v7b.includes(prose(t2)))
    assert.notEqual(summary(v7b), summary(v8))

    // Reword keeps the frozen direction and deliveries under the same parent.
    i = calls().length
    const w = yield* go(S.reword(t2.id))
    assert.deepEqual(since(i), ["narrate", "record", "record"])
    assert.deepEqual([w.parent, w.read, w.deliveries, w.direction], [t2.parent, t2.read, t2.deliveries, t2.direction])
    assert.deepEqual([t2.sibling, t7b.sibling, w.sibling], [undefined, "swipe", "reword"]) // which action made it, for a version list
    // a reword with a word to the narrator: it rides as this sibling's note, in the request and on the record
    const w2 = yield* go(S.reword(t2.id, "plainer"))
    assert.equal(w2.input.note, "NOTE#2\nplainer") // joined to the note the turn already had
    assert.ok(str(lastNarr()).includes("plainer"))

    // A greeting with an opening: its effects fold into the state before the first turn (the head reads the warm band,
    // not the initial cool one), and its events are carried into that turn's gate like a readout's: bond 8 floors li at
    // layer 2, so the window opens layer 3 on turn 1 of this branch over layers 1 and 2 nobody
    // read. An opened entry delivers every unread layer up to the opened one (issue #9): all three are frozen deliveries.
    const g = S.greet({ text: "G", do: [{ path: "bond", set: 8 }, { event: "warmth:close" }] }).node!
    assert.equal(g.state.bond, 8)
    i = calls().length
    const t9 = yield* go(S.act(g.turn.id, { text: "wait" }))
    assert.deepEqual(since(i), ["lookup", "direct", "narrate", "record", "record"])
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
    assert.deepEqual((yield* go(S.reword(t9.id))).read, t9.read)
    i = calls().length
    for (const t of S.log.nodes.values()) S.node(t.id) // replay: every projection from recorded outputs, no call
    assert.equal(calls().length, i)
    // An opening edited: the player's prose replaces the greeting's in a sibling root, the opening's effects kept, no
    // call made (there is no line or note for record to read the prose against).
    const ge = yield* go(S.edit(g.turn.id, { text: "G2" }))
    assert.deepEqual([since(i), ge.parent, prose(ge), ge.opening, ge.sibling], [[], null, "G2", g.turn.opening, "edit"])
    assert.equal(S.node(ge.id).state.bond, 8)

    const size = S.log.nodes.size
    const d = yield* go(
      S.runStage({ kind: "runStage", node: t3.id, stage: "theater", product: ProductId.make("inner") }),
    )
    assert.deepEqual(since(i), ["record"])
    const demanded = str(made().at(-1)!.msgs)
    assert.ok(demanded.includes(prose(t3)))
    assert.match(demanded, /inner: What the character thought/)
    assert.ok(/^INNER#\d+$/.test(d.products.inner as string) && d.products.notes !== undefined)
    // a record product demanded is still one record call
    i = calls().length
    yield* go(S.runStage({ kind: "runStage", node: t3.id, stage: "theater", product: ProductId.make("options") }))
    assert.deepEqual(since(i), ["record"])
    assert.equal(S.log.nodes.size, size)
    assert.equal(S.node(t5.id).turn.products.inner, undefined)
    assert.equal(S.node(t3.id).turn.products.inner, d.products.inner) // the amended node is what the path sees

    // ───────── Player actions on a node ─────────
    // Edit settles the player's prose on a sibling of t2, using its frozen pre-turn context.
    i = calls().length
    const e = yield* go(S.edit(t2.id, { text: "EDITED: the sleeve tears, a crane tattoo" }))
    assert.deepEqual(since(i), ["record", "record"])
    assert.deepEqual(
      [e.parent, e.read, e.direction, prose(e)],
      [t2.parent, t2.read, t2.direction, "EDITED: the sleeve tears, a crane tattoo"],
    )
    assert.equal(e.sibling, "edit")
    assert.ok(str(prompts("record").at(-1)!).includes("EDITED"))
    // edit with the line revised and the prose kept: the same sibling shape, the record redone over the new words
    i = calls().length
    const r = yield* go(S.edit(t2.id, { input: { text: "REVISED line" } }))
    assert.deepEqual(since(i), ["record", "record"])
    assert.deepEqual(
      [r.parent, r.input.text, prose(r), r.direction, r.sibling],
      [t2.parent, "REVISED line", prose(t2), t2.direction, "edit"],
    )
    assert.ok(str(prompts("record").at(-1)!).includes("REVISED line"))
    // edit whose prose breaks a rule: the player's words stand when record runs
    i = calls().length
    const v = yield* go(S.edit(t2.id, { text: "EDITED: KILL" }))
    assert.deepEqual([since(i), prose(v)], [["record", "record"], "EDITED: KILL"])

    // setField: an effect kept on t3 and folded last; every descendant's state moves with it (t6 was 16: t5's +8 on 20), no call made.
    // A value outside the field is refused and the node is untouched.
    i = calls().length
    assert.throws(() => S.setField(t3.id, [{ path: "bond", set: 999 }]), /bond/)
    assert.equal(S.node(t3.id).turn.adjust, undefined)
    assert.equal(S.setField(t3.id, [{ path: "bond", set: 20 }]).node!.state.bond, 20)
    assert.deepEqual([S.node(t3.id).state.bond, S.node(t6.id).state.bond, calls().length], [20, 28, i])

    // Card lore is model-only by default; it never leaks into the player's menu.
    const p0 = S.greet({ text: "G", do: [{ path: "bond", set: 8 }] }).node!
    assert.deepEqual(S.node(p0.id).playerCatalog, [])
    const t10 = yield* go(S.act(p0.id, { text: "wait" }))
    // stop: the player halts the prose while it streams (the signal completes on the first delta). The text so far is the
    // reply, nothing after narrate runs, the node says `stopped`; "go on" is an note child that reads the partial back.
    i = calls().length
    narrations.push("long")
    const halt = makeSignal()
    const t12 = yield* go(
      S.act(t10.id, { text: "wait" }, halt.signal).pipe(
        Stream.tap((e) => Effect.sync(() => e.kind === "delta" && halt.send({ kind: "stop" }))),
      ),
    )
    assert.deepEqual(since(i), ["lookup", "narrate"])
    assert.equal(t12.end, "stopped")
    assert.ok(prose(t12).startsWith("PROSE#") && prose(t12).length < 100, prose(t12))
    assert.equal(made().findLast((e) => e.phase === "narrate")!.out, prose(t12)) // the narrate call reports what was kept
    const t13 = yield* go(S.act(t12.id, { text: "", note: "继续。" }))
    assert.ok(str(lastNarr()).includes(prose(t12)) && t13.end === "end")

    // an option is sent as any typed input is (the client fills the box): a child of c0 with that text as its line; on
    // a note card the same send is a direction, never a line in the story
    const t11 = yield* go(C.act(c0.id, { text: "O2" }))
    assert.deepEqual([t11.parent, t11.input], [c0.id, { text: "O2" }])
    const n0 = yield* go(N.act(null, { text: "", note: "开场" }))
    const n1 = yield* go(N.act(n0.id, { text: "", note: "O2" }))
    assert.deepEqual(n1.input, { text: "", note: "O2" })
    i = calls().length
    const q0 = yield* go(Q.act(null, { text: "hello" }))
    assert.deepEqual([since(i), q0.products], [["narrate"], {}])

    // ───────── Derived lore counters in the window (§8 item 4), and a card's patch on the player's notes ─────────
    // The counters themselves are test/derived.test.ts; here the gated delivery reaches the narrator. The same card
    // rewords the default pack's notes by id; the rest keep the pack's wording.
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
        products: [
          ...(full.products ?? []),
          { ...player.pack!.products!.find((p) => p.id === "notes")!, text: "ASK#notes" },
        ],
      },
      rows: () => player,
      model,
    })
    narrations.push("fire")
    const a = yield* go(E.act(null, { text: "wait" }))
    assert.ok(a.read.some((d) => d.id === "echo" && d.layer === 2))
    assert.ok(/^notes: ASK#notes$/m.test(str(prompts("record").at(-1)!)))
    assert.ok(/One or two plain sentences/.test(str(prompts("record").at(-2)!)))

    // ───────── Stages bound to connections: a named stage gets its model, the rest the default ─────────
    let light = 0
    const lookup = fake((o) => (light++, script(o)))
    const B = makeSession({ card: full, rows: () => player, model: (p) => (p === "lookup" ? lookup : scripted) })
    const before = made().length
    yield* go(B.act(null, { text: "about li" }))
    const phases = made()
      .slice(before)
      .map((e) => e.phase)
    assert.deepEqual([light, phases.filter((p) => p === "lookup").length], [3, 1])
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
    yield* go(H.act(null, { text: "about li" }))
    assert.deepEqual(lastNarr().slice(-2).map(msgText), [
      `<writing_tail>\n<item>\nTASTE-TAIL\n</item>\n</writing_tail>`,
      "HAT-TAIL",
    ])
    assert.ok(!str(prompts("record").at(-1)!).includes("TAIL"))

    // ───────── Polish: code finds lexicon hits in the final prose, one call rewrites those sentences only ─────────
    // The chat card has no guard and nothing open, so the turn goes narrate → polish → record. The script rewrites the
    // sentence that "went" white and echoes the other: the first is spliced in, the echo stands, record reads the result.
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
    const p1 = yield* go(P.act(null, { text: "hello" }))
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
    const p2 = yield* go(P.act(p1.id, { text: "hello" }))
    assert.deepEqual([since(i), /went white/.test(prose(p2))], [["narrate", "record", "record"], true])
    polishing = { pack: { ...polishing.pack, lexicon: polishing.pack.lexicon.map((e) => ({ ...e, enabled: true })) } }
    // The player's own prose (an edit) is never rewritten, hits or not.
    i = calls().length
    const p3 = yield* go(P.edit(p1.id, { text: prose(p2) }))
    assert.deepEqual([since(i), prose(p3)], [["record", "record"], prose(p2)])
    // A stopped stream is not polished: halted past the floor, the hits in the kept prose stand.
    i = calls().length
    narrations.push("slop")
    const enough = makeSignal()
    let streamed = ""
    const p4 = yield* go(
      P.act(p1.id, { text: "hello" }, enough.signal).pipe(
        Stream.tap((e) =>
          Effect.sync(() => {
            if (e.kind === "delta" && e.part.type === "text-delta") streamed += e.part.text
            if (/went white/.test(streamed)) enough.send({ kind: "stop" })
          }),
        ),
      ),
    )
    assert.deepEqual([since(i), p4.end, /went white/.test(prose(p4))], [["narrate"], "stopped", true])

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
        rules: {
          fields: [{ path: "hp", type: "int" as const, initial: 10, min: 0, max: 10 }],
        },
      },
      rows: () => player,
      model,
      store,
    }
    const tree = makeSession(opts)
    const root = tree.greet({ text: "opening" }).node!.id
    const branch = yield* go(tree.act(root, { text: "strike" }))
    yield* go(tree.act(root, { text: "rest" })) // head is on the other branch
    const correction = tree.setField(root, [{ path: "hp", set: 0 }])
    assert.ok(correction.invalidated?.includes(branch.id))
    assert.equal(tree.node(branch.id).state.hp, 0)
    assert.equal(tree.snapshot().nodes.length, 3)
    tree.setField(root, [{ path: "hp", set: 5 }])
    assert.equal(tree.node(branch.id).state.hp, 5)
    const reopened = makeSession(opts)
    assert.deepEqual(reopened.snapshot(), tree.snapshot())
    assert.equal((yield* go(reopened.act(branch.id, { text: "strike" }))).parent, branch.id)

    // A dynamic opening (#148): a greeting with a note, the player's opening on a `start` field after the greeting's `do`
    // and the player's note after the card's. Node 0 is a narrated turn on the opened state: the warm band is in the
    // narrator's head, the opening's events open li's window on this very turn, and the node stores the opening.
    const dyn = makeSession({
      card: {
        ...full,
        rules: { ...full.rules, fields: full.rules.fields.map((f) => (f.path === "bond" ? { ...f, start: true } : f)) },
        greetings: [
          { text: "SHOWN", note: "OPEN the scene", do: [{ event: "warmth:close" }] },
          { text: "STATIC", do: [{ event: "warmth:close" }] },
        ],
      },
      rows: () => player,
      model,
    })
    i = calls().length
    const d0 = yield* go(perform(dyn, { kind: "greet", opening: [{ path: "bond", set: 8 }], note: "a wish" }))
    assert.deepEqual(since(i), ["lookup", "direct", "narrate", "record", "record"])
    assert.deepEqual(
      [d0.parent, d0.input, d0.opening],
      [null, { text: "", note: "OPEN the scene\n\na wish" }, [{ event: "warmth:close" }, { path: "bond", set: 8 }]],
    )
    assert.equal(dyn.node(d0.id).state.bond, 8)
    assert.ok(str(lastNarr()).includes(full.fiction[2].text!) && !str(lastNarr()).includes("SHOWN")) // text not prepended
    assert.ok(d0.read.some((d) => d.id === "li" && d.layer === 3))
    // Record receives the same frozen direction as narration; its scene still consists of the published prose.
    assert.ok(str(prompts("record").at(-1)!).includes(d0.direction!))
    // a swipe and a reword of the dynamic root keep its opening, and their state is the opened one
    const ds = yield* go(perform(dyn, { kind: "swipe", node: d0.id }))
    const dr = yield* go(perform(dyn, { kind: "reword", node: d0.id }))
    assert.deepEqual([ds.opening, dr.opening, ds.sibling, dr.sibling], [d0.opening, d0.opening, "swipe", "reword"])
    assert.deepEqual([dyn.node(ds.id).state.bond, dyn.node(dr.id).state.bond], [8, 8])
    // a text greeting without a note stays static (no call), the player's opening appended to its `do`
    i = calls().length
    const st = yield* go(perform(dyn, { kind: "greet", greeting: 1, opening: [{ path: "bond", set: 8 }] }))
    assert.deepEqual(
      [since(i), prose(st), st.opening],
      [[], "STATIC", [{ event: "warmth:close" }, { path: "bond", set: 8 }]],
    )
    // the opening's events reach one gate: the narrated root's own, never again on its turn 1; a static root has no gate,
    // so its turn 1 reads them (li offered there, not under the dynamic root)
    const d1 = yield* go(dyn.act(d0.id, { text: "wait" }))
    const s1 = yield* go(dyn.act(st.id, { text: "wait" }))
    assert.deepEqual(d1.read, [])
    assert.ok(s1.read.some((d) => d.id === "li" && d.layer === 3))
    // only `start` fields: hp is not one, and an event is no field at all
    assert.match(
      (yield* Effect.flip(Stream.runDrain(dyn.begin({ opening: [{ path: "hp", set: 5 }] })))).message,
      /hp: not a field the player sets/,
    )
    assert.match(
      (yield* Effect.flip(Stream.runDrain(dyn.begin({ opening: [{ event: "x" }] })))).message,
      /not a field the player sets/,
    )
    // a card with no greetings opens from the player's note alone; with neither, there is nothing to open
    const bare = makeSession({ card: { ...full, greetings: [] }, rows: () => player, model })
    assert.equal((yield* go(bare.begin({ note: "start here" }))).input.note, "start here")
    assert.match((yield* Effect.flip(Stream.runDrain(bare.begin({})))).message, /no greeting 0/)
    // the client sees the note's first line where a greeting has no text, never the note itself
    assert.deepEqual(cardView({ ...full, greetings: [{ note: "line one\nline two" }] }).greetings, [
      { text: "line one" },
    ])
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
    const failure = await Effect.runPromise(Effect.flip(Stream.runDrain(session.act(null, { text: "hello" }))))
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
