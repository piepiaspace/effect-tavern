import { test } from "vite-plus/test"
import { PackId, ProductId } from "../src/ids.ts"
import { fake, type Message } from "@effect-tavern/provider"
import { Effect, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import {
  Hat,
  hatEntryActive,
  hatHasToolHandshake,
  hatToolName,
  hatToolProblem,
  hatWraps,
  normalizeHatDelivery,
  staged,
  standingAt,
} from "../src/fragment.ts"

import {
  decodeLayer,
  PackPaletteError,
  PALETTE_LIMIT,
  PALETTE_TAGS,
  resolve,
  resolveWithTrace,
  type Layer,
  type Rows,
} from "../src/layer.ts"

import { makeSession, type Event } from "../src/session.ts"
import { createStarterPack } from "../src/starter-pack.ts"
import { chat, loadCard } from "./cards/index.ts"
import { defaultAnswer, readStage, submit } from "../support/script.ts"

const collect = (s: Stream.Stream<Event, unknown>) =>
  Effect.runPromise(Stream.runCollect(s)).then((c) => [...c] as Event[])
const nodeOf = (es: readonly Event[]) => es.flatMap((e) => (e.kind === "change" && e.node ? [e.node] : [])).at(-1)!
const row = (id: string, r: Partial<Layer> = {}): Layer => ({ id: PackId.make(id), name: id, ...r })

test("an empty layer adds nothing", () => {
  // nothing to draw on an empty layer: no product, no quick input, no fragment of the harness's own
  const R = resolve(chat, {})
  assert.deepEqual([R.dropped, R.holes, R.names], [[], [], {}])
  assert.deepEqual([R.theaters.filter((p) => p.from !== "card"), R.snippets, R.format, R.tail], [[], [], [], []])
})

test("PackEntry front matter, sections validation, and hole expansion (#245)", async () => {
  const card: Card = {
    ...chat,
    lore: [{ activation: "always" as const, id: "style", text: "CARD" }],
    fiction: [],
    names: { user: "C", a: "C", b: "C", c: "C", d: "C" },
    lexicon: [{ id: "lex", pattern: "p", tag: "cliche" }],
  }
  const packA = row("A", {
    entries: [
      { activation: "always" as const, id: "style", text: "A" },
      { activation: "always" as const, id: "voice", text: "VOICE-A" },
    ],
    names: { b: "A", c: "A", d: "A" },
    snippets: [{ id: "quick", name: "q", text: "A" }],
    format: [{ id: "format", label: "k", text: "A" }],
    lexicon: [{ id: "lex", pattern: "p", tag: "filler" }],
  })
  {
    const starter = createStarterPack()
    const bare = resolve(card, {})
    const selected = resolve(card, { pack: packA, names: { d: "story" } })
    assert.deepEqual(
      bare.standing.map((m) => m.text),
      ["CARD"],
    )
    assert.deepEqual(
      selected.standing.map((m) => m.text),
      ["CARD", "A", "VOICE-A"],
    )
    assert.deepEqual(selected.names, { a: "C", b: "A", c: "A", d: "story" })
    // pack overrides card on matching pattern `p`; distinct patterns from both layers are preserved
    assert.deepEqual(
      selected.lexicon.map((e) => [e.pattern, e.from, e.tag]),
      [["p", "A", "filler"]],
    )
    const distinct = resolve(card, {
      pack: { ...packA, lexicon: [{ id: "lex2", pattern: "q", tag: "tone" }] },
    })
    assert.deepEqual(
      distinct.lexicon.map((e) => [e.pattern, e.from]),
      [
        ["p", "card"],
        ["q", "A"],
      ],
    )
    const disabled = resolve(card, {
      pack: { ...packA, lexicon: [{ id: "lex-off", pattern: "p", enabled: false }] },
    })
    assert.deepEqual(
      disabled.lexicon.map((e) => [e.pattern, e.from, e.enabled]),
      [["p", "A", false]],
    )
    // Duplicate patterns in card are all overridden by pack, and polish.judges expands names & records holes
    const dupCard = {
      ...card,
      lexicon: [
        { id: "c1", pattern: "p", tag: "cliche" as const },
        { id: "c2", pattern: "p", tag: "filler" as const },
      ],
    }
    const overridden = resolve(dupCard, {
      pack: {
        ...packA,
        lexicon: [{ id: "lex-off", pattern: "p", enabled: false }],
        polish: {
          judges: [{ id: "j1", label: "{{b}}检查", judge: "是否误称{{b}}与{{missing}}？", scope: "tail" }],
        },
      },
    })
    assert.deepEqual(
      overridden.lexicon.map((e) => [e.id, e.from, e.enabled]),
      [["lex-off", "A", false]],
    )
    assert.equal(overridden.polish?.judges?.[0].label, "A检查")
    assert.equal(overridden.polish?.judges?.[0].judge, "是否误称A与{{missing}}？")
    assert.ok(overridden.holes.includes("missing"))
    for (const id of ["card", "local", "harness"]) {
      const layer = resolve(card, { pack: { ...packA, id: PackId.make(id) } })
      assert.deepEqual(
        layer.standing.map((m) => [m.text, m.source?.kind]),
        [
          ["CARD", "card"],
          ["A", "pack"],
          ["VOICE-A", "pack"],
        ],
      )
    }
    assert.deepEqual(
      resolve(chat, {
        pack: row("p", {
          entries: [
            { id: "on", text: "ON", activation: "always" },
            { id: "off", text: "OFF", activation: "always", enabled: false },
          ],
        }),
      }).standing.map((m) => m.text),
      ["ON"],
    )
    assert.deepEqual(decodeLayer(starter), starter)
    for (const tag of PALETTE_TAGS) {
      const limit = PALETTE_LIMIT[tag]
      const entries = Array.from({ length: limit + 1 }, (_, i) => ({
        id: `e${i}`,
        text: `E${i}`,
        tag,
        enabled: false,
      }))
      assert.throws(
        () => decodeLayer({ id: "p", name: "P", entries }),
        (error) =>
          error instanceof PackPaletteError &&
          error.code === "pack-palette-full" &&
          error.index === limit &&
          error.tag === tag,
      )
    }
    assert.throws(
      () => decodeLayer({ ...starter, entries: [{ id: "x", text: "X", tag: "custom" }] }),
      (error) => error instanceof PackPaletteError && error.code === "pack-palette-tag" && error.index === 0,
    )
    assert.throws(
      () =>
        decodeLayer({
          ...starter,
          entries: [
            { id: "a", text: "A", tag: "perspective" },
            { id: "b", text: "B", tag: "perspective" },
          ],
        }),
      (error) =>
        error instanceof PackPaletteError &&
        error.code === "pack-palette-active" &&
        error.index === 1 &&
        error.tag === "perspective",
    )
    const yandao = await loadCard("yandao")
    assert.deepEqual(resolve(yandao, {}).theaters, resolve(yandao, { pack: row("empty") }).theaters)
    assert.throws(() => decodeLayer(row("p", { snippets: [...packA.snippets!, ...packA.snippets!] })), /duplicate id/)
    assert.throws(() => decodeLayer({ id: "p", name: "P", theaters: [{ id: "notes" }] }))
  }
  // ───────── PackEntry front matter, sections validation, and hole expansion (#245) ─────────
  {
    // Invalid entry ids and invalid sections never throw: they land in dropped + omitted, while valid siblings stand.
    const eight = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, text: `S${i}` }))
    const nine = Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, text: `S${i}` }))
    const T = resolveWithTrace(chat, {
      pack: row("p", {
        entries: [
          { id: "", text: "Empty id" },
          { id: "has#hash", text: "Hash in entry id" },
          { id: "too-many", text: "Nine sections", sections: nine },
          { id: "empty-sec-id", text: "Body", sections: [{ id: "  ", text: "Sec" }] },
          { id: "hash-sec-id", text: "Body", sections: [{ id: "a#b", text: "Sec" }] },
          {
            id: "dup-sec-id",
            text: "Body",
            sections: [
              { id: "dup", text: "One" },
              { id: "dup", text: "Two" },
            ],
          },
          { id: "empty-sec-text", text: "Body", sections: [{ id: "s1", text: "   " }] },
          {
            id: "private-tail",
            text: "Private",
            at: "tail",
            activation: "always",
            access: { model: false, player: true },
          },
          { id: "ok-eight", title: "Eight Sections", text: "Body", sections: eight },
        ],
      }),
    })
    assert.deepEqual(
      T.resolved.entries.map((e) => e.id),
      ["p/ok-eight"],
    )
    assert.deepEqual(
      T.resolved.dropped.map((d) => [d.kind, d.id, d.why]),
      [
        ["entry", "", "an entry id is empty"],
        ["entry", "has#hash", "an entry id has no #"],
        ["entry", "too-many", "9 sections (ceiling 8)"],
        ["entry", "empty-sec-id", "a section id is empty"],
        ["entry", "hash-sec-id", "a section id has no #"],
        ["entry", "dup-sec-id", "dup is declared twice"],
        ["entry", "empty-sec-text", "section s1 text is empty"],
        ["entry", "private-tail", "tail requires an unsectioned, model-readable always entry"],
      ],
    )
    assert.equal(T.omitted.filter((o) => o.category === "entry" && o.reason === "invalid").length, 8)

    // Hole expansion across title, summary, text, section.title, section.text:
    // Missing keys in any field remain visible and are indexed in Resolved.holes.
    const unfilledTrace = resolveWithTrace(
      { ...chat, lore: [] },
      {
        pack: row("p", {
          names: { char: "林默" },
          entries: [
            {
              id: "filled",
              title: "{{char}} 的镜头",
              summary: "围绕 {{char}} 展开",
              text: "总纲：{{char}}。",
              sections: [{ id: "s1", title: "{{char}} 特写", text: "细节：{{char}}。" }],
            },
            {
              id: "partial",
              title: "{{h_title}} 标题",
              summary: "{{char}} 与 {{h_sum}}",
              text: "正文 {{h_body}}",
              sections: [{ id: "s1", title: "{{h_stitle}}", text: "{{h_stext}}" }],
            },
          ],
        }),
      },
    )
    assert.deepEqual(unfilledTrace.resolved.entries, [
      {
        id: "p/filled",
        from: "p",
        title: "林默 的镜头",
        summary: "围绕 林默 展开",
        text: "总纲：林默。",
        sections: [{ id: "s1", title: "林默 特写", text: "细节：林默。" }],
      },
      {
        id: "p/partial",
        from: "p",
        title: "{{h_title}} 标题",
        summary: "林默 与 {{h_sum}}",
        text: "正文 {{h_body}}",
        sections: [{ id: "s1", title: "{{h_stitle}}", text: "{{h_stext}}" }],
      },
    ])
    assert.deepEqual(unfilledTrace.omitted, [])
    assert.deepEqual(unfilledTrace.resolved.holes, ["h_title", "h_sum", "h_body", "h_stitle", "h_stext"])
  }
  // A card identity and a library identity never supply each other's missing field.
  {
    const ri = await loadCard("ri")
    for (const [card, rows, name, profile] of [
      [ri, { personaChoice: { kind: "card" as const } }, undefined, ri.persona!.text],
      [ri, { persona: { name: "张三", text: "" } }, "张三", undefined],
      [{ ...ri, persona: { name: "罗伊" } }, { persona: { name: "", text: "剑客" } }, undefined, "剑客"],
      [ri, { persona: { name: "", text: "" } }, undefined, undefined],
      [ri, { personaChoice: { kind: "none" as const } }, undefined, undefined],
      [ri, { persona: null }, undefined, undefined],
      [ri, { persona: { name: "", text: "{{state.missing}}" } }, undefined, undefined],
      [ri, { persona: { name: "张三", text: " {{state.missing}} " } }, "张三", undefined],
    ] as const) {
      const r = resolve(card, rows)
      const persona = staged(r, {}).frame.find((fragment) => fragment.persona)?.persona
      assert.equal(r.names.user, name)
      assert.equal(persona?.name || undefined, name)
      assert.equal(persona?.text || undefined, profile)
      assert.equal(Boolean(persona), Boolean(name || profile))
    }
  }
  // ───────── The holes, four ways ─────────
  {
    const rows: Rows = {
      pack: row("base", {
        names: { place: "贝克兰德" },

        entries: [
          { id: "good", text: "E {{place}}." },
          { id: "bad", text: "E-NO {{missing}}." },
          { activation: "always" as const, id: "head-good", text: "F {{place}}" },
          { activation: "always" as const, id: "head-bad", text: "F-NO {{missing}}" },
          { activation: "always" as const, id: "tg", text: "T {{place}}", at: "tail" },
          { activation: "always" as const, id: "tb", text: "T-NO {{missing}}", at: "tail" },
        ],
        snippets: [
          { id: "good", name: "good", text: "S {{place}}", after: "{{place}}" },
          { id: "bad", name: "bad", text: "S-NO {{missing}}" },
          { id: "badafter", name: "badafter", text: "S", after: "{{after}}" },
        ],
        theaters: [
          { id: ProductId.make("good"), text: "Q {{place}}" },
          { id: ProductId.make("bad"), text: "Q-NO {{missing}}" },
        ],
      }),
    }
    const R = resolve({ ...chat, lore: [] }, rows)
    assert.deepEqual(
      R.standing.map((f) => f.text),
      ["F 贝克兰德", "F-NO {{missing}}"],
    )
    assert.deepEqual(
      R.tail.map((f) => f.text),
      ["T 贝克兰德", "T-NO {{missing}}"],
    )
    assert.deepEqual(
      R.entries.filter((e) => !e.activation).map((e) => e.text),
      ["E 贝克兰德.", "E-NO {{missing}}."],
    )
    assert.deepEqual(
      R.snippets.filter((s) => /good|bad/.test(s.name)).map((s) => [s.name, s.text, s.after]),
      [
        ["good", "S 贝克兰德", "贝克兰德"],
        ["bad", "S-NO {{missing}}", undefined],
        ["badafter", "S", "{{after}}"],
      ],
    )
    const by = (id: string) => R.theaters.find((p) => p.id === id)!
    assert.deepEqual(by("good").text, "Q 贝克兰德")
    assert.deepEqual(by("bad").text, "Q-NO {{missing}}")
    // Unbound names are listed once in order of appearance.
    assert.deepEqual(R.holes, ["missing", "after"])
  }
  // ───────── The card's own holes (#170): they stay in its text as written; written over, they do not count ─────────
  {
    const card: Card = {
      ...chat,

      greetings: [{ text: "早安，{{user}}" }],
      lore: [
        {
          id: "l",
          layers: ["L."],
          sections: [{ id: "s", text: "SEC {{sec}}" }],
          unlock: { all: [] },
          offer: { any: [] },
        },
        { activation: "always" as const, id: "setting", text: "S {{place}}" },
        { activation: "always" as const, id: "off", text: "OFF {{offhole}}", enabled: false },
      ],
    }
    const R = resolve(card, {})
    // no fallback name: `user` is a hole like any other; a disabled fragment is not in force; a section is scanned
    assert.deepEqual(R.holes, ["user", "sec", "place"])
    assert.equal(R.standing.find((f) => f.source?.entryId === "setting")!.text, "S {{place}}")
    // a persona and story name bindings close their holes
    const named = resolve(card, {
      names: { sec: "节", place: "山" },
      persona: { name: "阿青", text: "P" },
    })
    assert.deepEqual(named.holes, [])
    // A card theater keeps its wording and its hole even under a mounted pack.
    const asked: Card = {
      ...chat,
      theaters: [{ id: ProductId.make("q"), text: "Q {{x}}" }],
    }
    const q = resolve(asked, {}).theaters.find((p) => p.id === "q")!
    assert.deepEqual(q.text, "Q {{x}}")
    const reworded = resolve(asked, {
      pack: row("p", {
        theaters: [{ id: ProductId.make("q"), text: "Q {{z}}" }],
      }),
    })
    assert.deepEqual(reworded.theaters.find((p) => p.id === "q")!.text, "Q {{x}}")
    // A card with no active persona leaves the user hole brought in by a pack unbound.
    const ensemble = resolve(
      { ...chat, greetings: [], lore: [] },
      {
        persona: null,
        names: { user: "story" },
        pack: row("base", {
          names: { user: "pack" },
          theaters: [{ id: ProductId.make("aside"), text: "{{char}} 对 {{user}} 的旁白" }],
        }),
      },
    )
    assert.deepEqual(ensemble.holes, ["char", "user"])
    assert.equal(ensemble.theaters.find((p) => p.id === "aside")!.text, "{{char}} 对 {{user}} 的旁白")
  }
  // The shared frame sees the resolved identity and card-owned standing text.
  {
    const rows = resolve(
      {
        ...card,
        persona: { text: "Identity {{state.rank}}" },
        lore: [
          ...card.lore,
          { id: "off", text: "disabled", enabled: false, activation: "always" },
          { id: "manual", text: "manual", access: { model: false, player: true } },
          { id: "tail", text: "writing tail", activation: "always", at: "tail" },
          { id: "locked", text: "dynamic", activation: "always", unlock: { path: "/rank", is: 3 } },
          {
            id: "sectioned",
            text: "Town",
            activation: "always",
            sections: [{ id: "spoiler", text: "hidden section" }],
          },
        ],
      },
      { pack: packA },
    )
    assert.deepEqual(
      staged(rows, { state: { rank: 3 } })
        .frame.filter((m) => m.persona || m.source?.kind === "card")
        .map((m) => m.text),
      ["Identity 3", "CARD", "Town"],
    )
  }
  // A state hole is filled wherever its entry sits: the head as the tail, the card's as the pack's, in the one recipe
  // the session, the preview and `card view` share. The wording as written stays on the source.
  {
    const trace = resolveWithTrace(
      {
        ...card,
        lore: [
          { id: "h", text: "card head {{state.rank}}", activation: "always" },
          { id: "t", text: "card tail {{state.rank}}", activation: "always", at: "tail" },
        ],
      },
      {
        pack: row("p", {
          entries: [
            { id: "ph", text: "pack head {{state.rank}}", activation: "always" },
            { id: "pt", text: "pack tail {{state.rank}}", activation: "always", at: "tail" },
          ],
        }),
      },
    )
    const at = staged(trace.resolved, { state: { rank: 3 } })
    assert.ok(at.frame[0].persona) // the persona first, then the standing entries
    assert.deepEqual(
      at.frame.slice(1).map((m) => m.text),
      ["card head 3", "pack head 3"],
    )
    assert.deepEqual(
      at.tail.map((m) => m.text),
      ["card tail 3", "pack tail 3"],
    )
    assert.deepEqual(
      at.frame.slice(1).map((m) => m.source?.rawText),
      ["card head {{state.rank}}", "pack head {{state.rank}}"],
    )
    assert.equal(standingAt(trace.resolved.standing, { state: { rank: 3 } })[0].text, "card head 3")
  }
  // A disabled entry and all its sections leave the layer before name resolution.
  {
    const trace = resolveWithTrace(chat, {
      pack: row("p", {
        entries: [
          {
            id: "unused",
            title: "  Unused  ",
            text: "{{missing_name}}",
            enabled: false,
            sections: [{ id: "child", text: "{{missing_child}}" }],
          },
        ],
      }),
    })
    assert.deepEqual(trace.resolved.entries, [])
    assert.deepEqual(trace.resolved.holes, [])
    assert.deepEqual(
      trace.omitted
        .filter((x) => x.category === "entry")
        .map((x) => [x.reason, x.label, x.source.entryId, x.source.resourceId, x.source.path]),
      [["disabled", "Unused", "p/unused", "pack:p/unused", "entries.unused"]],
    )
  }
  // The lookup index, and replay once the pack is gone.
  {
    const packA = row("packA", {
      entries: [
        { id: "x", text: "The first sentence. The rest of it." },
        { activation: "always" as const, id: "style", text: "PACK-STYLE" },
        { activation: "always" as const, id: "taste", text: "PACK-TAIL", at: "tail" },
      ],
    })
    const c = { ...chat, lore: [{ id: "own", layers: ["The card's own."], unlock: { all: [] }, offer: { any: [] } }] }
    const rows: Rows = { pack: packA }
    const S = makeSession({
      card: c,
      rows: () => rows,
      model,
    })
    picks.push(["packA/x"])
    const first = await collect(S.perform({ kind: "advance", parent: null, input: { text: "one" } }))
    const n1 = nodeOf(first)
    const lookup = texts(asked(first, "lookup")).join("\n")
    assert.ok(!lookup.includes("packA/x="), lookup)
    assert.ok(!lookup.includes("own="), lookup)
    assert.ok(!lookup.includes("packB"), lookup) // not mounted, not readable
    assert.ok(!lookup.includes("The rest of it"), lookup)
    assert.equal(n1.delivered[0].text, "The first sentence. The rest of it.")
    assert.deepEqual(
      n1.playerCatalog.map((e) => e.resourceId),
      ["pack:packA/x"], // player catalog is independent of model residency
    )
    // the frame: the row's slot in the head, its tail fragment last in narrate alone
    const narrate = texts(asked(first, "narrate"))
    assert.ok(narrate.some((t) => t.includes("PACK-STYLE")))
    assert.match(narrate.at(-1)!, /^<writing_tail>\n<item>\nPACK-TAIL\n<\/item>\n<\/writing_tail>$/)
    assert.ok(!texts(asked(first, "record")).some((t) => t.includes("PACK-TAIL")))
    const second = await collect(S.perform({ kind: "advance", parent: n1.id, input: { text: "two" } }))
    const n2 = nodeOf(second)
    assert.ok(texts(asked(second, "narrate")).some((t) => t.includes("The first sentence. The rest of it.")))

    // Unmounted, read on the next request: nothing throws, the old node's delivery reads "", the frame and the index drop
    // it, and no empty message reaches the provider, from the transcript or from a reword reusing the read.
    rows.pack = undefined
    assert.deepEqual(S.node(n1.id).delivered, n1.delivered)
    assert.deepEqual(
      S.snapshot().nodes.map((n) => n.id),
      [n1.id, n2.id],
    )
    const third = await collect(S.perform({ kind: "advance", parent: n2.id, input: { text: "three" } }))
    const narrated = texts(asked(third, "narrate"))
    assert.ok(!narrated.some((t) => t === ""))
    assert.ok(!narrated.some((t) => t.includes("PACK-STYLE")))
    const sib = await collect(S.perform({ kind: "reword", node: n1.id }))
    assert.ok(!texts(asked(sib, "narrate")).some((t) => t === ""))
    assert.ok(texts(asked(sib, "narrate")).some((t) => t.includes("The rest of it.")))

    // Deleted from the library while still mounted: the id is skipped, the same.
    assert.deepEqual(S.node(n1.id).delivered, n1.delivered)
    assert.equal(S.snapshot().head, nodeOf(sib).id)
  }
})

