import { committed, laid } from "../support/perform.ts"
import { test, vi } from "vite-plus/test"
import { NodeId, PackId, ProductId } from "../src/ids.ts"
// End-to-end verification of `samples/ferry/ferry.yaml` («渡口») and unified `ViewShell` (`consumes`) contracts (#228, #243):
// 0 lint errors/warnings, YAML & mechanical workshop roundtrips, generic MODEL=fake enum-table fallback,
// sunny/rainy branches, state-driven portraits, after-paragraph illustrations, setField invalidation,
// unified `consumes` + `{ fields, world, theater }` scope, composer consumption, unique product claims,
// CSS `line:col` diagnostics + expanded SVG/CSS whitelist, and `ri.yaml` unified parchment HUD.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { checkValue, validateCard } from "../src/author.ts"
import { claimedNodeTheaters } from "../src/frontend/project.ts"
import { effectiveResidency, resolveFrame } from "../src/frontend/schema.ts"
import * as Log from "../src/log.ts"
import { bundleAssetPaths, resolveCatalogUrl } from "../src/media.ts"
import { cardView, makeSession, type Event, type Turn } from "../src/session.ts"
import { applyCompile, applySort, mechanical } from "../src/workshop.ts"
import { parseCard, printCard } from "../support/author.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { loadCard } from "./cards/index.ts"

const collect = (s: Stream.Stream<Event, unknown>) =>
  Effect.runPromise(Stream.runCollect(s)).then((c) => [...c] as Event[])
const lastNode = (es: readonly Event[]) => es.flatMap((e) => (e.kind === "change" && e.node ? [e.node] : [])).at(-1)!

