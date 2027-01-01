// The sandbox's media: a card's bundle files reach the srcdoc view as absolute URLs on the page's own address (the
// opaque sandbox has no base), remote https catalogs unchanged.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { media as mediaCard } from "../../runtime/test/cards/media.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { assetsOf, mediaShelf } from "./media-fixtures.ts"

test("bundle media reach the sandbox snapshot as absolute URLs on the page's href, https as is", async () => {
  // `decode-named-character-reference`'s browser condition creates a detached `<i>` at module init.
  ;(globalThis as { document?: unknown }).document ??= {
    documentElement: { lang: "", dataset: { theme: "light" } },
    activeElement: null,
    querySelectorAll: () => [],
    createElement: () => ({ innerHTML: "", textContent: "" }),
  }
  const [{ cardView }, { toAbsoluteMediaUrl, buildNodeSnapshot, enlarged }, { timelineNode }] = await Promise.all([
    import("@effect-tavern/runtime/src/session.ts"),
    import("../src/frontend/snapshot.ts"),
    import("./fixtures.ts"),
  ])
  const had = Object.getOwnPropertyDescriptor(globalThis, "window")
  // the app's WebView, set once the modules stand: an opaque origin ("null"), the page at mygo://localhost
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { href: "mygo://localhost/reader", origin: "null" } },
  })
  try {
    assert.equal(toAbsoluteMediaUrl("/__media/ab.webp"), "mygo://localhost/__media/ab.webp")
    assert.equal(toAbsoluteMediaUrl("https://media.example.org/a.webp"), "https://media.example.org/a.webp")
    assert.equal(toAbsoluteMediaUrl(undefined), undefined)

    const { meta, ...proj } = cardView(mediaCard)
    const assets = assetsOf(mediaCard.catalogs)
    const card = { ...meta, ...proj, ...mediaShelf, assets }
    const node = {
      ...timelineNode(1, 0, "正文。"),
      media: { portraits: [{ id: "figure", catalog: "figure", item: "figure_base" }] },
    }
    const snapshot = buildNodeSnapshot({
      view: { id: "hud", html: "<div></div>" } as ViewSpec,
      card,
      node,
      latest: true,
      interactive: false,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
    })
    const src = Object.values(snapshot.media.portraits)[0]?.src
    assert.equal(
      src,
      `mygo://localhost${assets["figure/base.webp"]}`,
      "figure portrait reaches the sandbox from the bundle",
    )

    assert.equal(enlarged(snapshot, "figure", "figure_base")?.src, src, "a catalog's item is enlarged")
    assert.equal(enlarged(snapshot, "figure", "missing"), undefined, "unknown catalog item returns undefined")
  } finally {
    if (had) Object.defineProperty(globalThis, "window", had)
    else delete (globalThis as { window?: unknown }).window
  }
})