// ───────── A session: rows read per request ─────────
const canned = {
  inner: "I",
  town: "GOSSIP",
  notes: "N1",
  options: ["A", "B", "C", "D"],
  people: [],
  scene: { place: "P", present: [] },
}

const picks: string[][] = [] // the lookup's next answers

const prose = { text: "hello world" }

const model = () =>
  fake((o) => {
    const doc = readStage(o)
    if (doc.phase === "lookup") {
      const refs = o.prompt.some((m) => m.role === "tool") ? [] : (picks.shift() ?? [])
      const ids = refs.map((r) => `pack:${r}`)
      return doc.tools.includes("code_run")
        ? {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: { code: `return { kind: "commit", value: { deliver: ${JSON.stringify(ids)} } }` },
              },
            ],
          }
        : submit(doc, { deliver: ids })
    }
    return doc.phase === "narrate" ? prose : defaultAnswer(doc, canned)
  })

const asked = (es: readonly Event[], phase: string) =>
  es.flatMap((e) => (e.kind === "call" && e.phase === phase ? [e.msgs] : [])).at(-1)

const texts = (msgs: readonly Message[] | undefined) =>
  (msgs ?? []).map((m) =>
    typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join(""),
  )

test("A turn reads its rows once, before it starts, and stands on them to record; each read reads them again", async () => {
  let reads = 0
  const S = makeSession({
    card: { ...chat, lore: [{ id: "l", layers: ["L."], unlock: { all: [] }, offer: { any: [] } }] },
    rows: () => (reads++, {}),
    model,
  })
  reads = 0
  const n = nodeOf(await collect(S.perform({ kind: "advance", parent: null, input: { text: "one" } })))
  assert.equal(reads, 1) // one assembly, from lookup to record
  reads = 0
  S.node(n.id)
  S.snapshot()
  assert.equal(reads, 2)
})

