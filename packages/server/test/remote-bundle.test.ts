import { test } from "vite-plus/test"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
// Cards that carry their own files, read over https and from card libraries: a .zip link is the card with its files, a
// text link carries none; a library's text card has its files beside it on the host, under its directory and the
// library, fetched with the library's query; a .zip entry and a local folder's card read the same.
import { BundleError, packCardZip } from "@effect-tavern/runtime/src/bundle.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { BUNDLE_UPLOAD_BYTES, CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { printCard } from "@effect-tavern/runtime/support/author.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open } from "../src/data.ts"
import { depot } from "../src/depot.ts"
import { fsLocalDepot } from "../src/read-source-dir.ts"
import { bytesSource, httpsDirSource } from "../src/read-source-https.ts"
import { Refused } from "../src/shelf.ts"
import { tavern } from "../src/tavern.ts"

const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4)
const pic = (variants = ["a.png"]): Card => ({
  ...chat,
  id: CardId.make("pic"),
  title: "画",
  catalogs: [{ id: "portraits", kind: "image", baseUrl: "portraits", items: [{ id: "a", variants }] }],
})
const zip = packCardZip({ cardText: printCard(pic()), assets: [["portraits/a.png", png]] })
const index = (file = "cards/pic/card.yaml") =>
  JSON.stringify({ name: "有图的卡库", entries: [{ id: "pic", title: "画", file }] })

const refused =
  (code: Refused["code"], also: (e: Refused) => boolean = () => true) =>
  (e: unknown) =>
    e instanceof Refused && e.code === code && also(e)
const said =
  (...paths: string[]) =>
  (e: Refused) =>
    paths.every((p) => (e.diagnostics ?? []).some((d) => d.message.includes(p)))

/** A host: what each path answers, and every URL asked. */
const host = (files: Record<string, Uint8Array | string | Response>) => {
  const asked: string[] = []
  const fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input)
    asked.push(url)
    const body = files[new URL(url).pathname]
    if (body instanceof Response) return body
    return body === undefined ? new Response("no", { status: 404 }) : new Response(body as BodyInit)
  }) as typeof globalThis.fetch
  return { asked, fetch }
}
const fresh = (fetch: typeof globalThis.fetch) => tavern({ data: open(":memory:"), fetch, localDepot: fsLocalDepot })
const mediaOf = (t: ReturnType<typeof fresh>) => t.lib.cards.media(CardId.make("pic")).map((m) => [m.path, m.ext])

test("a link: a .zip brings its files, a text card naming files is refused, a body past the ceiling is too large", async () => {
  const { fetch } = host({
    "/pic.zip": zip,
    "/pic.yaml": printCard(pic()),
    "/huge.zip": new Response("PK", { headers: { "content-length": String(BUNDLE_UPLOAD_BYTES + 1) } }),
  })
  const t = fresh(fetch)
  assert.deepEqual((await t.lib.importLink("https://cards.example/pic.zip")).origin, {
    via: "link",
    url: "https://cards.example/pic.zip",
  })
  assert.deepEqual(mediaOf(t), [["portraits/a.png", "png"]])
  await assert.rejects(
    t.lib.importLink("https://cards.example/pic.yaml", { replace: true }),
    refused("card-invalid", (e) => (e.diagnostics ?? []).some((d) => d.rule === "bundle-no-assets")),
  )
  await assert.rejects(
    t.lib.importLink("https://cards.example/huge.zip"),
    refused("too-large", (e) => e.status === 413),
  )
  await assert.rejects(t.lib.importLink("https://cards.example/none.zip"), refused("link-unreadable"))
})

test("bytes: a card's text within the card ceiling and UTF-8, else no card", async () => {
  await assert.rejects(
    bytesSource(new Uint8Array(CARD_BYTES + 1), "big.yaml").readCardText(),
    (e: unknown) => e instanceof BundleError && e.reason === "too-large",
  )
  await assert.rejects(
    bytesSource(Uint8Array.of(0xff, 0xfe, 0x00), "x.bin").readCardText(),
    (e: unknown) => e instanceof BundleError && e.reason === "no-card",
  )
  assert.equal((await bytesSource(new TextEncoder().encode("id: x"), "x.yaml").readCardText()).text, "id: x")
})