const ferryYaml = readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")
const raw = parseCard(ferryYaml)
const checked = validateCard(raw)
test("ferry & ri cards validate, project media/views, and preserve branch contracts", async () => {
  assert.deepEqual(checked.diagnostics, [])
  const ferry = checked.card!
  assert.equal(effectiveResidency({}), "latest")
  assert.equal(effectiveResidency({ consumes: [] }), "latest")
  assert.equal(effectiveResidency({ consumes: [ProductId.make("inner")] }), "turn")
  assert.equal(effectiveResidency({ consumes: [ProductId.make("inner")], residency: "latest" }), "latest")
  assert.equal(effectiveResidency({ consumes: [ProductId.make("inner")], residency: "past" }), "past")
  for (const hint of [{ focus: [1.1, 0] }, { aspect: "1 / 0" }, { aspect: "100/1" }, { aspect: "wide" }])
    assert.ok(
      validateCard({
        ...ferry,
        catalogs: [{ id: "test", items: [{ id: "item", ...hint }] }, ...ferry.catalogs!],
      }).diagnostics.some((d) => d.level === "error"),
    )
  // Reject empty strings and duplicate IDs in `consumes` on card validation.
  for (const badConsumes of [[""], ["  "], ["inner", "inner"]]) {
    assert.ok(
      validateCard({
        ...ferry,
        views: [{ id: "bad_consumes", consumes: badConsumes, html: "<p></p>" }],
      }).diagnostics.some((d) => d.level === "error"),
    )
  }
  {
    const composerCard = validateCard({
      ...ferry,
      theaters: [
        ...ferry.theaters!,
        { id: "choices", surface: "composer", schema: { type: "array", items: { type: "string" } }, text: "建议行动" },
      ],
      views: [
        {
          id: "card_deck",
          consumes: ["choices"],
          html: "<div id='deck'></div>",
        },
      ],
    })
    assert.deepEqual(composerCard.diagnostics, [])
    const deck = composerCard.card!.views![0]
    const duplicate = validateCard({ ...composerCard.card, views: [deck, { ...deck, id: "second" }] })
    assert.ok(
      duplicate.diagnostics.some(
        (d) =>
          d.rule === "duplicate-consumed-theater" &&
          d.message.includes("duplicate consumed theater across views: choices"),
      ),
    )
  }
  const photoCard = { ...ferry, views: [photoView], theaters: [...ferry.theaters!, album] }
  const validatePhotos = (catalog: object, views: object[] = [photoView]) =>
    validateCard({ ...photoCard, views, catalogs: [...ferry.catalogs!, { id: "photos", ...catalog }] }).diagnostics
  assert.deepEqual(
    validatePhotos(photos).filter((d) => d.level === "error"),
    [],
  )
  for (const [catalog, rule] of [
    [{ ...photos, baseUrl: "http://example.org/photos" }, "bad-media-url"],
    [{ ...photos, items: [] }, "bad-media-variant"],
    [{ ...photos, items: [{ id: "portrait", variants: ["../portrait.png"] }] }, "bad-media-variant"],
  ] as const)
    assert.ok(
      validatePhotos(catalog).some((d) => d.rule === rule),
      rule,
    )
  assert.ok(!validatePhotos({ items: [{ id: "portrait" }] }, []).some((d) => d.rule.startsWith("bad-media")))
  assert.equal(ferry.id, "ferry")
  assert.deepEqual(checkValue(ferry).diagnostics, [])
  // 渡口 draws one signboard in a declared 124px box under the newest turn; its `inner` theater has no view, so the
  // host reads it out as a theater on every turn.
  assert.deepEqual(
    ferry.views?.map((v) => ({
      id: v.id,
      frame: resolveFrame(v),
      residency: effectiveResidency(v),
      consumes: v.consumes,
    })),
    [{ id: "ferry_hud", frame: { surface: "inline", height: 124 }, residency: "latest", consumes: undefined }],
  )
  assert.deepEqual([...claimedNodeTheaters(ferry.views, { head: false, theater: { inner: "…" } })], [])
  // `ri.yaml` keeps one handbook, a side dock (`ri_hud`, 340px column) reading state and consuming `inner` and `options`:
  // on the newest turn it takes both theaters, while an earlier turn's `inner` reads as the host's own theater.
  {
    const ri = await loadCard("ri")
    assert.deepEqual(
      validateCard(ri).diagnostics.filter((d) => d.level === "error"),
      [],
    )
    assert.deepEqual(
      ri.views?.map((v) => ({ id: v.id, label: v.label, frame: resolveFrame(v), consumes: v.consumes })),
      [
        {
          id: "ri_hud",
          label: "圣女手记",
          frame: { surface: "dock", dock: "side", width: 340, weight: 1 },
          consumes: ["inner", "options"],
        },
      ],
    )
    const said = { inner: { mood: "温柔" }, options: ["点头"] }
    assert.deepEqual([...claimedNodeTheaters(ri.views, { head: true, theater: said })].sort(), ["inner", "options"])
    assert.deepEqual([...claimedNodeTheaters(ri.views, { head: false, theater: said })], [])
    const pack = {
      id: PackId.make("starter"),
      name: "基础写作包",
      lexicon: [{ id: "breath", pattern: "深吸一口气", tag: "filler" as const }],
      theaters: [
        {
          id: ProductId.make("options"),
          surface: "composer" as const,
          schema: { type: "array", items: { type: "string" }, maxItems: 4 },
          on: true,
          text: "Options.",
        },
        {
          id: ProductId.make("inner"),
          surface: "theater" as const,
          on: false,
          text: "Inner thoughts.",
        },
      ],
    }
    const playing = { ...ri, theaters: ri.theaters!.map((p) => ({ ...p })) }
    const inner = { expression: "gentle", mood: "温柔", whisper: "牧师先生今天也很温柔呢。" }
    const M = fake((o) => {
      const doc = readStage(o)
      if (doc.phase === "narrate") return { text: "她深吸一口气。".repeat(36) }
      if (doc.phase === "record" && doc.asked.includes("score"))
        return defaultAnswer(doc, { score: [{ id: "chapel_sunlight" }] })
      return defaultAnswer(doc, { inner, options: ["点头"], state: { 好感度: 18 } })
    })
    const S = makeSession({
      card: playing,
      rows: () => ({ pack }),
      model: () => M,
    })
    const root = laid(S, ri.greetings[0]).node!
    const headNode = S.timelineNode(root.id)
    assert.equal((headNode.state as Record<string, unknown>)?.好感度, 15)
    assert.equal("哥哥" in (headNode.state! as Record<string, unknown>), true) // x-hidden available to frontend views
    const riViews = cardView(ri).views!
    assert.deepEqual(
      riViews.map((v) => v.id),
      ["ri_hud"],
    )
    const events = await collect(S.perform({ kind: "advance", parent: root.id, input: { text: "向她问好。" } }))
    const calls = events.filter((e) => e.kind === "call")
    assert.ok(calls.some((c) => c.phase === "polish"))
    assert.deepEqual(
      calls
        .filter((c) => c.phase === "record")
        .map((c) => c.product ?? "main")
        .sort(),
      ["inner", "main", "options", "score"],
    )
    // every call says when it started, and a theater call says what it asked for
    assert.ok(calls.every((c) => typeof c.at === "number"))
    const asked = (product?: string) => calls.find((c) => c.phase === "record" && c.product === product)!
    assert.equal(asked().mode, undefined)
    assert.deepEqual(
      asked("inner").asks!.map((p) => p.id),
      ["inner"],
    )
    assert.equal(asked("inner").mode, "auto")
    assert.ok(!JSON.stringify(calls.find((c) => c.phase === "narrate")!.msgs).includes("没有说出口的真实想法"))
    const first = S.timelineNode(lastNode(events).id)
    assert.equal((first.state as Record<string, unknown>)?.好感度, 18)
    assert.deepEqual(first.theater.inner, inner)
    assert.deepEqual(first.media?.bgm, { catalog: "ri_bgm", id: "chapel_sunlight" })
    const riAssets = Object.fromEntries(bundleAssetPaths(ri.catalogs).map((p) => [p, `/__media/${p}`]))
    assert.equal(
      resolveCatalogUrl(
        ri.catalogs,
        { kind: "bgm", nodeId: first.id, catalog: first.media.bgm.catalog, item: first.media.bgm.id },
        riAssets,
      ),
      "/__media/ri/audio/chapel-sunlight.mp3",
    )
    playing.theaters.find((p) => p.id === "inner")!.on = false
    const next = await collect(S.perform({ kind: "advance", parent: first.id, input: { text: "继续。" } }))
    assert.ok(!next.some((e) => e.kind === "call" && e.product === "inner"))
    assert.equal(S.timelineNode(lastNode(next).id).theater.inner, undefined)
  }
  // YAML print -> parse roundtrip & CardView exposure.
  const reparsed = validateCard(parseCard(printCard(ferry)))
  assert.deepEqual(reparsed.diagnostics, [])
  assert.deepEqual(reparsed.card, ferry)
  const cv = cardView(ferry)
  assert.deepEqual(cv.media, ferry.media)
  assert.deepEqual(cv.catalogs, ferry.catalogs)
  // Workshop mechanical view hides authored URLs/variants/labels while preserving wiring across compile & sort.
  const mech = mechanical(ferry)
  assert.deepEqual(mech.media, {
    illustrations: [{ theater: "ferry_cg" }],
    portraits: [{ catalog: "ferryman" }],
    gallery: ["crossings", "ferryman"],
    bgm: { theater: "score" },
  })
  for (const cat of mech.catalogs ?? []) {
    assert.equal("baseUrl" in cat, false)
    for (const item of cat.items) {
      assert.equal("variants" in item, false)
      assert.equal("label" in item, false)
    }
  }
  const compiled = applyCompile(ferry, { bindings: [] })
  assert.deepEqual(compiled.catalogs, ferry.catalogs)
  assert.deepEqual(compiled.media, ferry.media)
  const sorted = applySort(ferry, ["江心灯火微明。"], [{ paragraphs: [0], to: "fiction.river_note" }])
  assert.deepEqual(sorted.catalogs, ferry.catalogs)
  assert.deepEqual(sorted.media, ferry.media)
  // 1. Generic MODEL=fake (`defaultAnswer(readStage(o))` with zero card-specific canned rows) produces 1 illustration!
  {
    const genericFake = fake((o) => {
      const doc = readStage(o)
      if (doc.phase === "narrate") return { text: "第一段江风。\n\n第二段渔火。" }
      return defaultAnswer(doc)
    })
    // a per-turn view guarded on the weather (a fixture: the shipped card has none) puts `node.state` on every node
    const guardedCard = {
      ...ferry,
      views: [
        ...ferry.views,
        {
          id: ProductId.make("letter"),
          consumes: [ProductId.make("inner")],
          when: { path: "天气", is: "晴" },
          html: "<p></p>",
        },
      ],
    }
    const S = makeSession({ card: guardedCard, rows: () => ({}), model: () => genericFake })
    const root = laid(S, ferry.greetings[0]).node!
    assert.deepEqual(S.projectTimeline(root).media, {
      portraits: [{ id: "ferryman", catalog: "ferryman", item: "calm" }],
    })
    assert.deepEqual(S.timelineNode(root.id).state, root.state) // the per-turn `letter` exposes `node.state`
    const events = await collect(S.perform({ kind: "advance", parent: root.id, input: { text: "上船歇脚。" } }))
    const turn1 = lastNode(events)
    assert.deepEqual(S.timelineNode(root.id).state, root.state) // still read there by the per-turn `letter`
    const proj = S.projectTimeline(turn1)
    assert.deepEqual(proj.media?.illustrations, [
      { theaterId: "ferry_cg", catalog: "crossings", id: "misty_pier", afterParagraph: 1 },
    ])
    assert.deepEqual(proj.media?.portraits, [{ id: "ferryman", catalog: "ferryman", item: "calm" }])
  }
  // 2. Sunny vs Rainy branches, tide- and weather-driven portraits, checkout, and setField invalidation.
  {
    let savedSnapshot: Log.Snapshot<Turn> | undefined
    const store: Log.Store<Turn> = {
      read: () => savedSnapshot,
      write: (c) => {
        const prev = savedSnapshot ?? { nodes: [], head: null, next: NodeId.make(0) }
        const map = new Map(prev.nodes.map((n) => [n.id, n]))
        for (const id of c.dropped ?? []) map.delete(id)
        if (c.node) map.set(c.node.id, c.node)
        savedSnapshot = {
          nodes: [...map.values()],
          head: c.head,
          next: NodeId.make(Math.max(prev.next ?? 0, c.node ? c.node.id + 1 : 0)),
        }
      },
    }

    type Plan = {
      prose: string
      state?: Record<string, unknown>
      cg: { afterParagraph: number; id: string }[]
      score?: { id: string }[]
    }
    const plans: Plan[] = []
    let activePlan: Plan | undefined
    const scripted = fake((o) => {
      const doc = readStage(o)
      if (doc.phase === "narrate") {
        activePlan = plans.shift()
        return { text: activePlan?.prose ?? "江声静默。" }
      }
      if (doc.phase === "record") {
        if (doc.asked.includes("ferry_cg")) return defaultAnswer(doc, { ferry_cg: activePlan?.cg ?? [] })
        if (doc.asked.includes("score")) return defaultAnswer(doc, { score: activePlan?.score ?? [] })
        return defaultAnswer(doc, activePlan?.state ? { state: activePlan.state } : {})
      }
      return defaultAnswer(doc)
    })

    const S = makeSession({ card: ferry, rows: () => ({}), model: () => scripted, store })

    // Sunny branch root (Greeting 0: 晴, 潮位=1)
    const sunny0 = laid(S, ferry.greetings[0]).node!
    assert.deepEqual(S.projectTimeline(sunny0).media, {
      portraits: [{ id: "ferryman", catalog: "ferryman", item: "calm" }],
    })

    // Sunny Turn 1: tide rises 1 -> 2 and the passenger boards (`state.boat.aboard = true`); the ferryman takes up his pole.
    plans.push({
      prose: "晚潮漫上青石阶。\n\n沈寄舟抱匣踏上跳板入舱。",
      state: { 潮位: 2, 天气: "晴", boat: { aboard: true, moor: "岸边" } },
      cg: [{ afterParagraph: 1, id: "misty_pier" }],
      score: [{ id: "clear_water" }],
    })
    const sunny1 = lastNode(
      await collect(
        S.perform({ kind: "advance", parent: sunny0.id, input: { text: "等潮水上来，请那位夜渡客一同登船。" } }),
      ),
    )
    assert.deepEqual(S.projectTimeline(sunny1).media, {
      illustrations: [{ theaterId: "ferry_cg", catalog: "crossings", id: "misty_pier", afterParagraph: 1 }],
      portraits: [{ id: "ferryman", catalog: "ferryman", item: "high_tide" }],
      bgm: { catalog: "ferry_bgm", id: "clear_water" },
    })

    // Sunny Turn 2: crossing at high tide (`night_crossing` unlocked & placed after paragraph 2), `score: []` keeps sunny1's BGM!
    plans.push({
      prose: "竹篙一点，乌篷船滑入中流。\n\n黄铜风灯映着深黑的夜潮，沙洲已在船腹之下。",
      state: { boat: { aboard: true, moor: "江心" } },
      cg: [{ afterParagraph: 2, id: "night_crossing" }],
      score: [],
    })
    const sunny2 = lastNode(
      await collect(S.perform({ kind: "advance", parent: sunny1.id, input: { text: "解缆过江。" } })),
    )
    const sunny2Proj = S.projectTimeline(sunny2)
    assert.deepEqual(sunny2Proj.media, {
      illustrations: [{ theaterId: "ferry_cg", catalog: "crossings", id: "night_crossing", afterParagraph: 2 }],
      portraits: [{ id: "ferryman", catalog: "ferryman", item: "high_tide" }],
    })
    assert.equal("bgm" in sunny2Proj.media, false)

    // Sunny Turn 3: tide ebbs on arrival (`2 -> 1`): the ferryman returns to `calm`, night_crossing stays on sunny2 in path!
    plans.push({
      prose: "渡船拢向南岸青石镇埠头，晚潮渐退。",
      state: { 潮位: 1, boat: { aboard: false, moor: "对岸" } },
      cg: [],
      score: [],
    })
    const sunny3 = lastNode(
      await collect(S.perform({ kind: "advance", parent: sunny2.id, input: { text: "靠岸登阶。" } })),
    )
    assert.deepEqual(S.projectTimeline(sunny3).media, {
      portraits: [{ id: "ferryman", catalog: "ferryman", item: "calm" }],
    })

    const sunnyPath = [sunny0.id, sunny1.id, sunny2.id, sunny3.id].map((id) => S.timelineNode(id))
    const sunnyBgmNode = sunnyPath.findLast((n) => n.media?.bgm)
    assert.ok(sunnyBgmNode?.media?.bgm)
    assert.equal(sunnyBgmNode.id, sunny1.id)
    assert.deepEqual(sunnyBgmNode.media.bgm, { catalog: "ferry_bgm", id: "clear_water" })
    const assets = Object.fromEntries(bundleAssetPaths(ferry.catalogs).map((p) => [p, `/__media/${p}`]))
    assert.equal(
      resolveCatalogUrl(
        ferry.catalogs,
        {
          kind: "bgm",
          nodeId: sunnyBgmNode.id,
          catalog: sunnyBgmNode.media.bgm.catalog,
          item: sunnyBgmNode.media.bgm.id,
        },
        assets,
      ),
      "/__media/audio/clear-water.mp3",
    )

    // Rainy branch root (Greeting 1: `patches` sets 天气=雨, 潮位=1 -> ferryman wears `rain_cape`)
    const rainy0 = laid(S, ferry.greetings[1]).node!
    assert.deepEqual(S.projectTimeline(rainy0).media, {
      portraits: [{ id: "ferryman", catalog: "ferryman", item: "rain_cape" }],
    })
    plans.push({
      prose: "细雨敲打竹篾乌篷。\n\n船头风灯在雨雾里晕开暖黄光圈。",
      cg: [{ afterParagraph: 2, id: "rain_lantern" }],
      score: [{ id: "night_rain" }],
    })
    const rainy1 = lastNode(
      await collect(S.perform({ kind: "advance", parent: rainy0.id, input: { text: "进船篷避雨喝茶。" } })),
    )
    assert.deepEqual(S.projectTimeline(rainy1).media, {
      illustrations: [{ theaterId: "ferry_cg", catalog: "crossings", id: "rain_lantern", afterParagraph: 2 }],
      portraits: [{ id: "ferryman", catalog: "ferryman", item: "rain_cape" }],
      bgm: { catalog: "ferry_bgm", id: "night_rain" },
    })

    // Checkout back to Sunny branch restores head = sunny3 and Sunny path's BGM source (`sunny1` -> `clear_water`).
    const checkedOut = committed(S.perform({ kind: "checkout", node: sunny0.id }))
    assert.equal(checkedOut.head, sunny3.id)
    const restoredIds = Log.chain(S.log, checkedOut.head).map((t) => t.id)
    assert.deepEqual(restoredIds, [sunny0.id, sunny1.id, sunny2.id, sunny3.id])
    const restoredBgmSource = restoredIds.map((id) => S.timelineNode(id)).findLast((n) => n.media?.bgm)!
    assert.equal(restoredBgmSource.id, sunny1.id)

    // A guarded `latest` view: `applicableViews` says where its guard held, head or history, while
    // history carries no state, since it mounts only on the head.
    const lantern = {
      id: ProductId.make("lantern"),
      html: "<div>lantern</div>",
    }
    const guarded = makeSession({
      card: { ...ferry, views: [{ ...lantern, when: { path: "天气", is: "晴" } }] },
      rows: () => ({}),
      model: () => scripted,
      store,
    })
    const at = (id: number) => guarded.timelineNode(NodeId.make(id))
    assert.notEqual(sunny1.id, checkedOut.head)
    assert.deepEqual(at(sunny1.id).applicableViews, ["lantern"])
    assert.deepEqual(at(rainy1.id).applicableViews, [])
    assert.equal(at(sunny1.id).state, undefined)
    assert.equal(at(rainy1.id).state, undefined)
    assert.deepEqual(at(checkedOut.head).applicableViews, ["lantern"])
    assert.ok(at(checkedOut.head).state)

    // Ancestor `setField` on `sunny0` (`潮位` 1 -> 0): invalidates descendants!
    const amended = committed(
      S.perform({ kind: "setField", node: sunny0.id, patches: [{ op: "replace", path: "/潮位", value: 0 }] }),
    )
    assert.deepEqual(amended.invalidated, [sunny1.id, sunny2.id, sunny3.id])
    assert.deepEqual(S.timelineNode(sunny0.id).media?.portraits, [
      { id: "ferryman", catalog: "ferryman", item: "calm" },
    ])

    // Snapshot / reload equivalence across incremental `timelineNode` and a freshly opened session on `store`.
    // the revision is the holder's clock, not the story's: a reopened session counts its own
    const snap = { ...S.timeline(), revision: "", contentRevision: 0 }
    const reopened = makeSession({ card: ferry, rows: () => ({}), model: () => scripted, store })
    assert.deepEqual({ ...reopened.timeline(), revision: "", contentRevision: 0 }, snap)
    for (const node of snap.nodes) assert.deepEqual(S.timelineNode(node.id), node)
  }
})