test("a hat's delivery is text, tool or omitted", () => {
  // Hat.deliver schema accepts "text" | "tool" | omitted and rejects invalid modes
  const decodeHat = Schema.decodeUnknownSync(Hat)
  assert.equal(decodeHat({ id: "h1", name: "Plain" }).deliver, undefined)
  assert.equal(decodeHat({ id: "h2", name: "Text", deliver: "text" }).deliver, "text")
  assert.equal(decodeHat({ id: "h3", name: "Tool", deliver: "tool" }).deliver, "tool")
  assert.throws(() => decodeHat({ id: "h4", name: "Bad", deliver: "xml" }))

  // Legacy 3-slot Hat decodes unchanged; full protocol-shell Hat decodes all slots, tool handshakes, and reasoning
  const legacyHat = decodeHat({
    id: "legacy",
    name: "Legacy",
    narrate: { head: [{ role: "system", text: "S" }], tail: [{ role: "assistant", text: "A" }] },
    review: { head: [{ role: "user", text: "R" }] },
  })
  assert.equal(legacyHat.narrate?.lead, undefined)
  assert.equal(legacyHat.narrate?.turn, undefined)
  assert.equal(hatHasToolHandshake(legacyHat), false)

  const richHat = decodeHat({
    id: "rich",
    name: "Rich Shell",
    deliver: "tool",
    narrate: {
      lead: [{ role: "system", text: "Lead" }],
      head: [{ role: "tool", toolName: "ping", toolInput: '{"x":1}', text: "pong", toolCallId: "c1", reasoning: "R" }],
      turn: [{ role: "user", text: "Before input" }],
      tail: [{ role: "assistant", text: "", reasoning: "Prefill thought" }],
    },
    review: {
      head: [{ role: "tool", toolName: "audit", text: "clean" }],
    },
  })
  assert.equal(richHat.narrate?.lead?.length, 1)
  assert.equal(richHat.narrate?.turn?.length, 1)
  assert.equal(hatHasToolHandshake(richHat, "narrate"), true)
  assert.equal(hatHasToolHandshake(richHat, "review"), true)
  assert.equal(hatEntryActive({ role: "assistant", text: "", reasoning: "think" }), true)
  assert.equal(hatEntryActive({ role: "assistant", text: "  ", reasoning: " " }), false)
  assert.equal(hatEntryActive({ role: "user", text: "", reasoning: "ignored" }), false)
  assert.equal(hatEntryActive({ role: "tool", toolName: "  ", text: "out" }), false)
  assert.equal(hatEntryActive({ role: "tool", toolName: "ok", text: "" }), true)
  assert.throws(() =>
    decodeHat({ id: "bad-tool", name: "Bad", narrate: { head: [{ role: "tool", text: "no-name" }] } }),
  )
})