test("a remote library: files beside the card, with the library's query; a .zip entry; missing files named", async () => {
  const { asked, fetch } = host({
    "/lib/index.json": index(),
    "/lib/cards/pic/card.yaml": printCard(pic()),
    "/lib/cards/pic/portraits/a.png": png,
    "/zlib/index.json": index("zips/pic.zip"),
    "/zlib/zips/pic.zip": zip,
  })
  const t = fresh(fetch)
  const lib = await t.lib.depots.add("https://cards.example/lib/?ref=main")
  asked.length = 0
  await t.lib.depots.pull(lib.id, CardId.make("pic"))
  assert.deepEqual(mediaOf(t), [["portraits/a.png", "png"]])
  assert.deepEqual(asked.slice(1), [
    "https://cards.example/lib/cards/pic/card.yaml?ref=main",
    "https://cards.example/lib/cards/pic/portraits/a.png?ref=main",
  ])

  // the same card as a .zip entry
  const zipped = fresh(fetch)
  await zipped.lib.depots.pull((await zipped.lib.depots.add("https://cards.example/zlib/")).id, CardId.make("pic"))
  assert.deepEqual(mediaOf(zipped), [["portraits/a.png", "png"]])

  // a card naming files its host does not have: refused, every one named
  const { fetch: bare } = host({
    "/lib/index.json": index(),
    "/lib/cards/pic/card.yaml": printCard(pic(["a.png", "b.png"])),
  })
  const t2 = fresh(bare)
  const lib2 = await t2.lib.depots.add("https://cards.example/lib/")
  await assert.rejects(
    t2.lib.depots.pull(lib2.id, CardId.make("pic")),
    refused("card-invalid", said("portraits/a.png", "portraits/b.png")),
  )
  assert.ok(!t2.lib.cards.has("pic"))

  // a host that fails otherwise is unreadable, not a missing file
  const { fetch: failing } = host({
    "/lib/index.json": index(),
    "/lib/cards/pic/card.yaml": printCard(pic()),
    "/lib/cards/pic/portraits/a.png": new Response("down", { status: 500 }),
  })
  const t3 = fresh(failing)
  const lib3 = await t3.lib.depots.add("https://cards.example/lib/")
  await assert.rejects(t3.lib.depots.pull(lib3.id, CardId.make("pic")), refused("depot-unreadable"))
})

test("a text card's files never leave its directory or the library", async () => {
  const { asked, fetch } = host({ "/lib/a.png": png, "/a.png": png })
  const read = (url: URL, maxBytes: number) =>
    fetch(url).then(async (r) => {
      const bytes = new Uint8Array(await r.arrayBuffer())
      assert.ok(bytes.byteLength <= maxBytes)
      return bytes
    })
  const inLib = httpsDirSource({
    cardUrl: "https://cards.example/lib/cards/card.yaml",
    text: "",
    root: "https://cards.example/lib/",
    read,
  })
  for (const path of ["../a.png", "../../a.png", "/a.png", "a/../../a.png"])
    await assert.rejects(
      inLib.readAsset(path),
      (e: unknown) => e instanceof BundleError && e.reason === "missing-asset",
      path,
    )
  // a card above the library's root reads nothing outside it
  const above = httpsDirSource({
    cardUrl: "https://cards.example/card.yaml",
    text: "",
    root: "https://cards.example/lib/",
    read,
  })
  await assert.rejects(above.readAsset("a.png"), /leaves the card's directory/)
  assert.deepEqual(asked, [])
})

test("a local library's card reads its folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "depot-bundle-"))
  try {
    mkdirSync(join(dir, "cards/pic/portraits"), { recursive: true })
    mkdirSync(join(dir, "zips"))
    writeFileSync(join(dir, "index.json"), index())
    writeFileSync(join(dir, "cards/pic/card.yaml"), printCard(pic()))
    writeFileSync(join(dir, "cards/pic/portraits/a.png"), png)
    writeFileSync(join(dir, "zips/pic.zip"), zip)
    const t = fresh(host({}).fetch)
    await t.lib.depots.pull((await t.lib.depots.add(dir, { dirs: true })).id, CardId.make("pic"))
    assert.deepEqual(mediaOf(t), [["portraits/a.png", "png"]])
    // the same card as a .zip entry
    writeFileSync(join(dir, "index.json"), index("zips/pic.zip"))
    await t.lib.depots.pull((await t.lib.depots.add(dir, { dirs: true })).id, CardId.make("pic"), { replace: true })
    assert.deepEqual(mediaOf(t), [["portraits/a.png", "png"]])
    const d = depot(dir, { local: fsLocalDepot })
    assert.equal((await d.source((await d.index()).entries[0])).kind, "zip")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