test("the turn the rain comes, score waits for the record and has the rain's track open; inner reads the prose and waits for nothing", async () => {
  const ferry = checked.card!
  assert.deepEqual(
    ferry.theaters!.map((t) => [t.id, t.inputPhase, t.agentRef, t.on ?? true]),
    [
      ["ferry_cg", "postState", undefined, true],
      ["score", "postState", "builtin:sweep", true],
      ["inner", "scene", undefined, false],
    ],
  )
  const recording = Promise.withResolvers<void>()
  const letGo = Promise.withResolvers<void>()
  const asked = new Map<string, { role: string | undefined; o: FakeCall }>()
  const S = makeSession({
    card: { ...ferry, theaters: ferry.theaters!.map((t) => (t.id === "inner" ? { ...t, on: true } : t)) },
    rows: () => ({}),
    model: (_phase, _node, _task, role) =>
      fake(async (o) => {
        const doc = readStage(o)
        if (doc.phase !== "record") return { text: "雨点打在乌篷上。" }
        const id = ["ferry_cg", "score", "inner"].find((t) => doc.asked.includes(t)) ?? "record"
        asked.set(id, { role, o })
        if (id === "record") {
          recording.resolve()
          await letGo.promise
        }
        return defaultAnswer(doc, {
          state: { 天气: "雨" },
          ferry_cg: [],
          score: [{ id: "night_rain" }],
          inner: "这雨，来得正是时候。",
        })
      }),
  })
  const root = laid(S, ferry.greetings[0]).node!
  assert.equal((root.state as Record<string, unknown>).天气, "晴")
  const running = collect(S.perform({ kind: "advance", parent: root.id, input: { text: "抬头看天。" } }))
  await recording.promise
  await vi.waitFor(() => assert.deepEqual(Object.keys(S.node(S.log.head!).turn.theaters), ["inner"]))
  assert.deepEqual([...asked.keys()].toSorted(), ["inner", "record"], "nothing that reads the state is asked yet")
  assert.doesNotMatch(asked.get("inner")!.o.prompt.map(fakeText).join("\n"), /<state>|潮位/)

  letGo.resolve()
  const turn = lastNode(await running)
  const score = asked.get("score")!
  assert.equal(score.role, "builtin:sweep")
  assert.match(score.o.prompt.map(fakeText).join("\n"), /"天气":"雨"/)
  const open = JSON.stringify(score.o.responseFormat)
  assert.match(open, /night_rain/)
  assert.doesNotMatch(open, /clear_water/)
  assert.deepEqual(S.timelineNode(turn.id).media?.bgm, { catalog: "ferry_bgm", id: "night_rain" })
  assert.equal(S.timelineNode(turn.id).theater.inner, "这雨，来得正是时候。")
})

// Catalog media columns work through both `value.<col>` (when `consumes.length === 1`) and `theater.<theaterId>.<col>`.
const photoView = {
  id: "album",
  consumes: ["album"],
  html: '<ul data-each="value" data-as="post"><li data-media="photos:post.photo"></li></ul>',
}

const album = {
  id: ProductId.make("album"),
  text: "Album",
  inputPhase: "postState",
  schema: {
    type: "array",
    items: {
      type: "object",
      properties: { photo: { type: "string", "x-catalog": "photos" } },
      required: ["photo"],
    },
  },
}

const photos = { baseUrl: "https://example.org/photos", items: [{ id: "portrait", variants: ["portrait.png"] }] }