test("The delivery tool and the wrap on a hat (#220, #221): one stored shape, a name every model accepts", () => {
  const toolHat = Schema.decodeUnknownSync(Hat)({
    id: "t",
    name: "T",
    deliver: "tool",
    wrap: true,
    tool: { name: "actual_content", description: "  ", param: "Every word." },
  })
  assert.deepEqual(normalizeHatDelivery(toolHat), {
    id: "t",
    name: "T",
    deliver: "tool",
    toolChoice: "auto",
    wrap: true,
    tool: { name: "actual_content", param: "Every word." },
  })
  assert.equal(hatWraps(toolHat), true)
  assert.equal(hatToolName(toolHat), "actual_content")
  // text delivery keeps none of it; an empty tool and wrap: false go
  assert.deepEqual(normalizeHatDelivery({ ...toolHat, deliver: "text" }), { id: "t", name: "T", deliver: "text" })
  assert.deepEqual(normalizeHatDelivery({ id: "u", name: "U", toolChoice: "force", wrap: true, tool: { name: "x" } }), {
    id: "u",
    name: "U",
  })
  assert.deepEqual(normalizeHatDelivery({ id: "v", name: "V", deliver: "tool", wrap: false, tool: { name: " " } }), {
    id: "v",
    name: "V",
    deliver: "tool",
    toolChoice: "auto",
  })
  assert.equal(hatWraps({ deliver: "text", wrap: true }), false)
  assert.equal(hatWraps({ deliver: "tool" }), false)
  assert.equal(hatToolName({ deliver: "tool" }), "narrative")
  assert.equal(hatToolName({ deliver: "text", tool: { name: "x" } }), undefined)
  // the name: checked with the provider's own words
  assert.equal(hatToolProblem(toolHat), undefined)
  assert.equal(hatToolProblem({}), undefined)
  assert.match(hatToolProblem({ tool: { name: "9 lives" } }) ?? "", /is not one every model accepts/)
  assert.match(hatToolProblem({ tool: { name: "x".repeat(65) } }) ?? "", /at most 64/)
  // a handshake's name is a function's too, wherever the hat writes it; a blank row is none
  const shake = (toolName: string, toolCallId?: string) =>
    ({ role: "tool", toolName, text: "ok", ...(toolCallId && { toolCallId }) }) as const
  assert.match(hatToolProblem({ narrate: { turn: [shake("look"), shake("查 灯")] } }) ?? "", /handshake.*查 灯/)
  assert.match(hatToolProblem({ review: { head: [shake("a.b")] } }) ?? "", /handshake.*a\.b/)
  assert.equal(hatToolProblem({ narrate: { head: [shake(" look "), shake("  ")] } }), undefined)
  // a request holds a call id once: a repeat goes by its place, and the review head is another request
  const twice = { lead: [shake("look", "a")], tail: [shake("look", "b"), shake("look", " a ")] }
  assert.deepEqual(
    normalizeHatDelivery({ id: "w", name: "W", narrate: twice, review: { head: [shake("look", "a")] } }),
    {
      id: "w",
      name: "W",
      narrate: { lead: [shake("look", "a")], tail: [shake("look", "b"), shake("look")] },
      review: { head: [shake("look", "a")] },
    },
  )
})

