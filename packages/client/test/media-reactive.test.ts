// `activePortraits()` and the prose scope on the browser build of Solid, over a stand-in `document`.
import { test } from "vite-plus/test"
import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { CLOCKED } from "./settle.ts"
import assert from "node:assert/strict"
import { customSketch, ferryShelf, storyRow } from "./media-fixtures.ts"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

test("activePortraits() and the prose buckets stay stable while a turn streams and settles", async () => {
  // `decode-named-character-reference`'s browser condition creates a detached `<i>` at module init.
  ;(globalThis as { document?: unknown }).document ??= {
    documentElement: { lang: "" },
    activeElement: null,
    querySelectorAll: () => [],
    createElement: () => {
      let raw = ""
      return {
        set innerHTML(v: string) {
          raw = v
        },
        get textContent() {
          return raw
        },
      }
    },
  }
  const [
    L,
    { validateCard },
    { cardView },
    { parseCard },
    { captureArtifact, expectNoDiagnostics },
    { createMemo, createRoot, flush },
    { blocks },
    { activePortraits, resolveNodeIllustrations },
    { hasReadings },
    { apply, card, draft, log, path, prose, registry, stories },
    { timelineNode },
  ] = await Promise.all([
    import("@effect-tavern/runtime/src/log.ts"),
    import("@effect-tavern/runtime/src/author.ts"),
    import("@effect-tavern/runtime/src/session.ts"),
    import("@effect-tavern/runtime/support/author.ts"),
    import("@solidjs/diagnostics"),
    import("solid-js"),
    import("../src/markdown.ts"),
    import("../src/media.ts"),
    import("../src/record.ts"),
    import("../src/store.ts"),
    import("./fixtures.ts"),
  ])

  const ferryYaml = readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")
  const ferryCard = validateCard(parseCard(ferryYaml)).card!
  const { meta, ...proj } = cardView(ferryCard)
  const view = {
    ...meta,
    ...proj,
    ...ferryShelf,
  }

  const n0 = {
    ...timelineNode(1, null, "开场。"),
    media: { portraits: [{ id: "ferryman", catalog: "ferryman", item: "calm" }] },
  }
  const n1Same = {
    ...timelineNode(2, 1, "水势未变。"),
    media: { portraits: [{ id: "ferryman", catalog: "ferryman", item: "calm" }] },
  }
  const n2High = {
    ...timelineNode(3, 2, "晚潮涨起。"),
    media: {
      portraits: [
        { id: "ferryman", catalog: "ferryman", item: "high_tide" },
        { id: "passenger", catalog: "passenger", item: "aboard_night" },
      ],
    },
  }
  const rainySibling = {
    ...timelineNode(4, 1, "细雨落篷。"),
    media: { portraits: [{ id: "ferryman", catalog: "ferryman", item: "rain_cape" }] },
  }

  const runScenario = () => {
    registry.set(card, view)
    registry.set(stories, { current: StoryId.make(10), stories: [storyRow(10, "ferry"), storyRow(20, "other")] })
    registry.set(log, L.of({ nodes: [n0], head: NodeId.make(1) }))
    registry.set(draft, null)
    flush()

    const scope = createRoot((dispose) => {
      const reader = createMemo(activePortraits)
      const status = createMemo(activePortraits)
      return { dispose, readReader: () => reader(), readStatus: () => status() }
    })
    flush()

    const first = scope.readReader()
    assert.equal(first.length, 1)
    assert.equal(first[0].item, "calm")
    assert.equal(first, scope.readStatus())

    // Streaming draft on a sibling branch does NOT alter committed `path().at(-1)` portraits!
    registry.set(draft, { parent: null, input: { text: "新分支" }, text: "正在生成草稿……" })
    flush()
    assert.equal(scope.readReader(), first)

    // Turn 2 commits with unchanged `(ferryman, calm)` -> exact same reference `=== first` (zero flicker!).
    apply({ kind: "change", node: n1Same, head: NodeId.make(2) })
    flush()
    assert.equal(scope.readReader(), first)
    assert.equal(scope.readReader()[0], first[0])

    // Turn 3 commits with high tide + passenger -> updates both consumers identically.
    apply({ kind: "change", node: n2High, head: NodeId.make(3) })
    flush()
    const high = scope.readReader()
    assert.equal(high.length, 2)
    assert.equal(high[0].item, "high_tide")
    assert.equal(high[1].item, "aboard_night")
    assert.equal(high, scope.readStatus())

    // Checkout to rainy sibling branch -> updates to `rain_cape`.
    apply({ kind: "change", node: rainySibling, head: NodeId.make(4) })
    flush()
    assert.equal(scope.readReader().length, 1)
    assert.equal(scope.readReader()[0].item, "rain_cape")

    // Ancestor `setField` broadcasts `updated` nodes on active path -> updates reactively!
    apply({ kind: "change", head: NodeId.make(3) })
    flush()
    assert.equal(scope.readReader().length, 2)
    const invalidatedN2 = {
      ...n2High,
      media: { portraits: [{ id: "ferryman", catalog: "ferryman", item: "calm" }] },
    }
    apply({ kind: "change", node: n0, updated: [invalidatedN2], head: NodeId.make(3) })
    flush()
    assert.equal(scope.readReader().length, 1)
    assert.equal(scope.readReader()[0].item, "calm")

    // Browsing another card while story 10 (`ferry`) stays open in background: the covered reader keeps its own
    // story's portraits, the same array, and never reads the other card's media.
    const kept = scope.readReader()
    registry.set(card, { ...view, id: CardId.make("other_card"), media: { portraits: [] } })
    flush()
    assert.equal(scope.readReader(), kept)
    // the story moves to another card: nothing of `ferry` is drawn
    registry.set(stories, { current: StoryId.make(20), stories: [storyRow(10, "ferry"), storyRow(20, "other")] })
    flush()
    assert.deepEqual(scope.readReader(), [])

    scope.dispose()

    // `hasReadings(view)` gate: false with no visible fields/world/portraits, true when portraits are declared.
    assert.equal(hasReadings(null), false)
    assert.equal(hasReadings(undefined), false)
    assert.equal(hasReadings(view), true)
    const bareView = {
      ...view,
      rules: { fields: [{ path: "secret", type: "int" as const, initial: 0, hidden: true }], actions: [] },
      layer: { ...view.layer, products: view.layer.products.filter((p) => p.role !== "world") },
      media: undefined,
    }
    assert.equal(hasReadings(bareView), false)
    assert.equal(
      hasReadings({
        ...bareView,
        media: { portraits: [{ catalog: "ferryman", label: "船夫" }] },
      }),
      true,
    )

    // Late `record` / `demand` illustration amendment keeps block text memos untouched (selection stability).
    const sketchView = {
      ...view,
      media: { ...view.media, illustrations: [{ product: "ferry_cg" }, { product: "player_custom_sketch" }] },
      layer: { ...view.layer, products: [...view.layer.products, { ...customSketch, from: "card" as const }] },
    }
    const pendingTurn = {
      ...timelineNode(20, 1, "第一段渡口晚风。\n\n第二段芦苇摇晃。"),
      settlementStatus: "pending" as const,
    }
    registry.set(card, sketchView)
    registry.set(stories, { current: StoryId.make(10), stories: [storyRow(10, "ferry")] })
    registry.set(log, L.of({ nodes: [n0, pendingTurn], head: NodeId.make(20) }))
    flush()

    let blockParses = 0
    const proseScope = createRoot((dispose) => {
      const nodeMemo = createMemo(() => path().at(-1)!)
      const bs = createMemo(() => blocks(prose(nodeMemo())), {
        equals: (a, b) => a.length === b.length && a.every((s, idx) => s === b[idx]),
      })
      const parsedBlocks = createMemo(() =>
        bs().map((b) => {
          blockParses++
          return b
        }),
      )
      const buckets = createMemo(() => resolveNodeIllustrations(nodeMemo(), sketchView, bs().length))
      return { dispose, readBlocks: () => parsedBlocks(), readBuckets: () => buckets() }
    })
    flush()
    assert.deepEqual(proseScope.readBlocks(), ["第一段渡口晚风。", "第二段芦苇摇晃。"])
    assert.equal(blockParses, 2)
    assert.equal(proseScope.readBuckets().size, 0)

    // `settleRecord` amends node 20 with chronicle illustration; block text memo does NOT re-run!
    apply({
      kind: "change",
      node: {
        ...pendingTurn,
        settlementStatus: "committed",
        media: {
          illustrations: [{ productId: "ferry_cg", catalog: "crossings", id: "misty_pier", afterParagraph: 1 }],
        },
      },
      head: NodeId.make(20),
    })
    flush()
    assert.equal(blockParses, 2)
    assert.equal(proseScope.readBuckets().get(1)?.[0]?.id, "misty_pier")
    assert.equal(proseScope.readBuckets().get(1)?.[0]?.theaterProductId, undefined)

    // Subsequent `demand` amends node 20 with custom theater illustration; block text memo STILL does NOT re-run!
    apply({
      kind: "change",
      node: {
        ...pendingTurn,
        settlementStatus: "committed",
        media: {
          illustrations: [
            { productId: "ferry_cg", catalog: "crossings", id: "misty_pier", afterParagraph: 1 },
            { productId: "player_custom_sketch", catalog: "crossings", id: "night_crossing", afterParagraph: 2 },
          ],
        },
        theater: { player_custom_sketch: [{ afterParagraph: 2, id: "night_crossing" }] },
      },
      head: NodeId.make(20),
    })
    flush()
    assert.equal(blockParses, 2)
    assert.equal(proseScope.readBuckets().get(2)?.[0]?.theaterProductId, "player_custom_sketch")

    proseScope.dispose()
  }

  const { artifact } = await captureArtifact(runScenario, { scenario: "active-portraits-stability" })
  expectNoDiagnostics(artifact, { allow: [...CLOCKED] })
})
