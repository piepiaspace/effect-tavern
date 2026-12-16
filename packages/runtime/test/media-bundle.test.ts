import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import {
  bundleAssetEntries,
  bundleAssetPaths,
  checkMediaBytes,
  classifyCatalogBase,
  joinBundlePath,
  mediaExtOf,
  mediaFileError,
  resolveCatalogUrl,
} from "../src/media.ts"
import type { Catalog } from "../src/theater.ts"

test("classifyCatalogBase: https is remote, a relative dir or none is the bundle, the rest is refused", () => {
  assert.deepEqual(classifyCatalogBase(undefined), { kind: "bundle", dir: "" })
  assert.deepEqual(classifyCatalogBase("portraits/ferryman"), { kind: "bundle", dir: "portraits/ferryman" })
  assert.deepEqual(classifyCatalogBase("portraits/ferryman/"), { kind: "bundle", dir: "portraits/ferryman" })
  assert.deepEqual(classifyCatalogBase("https://cdn.example/x"), { kind: "remote", baseUrl: "https://cdn.example/x" })
  // NFD in YAML meets NFC on disk
  assert.deepEqual(classifyCatalogBase("cafe\u0301"), { kind: "bundle", dir: "caf\u00e9" })
  for (const bad of [
    "",
    " art",
    "art ",
    "/abs",
    "http://x.example/a",
    "file:///tmp",
    "data:image/png;base64,AA",
    "blob:x",
    "tavern:x",
    "a/../b",
    "./a",
    "a//b",
    "a\\b",
    "https://user@x.example/a",
    "//",
  ])
    assert.equal(classifyCatalogBase(bad).kind, "invalid", bad)
})

test("bundleAssetPaths: every bundle variant once, normalized and sorted; remote and malformed name none", () => {
  const catalogs: Catalog[] = [
    {
      id: "a",
      baseUrl: "p",
      items: [
        { id: "x", variants: ["2.webp", "1.webp"] },
        { id: "y", variants: ["1.webp"] },
      ],
    },
    { id: "b", items: [{ id: "x", variants: ["bg.png", "../x.png"] }] },
    { id: "c", baseUrl: "https://cdn.example/c", items: [{ id: "x", variants: ["remote.png"] }] },
    { id: "d", items: [{ id: "x" }] },
    { id: "e", baseUrl: "fonts", items: [{ id: "x", variants: ["Se\u0301rif.woff2"] }] },
  ]
  assert.deepEqual(bundleAssetPaths(catalogs), ["bg.png", "fonts/S\u00e9rif.woff2", "p/1.webp", "p/2.webp"])
  assert.equal(joinBundlePath("", "a.png"), "a.png")
})

test("checkMediaBytes: extension and first bytes must agree; svg and html never pass", () => {
  const b = (...xs: (number | string)[]) =>
    new Uint8Array(xs.flatMap((x) => (typeof x === "string" ? x.split("").map((c) => c.charCodeAt(0)) : [x])))
  const ftyp = (major: string, ...compat: string[]) => {
    const size = 16 + compat.length * 4
    return b(0, 0, 0, size, "ftyp", major, 0, 0, 0, 0, ...compat)
  }
  const ok: [string, Uint8Array][] = [
    ["a.png", b(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a)],
    ["a.JPEG", b(0xff, 0xd8, 0xff, 0xe0)],
    ["a.webp", b("RIFF", 0, 0, 0, 0, "WEBP")],
    ["a.gif", b("GIF89a")],
    ["a.avif", ftyp("mif1", "avif")],
    ["a.mp3", b("ID3", 4)],
    ["b.mp3", b(0xff, 0xfb, 0x90)],
    ["a.ogg", b("OggS")],
    ["a.opus", b("OggS")],
    ["a.m4a", ftyp("M4A ")],
    ["a.wav", b("RIFF", 0, 0, 0, 0, "WAVE")],
    ["a.flac", b("fLaC")],
    ["a.mp4", ftyp("isom", "mp42")],
    ["a.webm", b(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, "webm")],
    ["a.woff2", b("wOF2")],
    ["a.woff", b("wOFF")],
    ["a.ttf", b(0, 1, 0, 0)],
    ["a.otf", b("OTTO")],
  ]
  for (const [path, bytes] of ok) assert.ok(!("error" in checkMediaBytes(path, bytes)), path)
  assert.deepEqual(checkMediaBytes("x/a.JPEG", b(0xff, 0xd8, 0xff)), { ext: "jpg", kind: "image", mime: "image/jpeg" })
  const bad: [string, Uint8Array][] = [
    ["evil.png", b("<html><script>")],
    ["evil.svg", b("<svg xmlns='http://www.w3.org/2000/svg'>")],
    ["a.mp4", ftyp("avif")],
    ["a.avif", ftyp("isom")],
    ["a.webm", b(0x1a, 0x45, 0xdf, 0xa3, "matroska")],
    ["a.webp", b("RIFF", 0, 0, 0, 0, "WAVE")],
    ["noext", b(0x89, "PNG")],
    ["a.psd", b("8BPS")],
    ["a.png", b()],
    // ftyp box size and brand guards: stray ASCII or unknown brands never pass
    ["a.mp4", b("<!--ftyp-->0123456789")],
    ["a.m4a", b("<!--ftyp-->0123456789")],
    ["a.mp4", b(0, 0, 0, 17, "ftyp", "isom", 0, 0, 0, 0, 0)], // not 4-byte aligned
    ["a.mp4", b(0, 0, 0, 32, "ftyp", "isom", 0, 0, 0, 0)], // box size > buffer length
    ["a.mp4", ftyp("xxxx")], // unknown brand
  ]
  for (const [path, bytes] of bad) assert.ok("error" in checkMediaBytes(path, bytes), path)
  assert.equal(mediaExtOf("dir.png/file"), undefined)
  assert.ok(mediaFileError(" calm.webp") !== undefined)
  assert.ok(mediaFileError("calm.webp ") !== undefined)
  // bundleAssetEntries infers expected MediaKind from host bindings when cat.kind is omitted
  const entries = bundleAssetEntries({
    catalogs: [{ id: "faces", baseUrl: "faces", items: [{ id: "a", variants: ["a.png"] }] }],
    media: { portraits: [{ catalog: "faces" }] },
  })
  assert.deepEqual(entries, [{ path: "faces/a.png", expectedKinds: ["image"] }])
})

test("resolveCatalogUrl: remote joins its base, a bundle variant is looked up in the card's assets", () => {
  const catalogs: Catalog[] = [
    { id: "r", baseUrl: "https://cdn.example/r", items: [{ id: "x", variants: ["a b.png"] }] },
    { id: "l", baseUrl: "faces", items: [{ id: "x", variants: ["cafe\u0301.webp"] }] },
    { id: "root", items: [{ id: "x", variants: ["bg.png"] }] },
  ]
  const t = (catalog: string) => ({ kind: "portrait", slot: "s", catalog, item: "x" }) as const
  const assets = { "faces/caf\u00e9.webp": "/__media/aa.webp", "bg.png": "/__media/bb.png" }
  assert.equal(resolveCatalogUrl(catalogs, t("r")), "https://cdn.example/r/a%20b.png")
  assert.equal(resolveCatalogUrl(catalogs, t("l"), assets), "/__media/aa.webp")
  assert.equal(resolveCatalogUrl(catalogs, t("root"), assets), "/__media/bb.png")
  assert.equal(resolveCatalogUrl(catalogs, t("l")), undefined)
  assert.equal(resolveCatalogUrl(catalogs, t("missing"), assets), undefined)
})
