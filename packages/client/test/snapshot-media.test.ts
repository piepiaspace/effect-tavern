// The sandbox's media: a card's bundle files reach the srcdoc view as absolute URLs on the page's own address (the
// opaque sandbox has no base), remote https catalogs unchanged.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { assetsOf, ferryShelf } from "./media-fixtures.ts"

test("bundle media reach the sandbox snapshot as absolute URLs on the page's href, https as is", async () => {
  // `decode-named-character-reference`'s browser condition creates a detached `<i>` at module init.
  ;(globalThis as { document?: unknown }).document ??= {
    documentElement: { lang: "", dataset: { theme: "light" } },
    activeElement: null,
    querySelectorAll: () => [],
    createElement: () => ({ innerHTML: "", textContent: "" }),
  }
  const [
    { validateCard },
    { cardView },
    { parseCard },
    { toAbsoluteMediaUrl, buildNodeSnapshot, enlarged },
    { timelineNode },
  ] = await Promise.all([
    import("@effect-tavern/runtime/src/author.ts"),
    import("@effect-tavern/runtime/src/session.ts"),
    import("@effect-tavern/runtime/support/author.ts"),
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

    const ferry = validateCard(
      parseCard(readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")),
    ).card!
    const { meta, ...proj } = cardView(ferry)
    const assets = assetsOf(ferry.catalogs)
    const card = { ...meta, ...proj, ...ferryShelf, assets }
    const node = {
      ...timelineNode(1, 0, "渡口。"),
      media: { portraits: [{ id: "ferryman", catalog: "ferryman", item: "calm" }] },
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
      `mygo://localhost${assets["portraits/ferryman/calm.webp"]}`,
      "ferryman portrait reaches the sandbox from the bundle",
    )

    // what a view asks to see large: a catalog's item by its catalog, a made one by who made it, on any turn it was given
    const drawn = buildNodeSnapshot({
      view: { id: "hud", html: "<div></div>" } as ViewSpec,
      card,
      node: {
        ...node,
        media: {
          illustrations: [
            { itemId: "a1", agent: "companion:illustrator", hash: "ab", url: "/__media/ab.png", afterParagraph: 1 },
          ],
        },
      },
      latest: true,
      interactive: false,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
    })
    const address = "mygo://localhost/__media/ab.png"
    assert.equal(enlarged(drawn, "companion:illustrator", "a1")?.src, address)
    const later = { ...snapshot, history: [drawn.turn!] }
    assert.equal(enlarged(later, "companion:illustrator", "a1")?.src, address, "one of an earlier turn too")
    assert.equal(enlarged(later, "companion:voice", "a1"), undefined, "never another's by the same id")
    assert.equal(enlarged(snapshot, "ferryman", "calm")?.src, src, "a catalog's item as before")
  } finally {
    if (had) Object.defineProperty(globalThis, "window", had)
    else delete (globalThis as { window?: unknown }).window
  }
})