test("judge-equipped pack and card theaters switch to manual/off or persistedProducts without throwing checkTheater", () => {
  const packWithJudge = row("p-judge", {
    theaters: [
      {
        id: ProductId.make("aside"),
        on: true,
        trigger: "turn",
        judge: "Is there an unspoken tension?",
        text: "Write a brief aside.",
      },
    ],
  })
  const cardWithJudge = {
    ...chat,
    theaters: [
      {
        id: ProductId.make("card_aside"),
        on: true,
        trigger: "turn" as const,
        judge: "Did the mood shift?",
        text: "Card aside.",
      },
    ],
  }
  // Switching a judge-equipped pack/card theater to manual or off preserves static trigger and resolves cleanly
  const manual = resolveWithTrace(cardWithJudge, {
    pack: packWithJudge,
    products: {
      "p-judge:aside": "manual",
      "card:card_aside": "off",
    },
  }).resolved
  const aside = manual.theaters.find((t) => t.id === "aside")
  const cardAside = manual.theaters.find((t) => t.id === "card_aside")
  assert.equal(aside?.mode, "manual")
  assert.equal(aside?.trigger, "turn")
  assert.equal(aside?.judge, "Is there an unspoken tension?")
  assert.equal(cardAside?.mode, "off")
  assert.equal(cardAside?.on, true)

  // Persisted story encountering a newly added judge-equipped auto theater on a shared pack downgrades to "manual" cleanly
  const persisted = resolveWithTrace(chat, {
    pack: packWithJudge,
    products: {},
    persistedProducts: true,
  }).resolved
  assert.equal(persisted.theaters.find((t) => t.id === "aside")?.mode, "manual")

  // Invalid authored pack theater (judge + trigger: "demand") still fails static checkTheater
  const badPack = row("p-bad", {
    theaters: [
      {
        id: ProductId.make("bad"),
        trigger: "demand",
        judge: "Should not be allowed",
        text: "Bad.",
      },
    ],
  })
  assert.throws(() => resolveWithTrace(chat, { pack: badPack }), /judge applies only to automatic theaters/)
})
