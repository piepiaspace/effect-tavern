import { test } from "vite-plus/test"
import { ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// Unit & Solid 2.0 reactive tests for client media projections (`packages/client/src/media.ts`):
// HTTPS URL resolution/encoding/errors, fixed SHA-256 variant vectors, 1-indexed paragraph bucketing,
// custom-ID theater attribution & `countEffectiveIllustrations`, portrait resolution + `activePortraits()`,
// and gallery reveal/mask/branch/ebb/headContext/other-card rules on the media card.
import assert from "node:assert/strict"
import { assetsOf, customSketch, mediaShelf, storyRow } from "./media-fixtures.ts"
import { media as mediaCard } from "../../runtime/test/cards/media.ts"

test("media URLs, variants, theaters, portraits and the gallery", async () => {
  const { projectNodeMedia } = await import("@effect-tavern/runtime/src/media.ts")
  const { cardView } = await import("@effect-tavern/runtime/src/session.ts")
  const {
    condReadsEvent,
    galleryReadsEvent,
    hashMediaTuple,
    mediaBaseUrlError,
    mediaFileError,
    pickBgmVariant,
    pickIllustrationVariant,
    pickPortraitVariant,
    resolveCatalogUrl,
    resolveGallery,
    resolveMediaUrl,
    resolvePortraits,
    safeCatalogUrl,
    safeMediaUrl,
  } = await import("../src/media.ts")
  const { countEffectiveIllustrations, illustrationTheaterIds, resolveNodeIllustrations } =
    await import("../src/illustrations.ts")
  const { activeStoryMatchesCard } = await import("../src/card-view.ts")
  const { demandable, hasReadings } = await import("../src/record.ts")
  const { timelineNode } = await import("./fixtures.ts")
  // ───────── 1. HTTPS URL resolution, percent-encoding, and strict error handling ─────────
  assert.equal(
    resolveMediaUrl("https://media.tavern.example/media/scenes", "night-crossing-1.webp"),
    "https://media.tavern.example/media/scenes/night-crossing-1.webp",
  )
  assert.equal(
    resolveMediaUrl("https://media.tavern.example/media/scenes/", "night-crossing-1.webp"),
    "https://media.tavern.example/media/scenes/night-crossing-1.webp",
  )
  assert.equal(
    resolveMediaUrl("https://media.tavern.example:8443/sub", "船夫/夜航 #1?50%.webp"),
    "https://media.tavern.example:8443/sub/%E8%88%B9%E5%A4%AB/%E5%A4%9C%E8%88%AA%20%231%3F50%25.webp",
  )
  for (const badBase of [
    "",
    "   ",
    " https://media.tavern.example/ferry",
    "https://media.tavern.example/ferry ",
    "http://media.tavern.example/ferry",
    "data:image/png;base64,AAAA",
    "blob:https://media.tavern.example/id",
    "file:///tmp/ferry",
    "/media/scenes",
    "https://user:pass@media.tavern.example/ferry",
    "https://user@media.tavern.example/ferry",
    "https://media.tavern.example/ferry?token=1",
    "https://media.tavern.example/ferry#frag",
    "https://media.tavern.example\\ferry",
    "https://media.tavern.example/ferry/../x",
    "https://media.tavern.example//ferry",
    "https://media.tavern.example/ferry\u0000",
  ]) {
    assert.ok(mediaBaseUrlError(badBase) !== undefined, `expected baseUrl error for ${JSON.stringify(badBase)}`)
    assert.throws(() => resolveMediaUrl(badBase, "calm-1.webp"))
    assert.equal(safeMediaUrl(badBase, "calm-1.webp"), undefined)
  }
  for (const badFile of [
    "",
    "   ",
    "/leading.webp",
    "trailing/",
    "double//slash.webp",
    "back\\slash.webp",
    ".",
    "..",
    "./figure_base.webp",
    "../figure_base.webp",
    "dir/../figure_base.webp",
    "https://evil.example/x.webp",
    "data:image/webp;base64,AA",
    "javascript:alert(1)",
    "bad\nfile.webp",
  ]) {
    assert.ok(mediaFileError(badFile) !== undefined, `expected file error for ${JSON.stringify(badFile)}`)
    assert.throws(() => resolveMediaUrl("https://media.tavern.example/ferry", badFile))
    assert.equal(safeMediaUrl("https://media.tavern.example/ferry", badFile), undefined)
  }
  assert.equal(safeMediaUrl(undefined, "calm.webp"), undefined)
  assert.equal(safeMediaUrl("https://media.tavern.example/ferry", undefined), undefined)
  assert.equal(
    safeCatalogUrl(
      [{ id: "bad", kind: "image", baseUrl: "http://insecure.example/x", items: [{ id: "a", variants: ["1.webp"] }] }],
      { kind: "illustration", nodeId: 1, catalog: "bad", item: "a" },
    ),
    undefined,
  )
  // ───────── 2. Fixed SHA-256 deterministic variant vectors ─────────
  assert.equal(hashMediaTuple(["illustration", "7", "crossings", "night_crossing", "0"]), 3597322156)
  assert.equal(hashMediaTuple(["illustration", "7", "crossings", "night_crossing", "1"]), 2786886661)
  assert.equal(hashMediaTuple(["portrait", "ferryman", "ferryman", "calm"]), 3512167767)
  assert.equal(hashMediaTuple(["bgm", "3", "ferry_bgm", "night_rain"]), 3025514929)
  assert.notEqual(hashMediaTuple(["portrait", "ab", "c", "d"]), hashMediaTuple(["portrait", "a", "bc", "d"]))
  assert.notEqual(hashMediaTuple(["illustration", "1", "c", "i"]), hashMediaTuple(["bgm", "1", "c", "i"]))
  assert.equal(
    pickIllustrationVariant(four, { nodeId: 7, catalog: "crossings", item: "night_crossing", occurrence: 0 }),
    four[3597322156 % 4],
  )
  assert.equal(
    pickIllustrationVariant(four, { nodeId: 7, catalog: "crossings", item: "night_crossing", occurrence: 1 }),
    four[2786886661 % 4],
  )
  assert.equal(pickPortraitVariant(four, { slot: "ferryman", catalog: "ferryman", item: "calm" }), four[3512167767 % 4])
  assert.equal(pickBgmVariant(four, { nodeId: 3, catalog: "ferry_bgm", item: "night_rain" }), four[3025514929 % 4])
  // ───────── The media card (runtime test/cards/media.ts) as the shelf projects it ─────────
  const { meta: mediaMeta, ...mediaProjection } = cardView(mediaCard)
  // its catalogs live in its bundle: the server's view maps each file to its pool URL
  const mediaAssets = assetsOf(mediaCard.catalogs)
  const bundleUrl = (path: string) => {
    const url = mediaAssets[path]
    assert.ok(url, `the bundle has ${path}`)
    return url
  }
  const makeFullView = (over: Partial<CardView> = {}): CardView => {
    return {
      ...mediaMeta,
      ...mediaProjection,
      ...mediaShelf,
      assets: mediaAssets,
      ...over,
    }
  }
  // ───────── 3. Paragraph bucketing, Markdown block counting, & occurrence tracking ─────────
  function testParagraphBucketing() {
    const complexProse = ["第一段晚霞。\n第二段芦苇。", "- 甲\n- 乙", "```\na\n\nb\n```"].join("\n\n")
    const viewWithFourVariants = makeFullView({
      catalogs: [
        {
          id: "scenes",
          kind: "image",
          baseUrl: "https://media.tavern.example/media/scenes",
          items: [
            { id: "scene_high", label: "场景·高水位", variants: ["n0.webp", "n1.webp", "n2.webp", "n3.webp"] },
            { id: "unlabeled_cg", variants: ["u0.webp"] },
          ],
        },
      ],
    })

    const n7 = {
      ...timelineNode(7, 1, complexProse),
      media: {
        illustrations: [
          { theaterId: "scene_cg", catalog: "scenes", id: "scene_high", afterParagraph: 0 },
          { theaterId: "scene_cg", catalog: "scenes", id: "scene_high", afterParagraph: 2 },
          { theaterId: "scene_cg", catalog: "scenes", id: "unlabeled_cg", afterParagraph: 2 },
          { theaterId: "scene_cg", catalog: "scenes", id: "unlabeled_cg", afterParagraph: 5 },
          { theaterId: "scene_cg", catalog: "scenes", id: "unlabeled_cg", afterParagraph: 1.5 },
          { theaterId: "scene_cg", catalog: "scenes", id: "unlabeled_cg", afterParagraph: -2 },
          { theaterId: "scene_cg", catalog: "scenes", id: "unlabeled_cg", afterParagraph: 4 },
        ],
      },
    }

    const byParagraph = resolveNodeIllustrations(n7, viewWithFourVariants)
    assert.deepEqual([...byParagraph.keys()], [2, 4])
    const p2 = byParagraph.get(2)!
    assert.equal(p2.length, 2)
    assert.deepEqual(p2[0], {
      catalog: "scenes",
      id: "scene_high",
      afterParagraph: 2,
      occurrence: 1,
      label: "场景·高水位",
      url: "https://media.tavern.example/media/scenes/n0.webp",
      theaterId: "scene_cg",
    })
    assert.deepEqual(p2[1], {
      catalog: "scenes",
      id: "unlabeled_cg",
      afterParagraph: 2,
      occurrence: 0,
      label: "unlabeled_cg",
      url: "https://media.tavern.example/media/scenes/u0.webp",
      theaterId: "scene_cg",
    })
    assert.equal(byParagraph.get(4)?.[0]?.occurrence, 4)
    assert.equal(resolveNodeIllustrations(null, viewWithFourVariants).size, 0)
    assert.equal(resolveNodeIllustrations(timelineNode(1, null, ""), viewWithFourVariants).size, 0)
  }
  testParagraphBucketing()
  // ───────── 4. Custom-ID theater attribution & `countEffectiveIllustrations` (zero name hardcoding) ─────────
  function testTheaterAttributionAndDeduplication() {
    const disabledTheater: Theater = {
      ...customSketch,
      id: ProductId.make("off_sketch"),
      on: false,
    }

    const mediaDecl = {
      ...mediaProjection.media,
      illustrations: [{ theater: "scene_cg" }, { theater: "player_custom_sketch" }, { theater: "off_sketch" }],
    }

    assert.deepEqual([...illustrationTheaterIds(mediaDecl)], ["scene_cg", "player_custom_sketch", "off_sketch"])
    assert.equal(illustrationTheaterIds(undefined).size, 0)

    const twoParaProse = "第一段江风。\n\n第二段夜潮。"

    assert.equal(
      countEffectiveIllustrations(customSketch, { prose: twoParaProse, theater: {} }, mediaProjection.catalogs),
      0,
    )
    assert.equal(
      countEffectiveIllustrations(
        customSketch,
        { prose: twoParaProse, theater: { player_custom_sketch: [] } },
        mediaProjection.catalogs,
      ),
      0,
    )
    assert.equal(
      countEffectiveIllustrations(
        customSketch,
        { prose: twoParaProse, theater: { player_custom_sketch: [{ afterParagraph: 1, id: "no_such_cg" }] } },
        mediaProjection.catalogs,
      ),
      0,
    )
    assert.equal(
      countEffectiveIllustrations(
        customSketch,
        {
          prose: twoParaProse,
          theater: {
            player_custom_sketch: [
              { afterParagraph: 0, id: "scene_base" },
              { afterParagraph: 3, id: "scene_base" },
            ],
          },
        },
        mediaProjection.catalogs,
      ),
      0,
    )
    assert.equal(
      countEffectiveIllustrations(
        customSketch,
        {
          prose: twoParaProse,
          theater: {
            player_custom_sketch: [
              { afterParagraph: 1, id: "scene_base" },
              { afterParagraph: 9, id: "scene_high" },
            ],
          },
        },
        mediaProjection.catalogs,
      ),
      1,
    )

    const runtimeTheaters: Theater[] = [...(mediaCard.theaters ?? []), customSketch, disabledTheater]
    const layerTheaters: CardView["layer"]["theaters"] = [
      ...mediaProjection.layer.theaters,
      { ...customSketch, from: "card", mode: "manual" },
      { ...disabledTheater, from: "card", mode: "off" },
    ]
    const turnTheaters = {
      scene_cg: [{ afterParagraph: 1, id: "scene_high" }],
      player_custom_sketch: [{ afterParagraph: 1, id: "scene_high" }],
      off_sketch: [{ afterParagraph: 2, id: "scene_base" }],
    }
    const baseState = { 水位: 2, 天气: "晴", gate: { open: false } }
    const projected = projectNodeMedia({
      media: mediaDecl,
      theaters: runtimeTheaters,
      catalogs: mediaProjection.catalogs!,
      turnTheaters,
      state: baseState,
      events: [],
      context: () => ({ state: baseState, derived: {} }),
    })!

    const customView = makeFullView({
      media: mediaDecl,
      layer: { ...mediaProjection.layer, theaters: layerTheaters },
    })
    const nodeWithTheater = {
      ...timelineNode(12, 1, twoParaProse),
      media: projected,
      theater: {
        scene_cg: turnTheaters.scene_cg,
        player_custom_sketch: turnTheaters.player_custom_sketch,
        off_sketch: turnTheaters.off_sketch,
      },
    }
    const resolved = resolveNodeIllustrations(nodeWithTheater, customView)
    const p1 = resolved.get(1)!
    assert.equal(p1.length, 2)
    assert.equal(p1[0].theaterId, "scene_cg")
    assert.equal(p1[0].occurrence, 0)
    assert.equal(p1[1].theaterId, "player_custom_sketch")
    assert.equal(p1[1].occurrence, 1)
    assert.equal(resolved.get(2)?.[0]?.theaterId, undefined)
  }
  testTheaterAttributionAndDeduplication()
  // ───────── 5. Portrait resolution, `activeStoryMatchesCard`, & reactive `activePortraits()` ─────────
  function testPortraits() {
    const view = makeFullView()
    const highNode = {
      ...timelineNode(2, 1, "晚潮漫阶。"),
      media: { portraits: [{ id: "figure", catalog: "figure", item: "figure_high" }] },
    }
    const resolved = resolvePortraits(highNode, view)
    assert.equal(resolved.length, 1)
    assert.equal(resolved[0].id, "figure")
    assert.equal(resolved[0].slotLabel, "人像")
    assert.equal(resolved[0].itemLabel, "人像·高水位")
    assert.equal(resolved[0].label, "人像·高水位")
    assert.equal(resolved[0].url, bundleUrl("figure/high.webp"), "figure portrait resolves through the bundle")

    assert.equal(activeStoryMatchesCard("media", null), false)
    assert.equal(activeStoryMatchesCard("media", { current: null, stories: [storyRow(1, "media")] }), false)
    assert.equal(activeStoryMatchesCard("media", { current: StoryId.make(1), stories: [storyRow(1, "other")] }), false)
    assert.equal(activeStoryMatchesCard("media", { current: StoryId.make(1), stories: [storyRow(1, "media")] }), true)
    assert.equal(activeStoryMatchesCard(null, { current: StoryId.make(1), stories: [storyRow(1, "media")] }), false)
  }
  testPortraits()
  // ───────── 6. `condReadsEvent` & `resolveGallery` (reveal / mask / branch / ebb / headContext / other-card) ─────────
  function testGalleryRules() {
    assert.equal(condReadsEvent(undefined), false)
    assert.equal(condReadsEvent({ path: "水位", op: "gte", value: 2 }), false)
    assert.equal(
      condReadsEvent({
        all: [{ path: "水位", op: "gte", value: 2 }, { not: { any: [{ path: "天气", is: "雨" }] } }],
      }),
      false,
    )
    assert.equal(condReadsEvent({ event: "arrival" }), true)
    assert.equal(
      condReadsEvent({
        all: [{ path: "水位", op: "gte", value: 2 }, { not: { event: "departed" } }],
      }),
      true,
    )

    const view = makeFullView()
    assert.equal(galleryReadsEvent(view), false)

    const mixedCatalogs: Catalog[] = [
      ...mediaProjection.catalogs!,
      {
        id: "implicit_image",
        baseUrl: "https://media.tavern.example/ferry/implicit",
        items: [{ id: "sketch_1", label: "无类型声明图", when: { event: "docked" }, variants: ["s1.webp"] }],
      },
      {
        // a sound catalog: never a gallery's
        id: "tracks",
        kind: "audio",
        baseUrl: "audio",
        items: [{ id: "track_clear", variants: ["clear.mp3"] }],
      },
      {
        // no baseUrl: the bundle's root, shown like any bundle catalog; its file is not in the bundle, so no url
        id: "bundle_root",
        kind: "image",
        items: [{ id: "orphan", variants: ["o.webp"] }],
      },
    ]
    const mixedView = makeFullView({
      catalogs: mixedCatalogs,
      media: {
        ...mediaProjection.media,
        gallery: ["tracks", "missing_cat", "bundle_root", "scenes", "implicit_image", "scenes"],
      },
    })
    assert.equal(galleryReadsEvent(mixedView), true)
    const filteredGallery = resolveGallery(mixedView)
    assert.deepEqual(
      filteredGallery.catalogs.map((c) => c.id),
      ["bundle_root", "scenes", "implicit_image"],
    )
    assert.equal(filteredGallery.items.find((i) => i.id === "orphan")?.url, undefined)

    const staticGal = resolveGallery(view)
    assert.equal(staticGal.totalCount, 6)
    assert.equal(staticGal.unlockedCount, 2)
    assert.equal(staticGal.revealedCount, 2)
    assert.equal(staticGal.hasGated, true)
    for (const item of staticGal.items) {
      if (item.id === "scene_base" || item.id === "figure_base") {
        assert.equal(item.gated, false)
        assert.equal(item.unlocked, true)
        assert.equal(item.revealed, true)
        assert.equal(item.masked, false)
        assert.equal(item.url, bundleUrl(item.id === "figure_base" ? "figure/base.webp" : "scene/base.webp"))
      } else {
        assert.equal(item.gated, true)
        assert.equal(item.unlocked, false)
        assert.equal(item.revealed, false)
        assert.equal(item.masked, true)
        assert.equal(item.url, undefined, `masked item ${item.id} must not expose url`)
      }
    }

    const shownAll = resolveGallery(view, { showAll: true })
    assert.equal(shownAll.unlockedCount, 2)
    assert.equal(shownAll.revealedCount, 6)
    for (const item of shownAll.items) {
      assert.equal(item.masked, false)
      assert.ok(Object.values(mediaAssets).includes(item.url!), `${item.id} resolves through the bundle`)
    }

    const peekedOne = resolveGallery(view, { peekedKeys: new Set(["scenes\0scene_high"]) })
    assert.equal(peekedOne.unlockedCount, 2)
    assert.equal(peekedOne.revealedCount, 3)
    for (const item of peekedOne.items) {
      if (item.id === "scene_high") {
        assert.equal(item.unlocked, false)
        assert.equal(item.revealed, true)
        assert.equal(item.masked, false)
        assert.equal(item.url, bundleUrl("scene/high.webp"))
      } else if (item.gated) {
        assert.equal(item.masked, true)
        assert.equal(item.url, undefined)
      }
    }

    const twoParagraphs = "渡口。\n\n夜航。"
    const sunnyPath = [
      {
        id: 1,
        prose: twoParagraphs,
        media: { portraits: [{ id: "figure", catalog: "figure", item: "figure_base" }] },
      },
      {
        id: 2,
        prose: twoParagraphs,
        media: {
          illustrations: [{ theaterId: "scene_cg", catalog: "scenes", id: "scene_base", afterParagraph: 1 }],
          portraits: [{ id: "figure", catalog: "figure", item: "figure_high" }],
        },
      },
      {
        id: 7,
        prose: twoParagraphs,
        media: {
          illustrations: [{ theaterId: "scene_cg", catalog: "scenes", id: "scene_high", afterParagraph: 2 }],
          portraits: [{ id: "figure", catalog: "figure", item: "figure_high" }],
        },
      },
      {
        id: 8,
        prose: twoParagraphs,
        media: { portraits: [{ id: "figure", catalog: "figure", item: "figure_base" }] },
      },
    ]
    const sunnyEbbedCtx = {
      state: { 水位: 1, 天气: "晴", gate: { open: false } },
    }
    const sunnyGal = resolveGallery(view, {
      storyOpen: true,
      pathNodes: sunnyPath,
      headContext: sunnyEbbedCtx,
    })
    const byKey = (g: ReturnType<typeof resolveGallery>) => new Map(g.items.map((i) => [`${i.catalog}/${i.id}`, i]))
    const shortened = resolveGallery(view, {
      storyOpen: true,
      pathNodes: sunnyPath.map((n) => (n.id === 7 ? { ...n, prose: "渡口。" } : n)),
      headContext: sunnyEbbedCtx,
    })
    assert.equal(byKey(shortened).get("scenes/scene_high")?.masked, true)
    const sunnyMap = byKey(sunnyGal)
    assert.equal(sunnyGal.unlockedCount, 4)
    assert.equal(sunnyMap.get("scenes/scene_high")?.unlocked, true)
    assert.equal(
      sunnyMap.get("scenes/scene_high")?.url,
      resolveCatalogUrl(
        view.catalogs,
        { kind: "illustration", nodeId: 7, catalog: "scenes", item: "scene_high", occurrence: 0 },
        view.assets,
      ),
    )
    assert.equal(sunnyMap.get("figure/figure_high")?.unlocked, true)
    assert.equal(sunnyMap.get("scenes/scene_rain")?.masked, true)
    assert.equal(sunnyMap.get("scenes/scene_rain")?.url, undefined)
    assert.equal(sunnyMap.get("figure/figure_rain")?.masked, true)
    assert.equal(sunnyMap.get("figure/figure_rain")?.url, undefined)

    const rainyPath = [
      {
        id: 9,
        prose: twoParagraphs,
        media: { portraits: [{ id: "figure", catalog: "figure", item: "figure_rain" }] },
      },
      {
        id: 10,
        prose: twoParagraphs,
        media: {
          illustrations: [{ theaterId: "scene_cg", catalog: "scenes", id: "scene_rain", afterParagraph: 2 }],
          portraits: [{ id: "figure", catalog: "figure", item: "figure_rain" }],
        },
      },
    ]
    const rainyCtx = { state: { 水位: 1, 天气: "雨", gate: { open: false } } }
    const rainyGal = resolveGallery(view, {
      storyOpen: true,
      pathNodes: rainyPath,
      headContext: rainyCtx,
    })
    const rainyMap = byKey(rainyGal)
    assert.equal(rainyMap.get("scenes/scene_rain")?.unlocked, true)
    assert.equal(rainyMap.get("figure/figure_rain")?.unlocked, true)
    assert.equal(rainyMap.get("scenes/scene_high")?.masked, true)
    assert.equal(rainyMap.get("scenes/scene_high")?.url, undefined)
    assert.equal(rainyMap.get("figure/figure_high")?.masked, true)

    const rainyHighGal = resolveGallery(view, {
      storyOpen: true,
      pathNodes: [
        {
          id: 11,
          prose: twoParagraphs,
          media: { portraits: [{ id: "figure", catalog: "figure", item: "figure_high" }] },
        },
      ],
      headContext: { state: { 水位: 2, 天气: "雨", gate: { open: true } } },
    })
    assert.equal(rainyHighGal.unlockedCount, 6)

    const otherCardGal = resolveGallery(view, {
      storyOpen: false,
      pathNodes: sunnyPath,
      headContext: { state: { 水位: 3, 天气: "雨" } },
    })
    assert.equal(otherCardGal.unlockedCount, 2)
    assert.equal(byKey(otherCardGal).get("scenes/scene_high")?.masked, true)

    const eventGalClosed = resolveGallery(mixedView, {
      storyOpen: true,
      headContext: { state: {} },
      headEvents: [],
    })
    assert.equal(byKey(eventGalClosed).get("implicit_image/sketch_1")?.masked, true)

    const eventGalOpen = resolveGallery(mixedView, {
      storyOpen: true,
      headContext: { state: {} },
      headEvents: ["docked"],
    })
    assert.equal(byKey(eventGalOpen).get("implicit_image/sketch_1")?.unlocked, true)
    assert.equal(
      byKey(eventGalOpen).get("implicit_image/sketch_1")?.url,
      "https://media.tavern.example/ferry/implicit/s1.webp",
    )
  }
  testGalleryRules()
  // ───────── 7. `demandable` effective-row deduplication & `hasReadings` portrait gate ─────────
  function testDemandableEffectiveRows() {
    const fullView = makeFullView()
    assert.equal(hasReadings(null), false)
    assert.equal(hasReadings(undefined), false)
    assert.equal(hasReadings(fullView), true)
    const bareView = makeFullView({
      facets: { ...mediaMeta.facets, fields: false },
      state: {
        schema: { type: "object", properties: { secret: { type: "integer", "x-hidden": true } } },
        initial: { secret: 0 },
      },
      media: undefined,
    })
    assert.equal(hasReadings(bareView), false)
    assert.equal(hasReadings({ ...bareView, media: { portraits: [{ catalog: "figure", label: "人像" }] } }), true)

    const disabledSketch: Theater = {
      ...customSketch,
      id: ProductId.make("off_sketch"),
      label: "停用速写",
      on: false,
    }
    const diary: Theater = {
      id: ProductId.make("diary"),
      label: "船夫手记",
      trigger: "demand",
      on: true,
      text: "手记",
    }
    const optionsTheater: Theater = {
      id: ProductId.make("options"),
      label: "行动选项",
      surface: "composer",
      on: true,
      text: "选项",
      schema: { type: "array", items: { type: "string" } },
    }
    const allTheaters = [customSketch, disabledSketch, diary, optionsTheater]
    const mediaDecl = {
      ...mediaProjection.media,
      illustrations: [{ theater: "scene_cg" }, { theater: "player_custom_sketch" }, { theater: "off_sketch" }],
    }
    const twoParaProse = "第一段江风。\n\n第二段夜潮。"

    // Initial (`undefined`): custom illustration theater + ordinary theater are demandable; composer and off are excluded.
    assert.deepEqual(
      demandable({ theaters: allTheaters }, { prose: twoParaProse, theater: {} }, mediaDecl, mediaProjection.catalogs),
      [
        { value: "player_custom_sketch", label: "玩家自定速写" },
        { value: "diary", label: "船夫手记" },
      ],
    )

    // Ordinary theater leaves once answered (`""` or `"..."`), while empty `[]` illustration table stays demandable!
    assert.deepEqual(
      demandable(
        { theaters: allTheaters },
        { prose: twoParaProse, theater: { diary: "今夜潮急。", player_custom_sketch: [] } },
        mediaDecl,
        mediaProjection.catalogs,
      ),
      [{ value: "player_custom_sketch", label: "玩家自定速写" }],
    )

    // Out-of-range `afterParagraph` (`0` effective rows) stays in `Demand` menu!
    assert.deepEqual(
      demandable(
        { theaters: allTheaters },
        {
          prose: twoParaProse,
          theater: {
            diary: "今夜潮急。",
            player_custom_sketch: [{ afterParagraph: 5, id: "scene_base" }],
          },
        },
        mediaDecl,
        mediaProjection.catalogs,
      ),
      [{ value: "player_custom_sketch", label: "玩家自定速写" }],
    )

    // Once `>= 1` effective in-range row renders, the illustration theater leaves `Demand` (re-roll moves to `.illust` `<Die />`).
    assert.deepEqual(
      demandable(
        { theaters: allTheaters },
        {
          prose: twoParaProse,
          theater: {
            diary: "今夜潮急。",
            player_custom_sketch: [{ afterParagraph: 2, id: "scene_base" }],
          },
        },
        mediaDecl,
        mediaProjection.catalogs,
      ),
      [],
    )
  }
  testDemandableEffectiveRows()
})
import type { Catalog, Theater } from "@effect-tavern/runtime/src/theater.ts"

import type { CardView } from "@effect-tavern/runtime/src/library.ts"

const four = ["v0.webp", "v1.webp", "v2.webp", "v3.webp"] as const
