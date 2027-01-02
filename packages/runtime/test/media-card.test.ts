import { prepareCard } from "../src/assembly.ts"
import { committed, laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { NodeId, PackId, ProductId } from "../src/ids.ts"
// The media and dock cards (test/cards/media.ts) end to end, and unified `ViewShell` (`consumes`) contracts (#228, #243):
// 0 lint errors/warnings, YAML & mechanical workshop roundtrips, generic MODEL=fake enum-table fallback,
// sunny/rainy branches, state-driven portraits, after-paragraph illustrations, setField invalidation,
// unified `consumes` + `{ fields, world, theater }` scope, composer consumption, unique product claims,
// the files a card carries against the catalogs that name them, and a side dock that consumes two theaters.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fake } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { checkValue, validateCard } from "../src/author.ts"
import { claimedNodeTheaters } from "../src/frontend/project.ts"
import { effectiveResidency, resolveFrame } from "../src/frontend/schema.ts"
import * as Log from "../src/log.ts"
import { bundleAssetPaths, checkMediaBytes, resolveCatalogUrl } from "../src/media.ts"
import { cardView, makeSession, type Event, type Turn } from "../src/session.ts"
import { applyCompile, applySort, mechanical } from "../src/workshop.ts"
import { parseCard, printCard } from "../support/author.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { dock, media, mediaDir } from "./cards/media.ts"

const collect = (s: Stream.Stream<Event, unknown>) =>
  Effect.runPromise(Stream.runCollect(s)).then((c) => [...c] as Event[])
const lastNode = (es: readonly Event[]) => es.flatMap((e) => (e.kind === "change" && e.node ? [e.node] : [])).at(-1)!

test("the media card carries every image and audio file its catalogs name, each what its name says", () => {
  const kinds = bundleAssetPaths(media.catalogs).map((path) => {
    const checked = checkMediaBytes(path, new Uint8Array(readFileSync(join(mediaDir, path))))
    assert.ok(!("error" in checked), path)
    return `${checked.kind} ${checked.mime}`
  })
  assert.deepEqual(kinds.sort(), [
    ...Array.from({ length: 2 }, () => "audio audio/mpeg"),
    ...Array.from({ length: 6 }, () => "image image/webp"),
  ])
})

test("the media and dock cards validate, project media/views, and preserve branch contracts", async () => {
  assert.deepEqual(validateCard(media).diagnostics, [])
  assert.equal(effectiveResidency({}), "latest")
  assert.equal(effectiveResidency({ consumes: [] }), "latest")
  assert.equal(effectiveResidency({ consumes: [ProductId.make("inner")] }), "turn")
  assert.equal(effectiveResidency({ consumes: [ProductId.make("inner")], residency: "latest" }), "latest")
  assert.equal(effectiveResidency({ consumes: [ProductId.make("inner")], residency: "past" }), "past")
  for (const hint of [{ focus: [1.1, 0] }, { aspect: "1 / 0" }, { aspect: "100/1" }, { aspect: "wide" }])
    assert.ok(
      validateCard({
        ...media,
        catalogs: [{ id: "test", items: [{ id: "item", ...hint }] }, ...media.catalogs!],
      }).diagnostics.some((d) => d.level === "error"),
    )
  // Reject empty strings and duplicate IDs in `consumes` on card validation.
  for (const badConsumes of [[""], ["  "], ["inner", "inner"]]) {
    assert.ok(
      validateCard({
        ...media,
        views: [{ id: "bad_consumes", consumes: badConsumes, html: "<p></p>" }],
      }).diagnostics.some((d) => d.level === "error"),
    )
  }
  {
    const composerCard = validateCard({
      ...media,
      theaters: [
        ...media.theaters!,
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
  const photoCard = { ...media, views: [photoView], theaters: [...media.theaters!, album] }
  const validatePhotos = (catalog: object, views: object[] = [photoView]) =>
    validateCard({ ...photoCard, views, catalogs: [...media.catalogs!, { id: "photos", ...catalog }] }).diagnostics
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
  assert.deepEqual(checkValue(media).diagnostics, [])
  // The media card draws one strip in a declared 124px box under the newest turn; its `inner` theater has no view, so the
  // host reads it out as a theater on every turn.
  assert.deepEqual(
    media.views?.map((v) => ({
      id: v.id,
      frame: resolveFrame(v),
      residency: effectiveResidency(v),
      consumes: v.consumes,
    })),
    [{ id: "status_hud", frame: { surface: "inline", height: 124 }, residency: "latest", consumes: undefined }],
  )
  assert.deepEqual([...claimedNodeTheaters(media.views, { head: false, theater: { inner: "…" } })], [])
  // The dock card keeps one view, a side dock (340px column) reading state and consuming `inner` and `options`: on the
  // newest turn it takes both theaters, while an earlier turn's `inner` reads as the host's own theater.
  {
    assert.deepEqual(validateCard(dock).diagnostics, [])
    assert.deepEqual(
      dock.views?.map((v) => ({ id: v.id, label: v.label, frame: resolveFrame(v), consumes: v.consumes })),
      [
        {
          id: "notebook",
          label: "手记",
          frame: { surface: "dock", dock: "side", width: 340, weight: 1 },
          consumes: ["inner", "options"],
        },
      ],
    )
    const said = { inner: { mood: "平静" }, options: ["点头"] }
    assert.deepEqual([...claimedNodeTheaters(dock.views, { head: true, theater: said })].sort(), ["inner", "options"])
    assert.deepEqual([...claimedNodeTheaters(dock.views, { head: false, theater: said })], [])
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
    let playing = prepareCard(dock, 0)
    const inner = { mood: "平静", whisper: "心声占位。" }
    const M = fake((o) => {
      const doc = readStage(o)
      if (doc.phase === "narrate") return { text: "她深吸一口气。".repeat(36) }
      if (doc.phase === "record" && doc.asked.includes("score"))
        return defaultAnswer(doc, { score: [{ id: "morning" }] })
      return defaultAnswer(doc, { inner, options: ["点头"], state: { 好感: 18 } })
    })
    const S = makeSession({
      card: () => playing,
      rows: () => ({ pack }),
      model: () => M,
    })
    const root = laid(S, dock.greetings[0]).node!
    const headNode = S.timelineNode(root.id)
    assert.equal((headNode.state as Record<string, unknown>)?.好感, 15)
    assert.equal("已告白" in (headNode.state! as Record<string, unknown>), true) // x-hidden available to frontend views
    assert.deepEqual(
      cardView(dock).views!.map((v) => v.id),
      ["notebook"],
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
    assert.equal((first.state as Record<string, unknown>)?.好感, 18)
    assert.deepEqual(first.theater.inner, inner)
    assert.deepEqual(first.media?.bgm, { catalog: "hymns", id: "morning" })
    const dockAssets = Object.fromEntries(bundleAssetPaths(dock.catalogs).map((p) => [p, `/__media/${p}`]))
    assert.equal(
      resolveCatalogUrl(
        dock.catalogs,
        { kind: "bgm", nodeId: first.id, catalog: first.media.bgm.catalog, item: first.media.bgm.id },
        dockAssets,
      ),
      "/__media/dock/audio/morning.mp3",
    )
    playing = prepareCard(
      { ...dock, theaters: dock.theaters!.map((p) => (p.id === "inner" ? { ...p, on: false } : p)) },
      1,
    )
    const next = await collect(S.perform({ kind: "advance", parent: first.id, input: { text: "继续。" } }))
    assert.ok(!next.some((e) => e.kind === "call" && e.product === "inner"))
    assert.equal(S.timelineNode(lastNode(next).id).theater.inner, undefined)
  }
  // YAML print -> parse roundtrip & CardView exposure.
  const reparsed = validateCard(parseCard(printCard(media)))
  assert.deepEqual(reparsed.diagnostics, [])
  assert.deepEqual(reparsed.card, media)
  const cv = cardView(media)
  assert.deepEqual(cv.media, media.media)
  assert.deepEqual(cv.catalogs, media.catalogs)
  // Workshop mechanical view hides authored URLs/variants/labels while preserving wiring across compile & sort.
  const mech = mechanical(media)
  assert.deepEqual(mech.media, {
    illustrations: [{ theater: "scene_cg" }],
    portraits: [{ catalog: "figure" }],
    gallery: ["scenes", "figure"],
    bgm: { theater: "score" },
  })
  for (const cat of mech.catalogs ?? []) {
    assert.equal("baseUrl" in cat, false)
    for (const item of cat.items) {
      assert.equal("variants" in item, false)
      assert.equal("label" in item, false)
    }
  }
  const compiled = applyCompile(media, { bindings: [] })
  assert.deepEqual(compiled.catalogs, media.catalogs)
  assert.deepEqual(compiled.media, media.media)
  const sorted = applySort(media, ["补充设定占位。"], [{ paragraphs: [0], to: "fiction.extra" }])
  assert.deepEqual(sorted.catalogs, media.catalogs)
  assert.deepEqual(sorted.media, media.media)
  // 1. Generic MODEL=fake (`defaultAnswer(readStage(o))` with zero card-specific canned rows) produces 1 illustration!
  {
    const genericFake = fake((o) => {
      const doc = readStage(o)
      if (doc.phase === "narrate") return { text: "第一段占位。\n\n第二段占位。" }
      return defaultAnswer(doc)
    })
    // a per-turn view guarded on the weather (a fixture: the shipped card has none) puts `node.state` on every node
    const guardedCard = {
      ...media,
      views: [
        ...media.views,
        {
          id: ProductId.make("letter"),
          consumes: [ProductId.make("inner")],
          when: { path: "天气", is: "晴" },
          html: "<p></p>",
        },
      ],
    }
    const S = makeSession({ card: guardedCard, rows: () => ({}), model: () => genericFake })
    const root = laid(S, media.greetings[0]).node!
    assert.deepEqual(S.projectTimeline(root).media, {
      portraits: [{ id: "figure", catalog: "figure", item: "figure_base" }],
    })
    assert.deepEqual(S.timelineNode(root.id).state, root.state) // the per-turn `letter` exposes `node.state`
    const events = await collect(S.perform({ kind: "advance", parent: root.id, input: { text: "进门。" } }))
    const turn1 = lastNode(events)
    assert.deepEqual(S.timelineNode(root.id).state, root.state) // still read there by the per-turn `letter`
    const proj = S.projectTimeline(turn1)
    assert.deepEqual(proj.media?.illustrations, [
      { theaterId: "scene_cg", catalog: "scenes", id: "scene_base", afterParagraph: 1 },
    ])
    assert.deepEqual(proj.media?.portraits, [{ id: "figure", catalog: "figure", item: "figure_base" }])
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
        return { text: activePlan?.prose ?? "正文占位。" }
      }
      if (doc.phase === "record") {
        if (doc.asked.includes("scene_cg")) return defaultAnswer(doc, { scene_cg: activePlan?.cg ?? [] })
        if (doc.asked.includes("score")) return defaultAnswer(doc, { score: activePlan?.score ?? [] })
        return defaultAnswer(doc, activePlan?.state ? { state: activePlan.state } : {})
      }
      return defaultAnswer(doc)
    })

    const S = makeSession({ card: media, rows: () => ({}), model: () => scripted, store })

    // Sunny branch root (Greeting 0: 晴, 水位=1)
    const sunny0 = laid(S, media.greetings[0]).node!
    assert.deepEqual(S.projectTimeline(sunny0).media, {
      portraits: [{ id: "figure", catalog: "figure", item: "figure_base" }],
    })

    // Sunny Turn 1: tide rises 1 -> 2 and the passenger boards (`state.gate.open = true`); the figure takes up his pole.
    plans.push({
      prose: "水位上升。\n\n门开了。",
      state: { 水位: 2, 天气: "晴", gate: { open: true, side: "近侧" } },
      cg: [{ afterParagraph: 1, id: "scene_base" }],
      score: [{ id: "track_clear" }],
    })
    const sunny1 = lastNode(
      await collect(S.perform({ kind: "advance", parent: sunny0.id, input: { text: "等水位上来，打开门。" } })),
    )
    assert.deepEqual(S.projectTimeline(sunny1).media, {
      illustrations: [{ theaterId: "scene_cg", catalog: "scenes", id: "scene_base", afterParagraph: 1 }],
      portraits: [{ id: "figure", catalog: "figure", item: "figure_high" }],
      bgm: { catalog: "tracks", id: "track_clear" },
    })

    // Sunny Turn 2: crossing at high tide (`scene_high` unlocked & placed after paragraph 2), `score: []` keeps sunny1's BGM!
    plans.push({
      prose: "第一段占位。\n\n第二段占位。",
      state: { gate: { open: true, side: "中间" } },
      cg: [{ afterParagraph: 2, id: "scene_high" }],
      score: [],
    })
    const sunny2 = lastNode(
      await collect(S.perform({ kind: "advance", parent: sunny1.id, input: { text: "继续往前。" } })),
    )
    const sunny2Proj = S.projectTimeline(sunny2)
    assert.deepEqual(sunny2Proj.media, {
      illustrations: [{ theaterId: "scene_cg", catalog: "scenes", id: "scene_high", afterParagraph: 2 }],
      portraits: [{ id: "figure", catalog: "figure", item: "figure_high" }],
    })
    assert.equal("bgm" in sunny2Proj.media, false)

    // Sunny Turn 3: tide ebbs on arrival (`2 -> 1`): the figure returns to `figure_base`, scene_high stays on sunny2 in path!
    plans.push({
      prose: "水位回落。",
      state: { 水位: 1, gate: { open: false, side: "远侧" } },
      cg: [],
      score: [],
    })
    const sunny3 = lastNode(await collect(S.perform({ kind: "advance", parent: sunny2.id, input: { text: "出门。" } })))
    assert.deepEqual(S.projectTimeline(sunny3).media, {
      portraits: [{ id: "figure", catalog: "figure", item: "figure_base" }],
    })

    const sunnyPath = [sunny0.id, sunny1.id, sunny2.id, sunny3.id].map((id) => S.timelineNode(id))
    const sunnyBgmNode = sunnyPath.findLast((n) => n.media?.bgm)
    assert.ok(sunnyBgmNode?.media?.bgm)
    assert.equal(sunnyBgmNode.id, sunny1.id)
    assert.deepEqual(sunnyBgmNode.media.bgm, { catalog: "tracks", id: "track_clear" })
    const assets = Object.fromEntries(bundleAssetPaths(media.catalogs).map((p) => [p, `/__media/${p}`]))
    assert.equal(
      resolveCatalogUrl(
        media.catalogs,
        {
          kind: "bgm",
          nodeId: sunnyBgmNode.id,
          catalog: sunnyBgmNode.media.bgm.catalog,
          item: sunnyBgmNode.media.bgm.id,
        },
        assets,
      ),
      "/__media/audio/clear.mp3",
    )

    // Rainy branch root (Greeting 1: `patches` sets 天气=雨, 水位=1 -> figure wears `figure_rain`)
    const rainy0 = laid(S, media.greetings[1]).node!
    assert.deepEqual(S.projectTimeline(rainy0).media, {
      portraits: [{ id: "figure", catalog: "figure", item: "figure_rain" }],
    })
    plans.push({
      prose: "雨声占位。\n\n第二段占位。",
      cg: [{ afterParagraph: 2, id: "scene_rain" }],
      score: [{ id: "track_rain" }],
    })
    const rainy1 = lastNode(
      await collect(S.perform({ kind: "advance", parent: rainy0.id, input: { text: "进门避雨。" } })),
    )
    assert.deepEqual(S.projectTimeline(rainy1).media, {
      illustrations: [{ theaterId: "scene_cg", catalog: "scenes", id: "scene_rain", afterParagraph: 2 }],
      portraits: [{ id: "figure", catalog: "figure", item: "figure_rain" }],
      bgm: { catalog: "tracks", id: "track_rain" },
    })

    // Checkout back to Sunny branch restores head = sunny3 and Sunny path's BGM source (`sunny1` -> `track_clear`).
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
      card: { ...media, views: [{ ...lantern, when: { path: "天气", is: "晴" } }] },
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

    // Ancestor `setField` on `sunny0` (`水位` 1 -> 0): invalidates descendants!
    const amended = committed(
      S.perform({ kind: "setField", node: sunny0.id, patches: [{ op: "replace", path: "/水位", value: 0 }] }),
    )
    assert.deepEqual(amended.invalidated, [sunny1.id, sunny2.id, sunny3.id])
    assert.deepEqual(S.timelineNode(sunny0.id).media?.portraits, [
      { id: "figure", catalog: "figure", item: "figure_base" },
    ])

    // Snapshot / reload equivalence across incremental `timelineNode` and a freshly opened session on `store`.
    // the revision is the holder's clock, not the story's: a reopened session counts its own
    const snap = { ...S.timeline(), revision: "", contentRevision: 0 }
    const reopened = makeSession({ card: media, rows: () => ({}), model: () => scripted, store })
    assert.deepEqual({ ...reopened.timeline(), revision: "", contentRevision: 0 }, snap)
    for (const node of snap.nodes) assert.deepEqual(S.timelineNode(node.id), node)
  }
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
