// Card bundles: one card file plus the local media it names, read from pasted text or a .zip and written as a .zip.
// Browser-safe. The zip reader parses the central directory itself and inflates one entry at a time on demand, counting
// real output bytes, so a header that lies about sizes or a bomb is refused before it fills memory.
import { Inflate, zipSync, type Zippable } from "fflate"
import { Schema } from "effect"
import { CARD_BYTES } from "./library.ts"
import type { Diagnostic } from "./lint.ts"
import {
  bundleAssetEntries,
  bundlePathError,
  checkMediaBytes,
  normalizeBundlePath,
  type Media,
  type MediaExt,
} from "./media.ts"
import type { Catalog, MediaKind, Theater } from "./theater.ts"

export const bundleReasons = [
  "no-card",
  "ambiguous-card",
  "missing-asset",
  "too-large",
  "bad-zip",
  "no-assets",
] as const
export type BundleReason = (typeof bundleReasons)[number]

export class BundleError extends Schema.TaggedError<BundleError>()("tavern/BundleError", {
  reason: Schema.Literals(bundleReasons),
  message: Schema.String,
  path: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Number),
}) {
  readonly code = "bundle" as const
}

export interface CardManifestSource {
  readonly text: string
  /** The card file's path in its source, prefix included. */
  readonly entryPath: string
}

/** Where an install reads a card and the bundle files it names. `readAsset` takes a bundle path (NFC-normalized here). */
export interface ReadSource {
  readonly kind: "text" | "dir" | "zip" | "https"
  readCardText(): Promise<CardManifestSource>
  readAsset(path: string): Promise<Uint8Array>
}

export const CARD_FILES = ["card.yaml", "card.yml", "card.json"] as const

/** The card file among a bundle root's names: a conventional name first, else the one YAML file there is. */
export const pickCardFile = (names: readonly string[]): string => {
  const root = names.filter((n) => !n.includes("/"))
  const known = CARD_FILES.find((f) => root.includes(f))
  if (known) return known
  const yaml = root.filter((n) => /\.ya?ml$/i.test(n))
  if (yaml.length === 1) return yaml[0]
  throw yaml.length
    ? new BundleError({
        reason: "ambiguous-card",
        message: `Several YAML files could be the card: ${yaml.sort().join(", ")}`,
      })
    : new BundleError({
        reason: "no-card",
        message: `No card file (${CARD_FILES.join(", ")} or a single .yaml) at the root`,
      })
}

/** A pasted card: it carries no files, so any local asset it names cannot be installed from here. */
export const textSource = (text: string, entryPath = "card.yaml"): ReadSource => ({
  kind: "text",
  readCardText: async () => ({ text, entryPath }),
  readAsset: async (path) => {
    throw new BundleError({
      reason: "no-assets",
      message: `The card declares a local file ${path}; install it from a card folder or a .zip`,
      path,
    })
  },
})

export const isZip = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
const crcUpdate = (crc: number, bytes: Uint8Array): number => {
  let c = ~crc
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return ~c >>> 0
}

const badZip = (message: string, path?: string) =>
  new BundleError({ reason: "bad-zip", message, ...(path !== undefined && { path }) })

interface ZipEntry {
  readonly name: string // the raw name, decoded and NFC-normalized
  readonly method: 0 | 8
  readonly crc: number
  readonly compressed: number
  readonly size: number
  readonly local: number // local header offset
}

const EOCD = 0x06054b50
const ZIP64_LOCATOR = 0x07064b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
const MAX_ENTRIES = 0xffff
/** Inflate input fed this much at a time: DEFLATE expands at most ~1032x, so one push yields at most ~4 MiB. */
const INFLATE_CHUNK = 4096

const names = new TextDecoder("utf-8")
const strictUtf8 = new TextDecoder("utf-8", { fatal: true })

/** Finder and Windows leave these beside the real files; nothing a card names. */
const isLitter = (name: string) => {
  const base = name.slice(name.lastIndexOf("/") + 1)
  return name.startsWith("__MACOSX/") || base.startsWith("._") || base === ".DS_Store"
}

/** The central directory, read from the end: entries by name, without touching their data. */
const indexZip = (bytes: Uint8Array): Map<string, ZipEntry> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const need = (at: number, len: number) => {
    if (at < 0 || at + len > bytes.length) throw badZip("The zip is truncated")
  }
  let eocd = -1
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--)
    if (view.getUint32(at, true) === EOCD && at + 22 + view.getUint16(at + 20, true) <= bytes.length) {
      eocd = at
      break
    }
  if (eocd < 0) throw badZip("The zip has no end of central directory (truncated or not a zip)")
  if (eocd >= 20 && view.getUint32(eocd - 20, true) === ZIP64_LOCATOR) throw badZip("ZIP64 archives are not supported")
  const disk = view.getUint16(eocd + 4, true)
  const cdDisk = view.getUint16(eocd + 6, true)
  const onDisk = view.getUint16(eocd + 8, true)
  const count = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
    throw badZip("ZIP64 archives are not supported")
  if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw badZip("Multi-part zips are not supported")
  if (count > MAX_ENTRIES) throw badZip("The zip has too many entries")
  if (cdOffset + cdSize > eocd) throw badZip("The zip's central directory is out of bounds")

  const out = new Map<string, ZipEntry>()
  let at = cdOffset
  for (let i = 0; i < count; i++) {
    need(at, 46)
    if (at + 46 > cdOffset + cdSize || view.getUint32(at, true) !== CENTRAL)
      throw badZip("The zip's central directory is corrupt")
    const flags = view.getUint16(at + 8, true)
    const method = view.getUint16(at + 10, true)
    const crc = view.getUint32(at + 16, true)
    const compressed = view.getUint32(at + 20, true)
    const size = view.getUint32(at + 24, true)
    const nameLen = view.getUint16(at + 28, true)
    const extraLen = view.getUint16(at + 30, true)
    const commentLen = view.getUint16(at + 32, true)
    const local = view.getUint32(at + 42, true)
    need(at + 46, nameLen)
    const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLen)).normalize("NFC")
    at += 46 + nameLen + extraLen + commentLen
    if (at > cdOffset + cdSize) throw badZip("The zip's central directory is corrupt")
    if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff)
      throw badZip("ZIP64 archives are not supported", name)
    if (flags & 1) throw badZip("Encrypted zip entries are not supported", name)
    if (method !== 0 && method !== 8) throw badZip(`Zip compression method ${method} is not supported`, name)
    if (method === 0 && compressed !== size) throw badZip("A stored zip entry's sizes disagree", name)
    if (local + 30 > cdOffset) throw badZip("A zip entry lies outside the archive", name)
    // Directories, OS litter, and names no bundle path can reach (absolute, backslashes, dot segments) stay out.
    if (name.endsWith("/") || isLitter(name) || bundlePathError(name)) continue
    if (out.has(name)) throw badZip(`The zip holds ${name} twice`, name)
    out.set(name, { name, method, crc, compressed, size, local })
  }
  return out
}

/** The card's directory in the zip: the root, or the one top folder every file sits in (how Finder zips a folder). */
const bundlePrefix = (entries: readonly string[]): { prefix: string; card: string } => {
  try {
    return { prefix: "", card: pickCardFile(entries) }
  } catch (e) {
    if (!(e instanceof BundleError) || e.reason !== "no-card") throw e
  }
  const top = entries[0]?.split("/")[0]
  if (top === undefined || !entries.every((n) => n.startsWith(`${top}/`))) throw noCardInZip()
  const prefix = `${top}/`
  return { prefix, card: prefix + pickCardFile(entries.map((n) => n.slice(prefix.length))) }
}
const noCardInZip = () =>
  new BundleError({
    reason: "no-card",
    message: `No card file (${CARD_FILES.join(", ")} or a single .yaml) in the zip`,
  })

/** A .zip card bundle. Each read inflates one entry; all reads of one source share `maxUncompressedBytes`. */
export const zipSource = (bytes: Uint8Array, opts: { maxUncompressedBytes?: number } = {}): ReadSource => {
  const limit = opts.maxUncompressedBytes ?? Infinity
  let total = 0
  let layout: { entries: Map<string, ZipEntry>; prefix: string; card: string } | undefined
  const open = () => {
    if (layout) return layout
    const entries = indexZip(bytes)
    return (layout = { entries, ...bundlePrefix([...entries.keys()]) })
  }

  const extract = (entry: ZipEntry, entryLimit = Infinity): Uint8Array => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (view.getUint32(entry.local, true) !== LOCAL) throw badZip("A zip entry's local header is missing", entry.name)
    const start = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true)
    if (start + entry.compressed > bytes.length) throw badZip("A zip entry's data is truncated", entry.name)
    const data = bytes.subarray(start, start + entry.compressed)
    const chunks: Uint8Array[] = []
    let got = 0
    const take = (chunk: Uint8Array) => {
      got += chunk.length
      total += chunk.length
      if (got > entryLimit)
        throw new BundleError({
          reason: "too-large",
          message: `The card file ${entry.name} is over ${entryLimit >> 20} MB`,
          path: entry.name,
          limit: entryLimit,
        })
      if (total > limit)
        throw new BundleError({
          reason: "too-large",
          message: `The bundle unpacks to more than ${limit} bytes`,
          path: entry.name,
          limit,
        })
      if (got > entry.size) throw badZip("A zip entry is larger than its header says", entry.name)
      chunks.push(chunk)
    }
    if (entry.method === 0) take(data.slice())
    else {
      const inflate = new Inflate((chunk) => chunk.length && take(chunk))
      try {
        for (let at = 0, last = false; !last; at += INFLATE_CHUNK) {
          last = at + INFLATE_CHUNK >= data.length
          inflate.push(data.subarray(at, at + INFLATE_CHUNK), last)
        }
      } catch (e) {
        throw e instanceof BundleError ? e : badZip(`A zip entry does not inflate: ${(e as Error).message}`, entry.name)
      }
    }
    if (got !== entry.size) throw badZip("A zip entry is smaller than its header says", entry.name)
    const out = chunks.length === 1 ? chunks[0] : new Uint8Array(got)
    if (chunks.length !== 1)
      for (let i = 0, at = 0; i < chunks.length; at += chunks[i].length, i++) out.set(chunks[i], at)
    if (crcUpdate(0, out) !== entry.crc) throw badZip("A zip entry fails its CRC check", entry.name)
    return out
  }

  return {
    kind: "zip",
    readCardText: async () => {
      const { entries, card } = open()
      const bytes = extract(entries.get(card)!, CARD_BYTES)
      try {
        return { text: strictUtf8.decode(bytes), entryPath: card }
      } catch {
        throw badZip(`The card file ${card} is not UTF-8 text`, card)
      }
    },
    readAsset: async (path) => {
      const { entries, prefix } = open()
      const entry = bundlePathError(path) ? undefined : entries.get(prefix + normalizeBundlePath(path))
      if (!entry) throw new BundleError({ reason: "missing-asset", message: `The bundle has no file ${path}`, path })
      return extract(entry)
    },
  }
}

const utf8Bytes = new TextEncoder()

/** Read a card's manifest text from any `ReadSource`, enforcing the `CARD_BYTES` ceiling across text, folder, and .zip. */
export const readCardManifest = async (source: ReadSource, maxBytes = CARD_BYTES): Promise<CardManifestSource> => {
  const manifest = await source.readCardText()
  if (utf8Bytes.encode(manifest.text).byteLength > maxBytes)
    throw new BundleError({
      reason: "too-large",
      message: `card text over ${maxBytes >> 20} MB`,
      path: manifest.entryPath,
      limit: maxBytes,
    })
  return manifest
}

export interface CheckedBundleAsset {
  readonly path: string
  readonly bytes: Uint8Array
  readonly ext: MediaExt
  readonly kind: MediaKind
  readonly mime: string
}

/** Single bundle asset gate shared by `card check`, `card bundle`, and `shelf.installFrom`: walks every bundle path
 *  named by the card's catalogs, reads its bytes, checks extension + magic bytes and expected MediaKind, and reports
 *  missing/invalid files as diagnostics. Fatal transport/archive errors (`too-large`, `bad-zip`, I/O) propagate. */
export const readBundleAssets = async (
  source: ReadSource,
  card: {
    readonly catalogs?: readonly Catalog[]
    readonly media?: Media
    readonly theaters?: readonly Theater[]
  },
  options: {
    readonly largePngBytes?: number
    readonly onAsset?: (asset: CheckedBundleAsset) => Promise<void> | void
  } = {},
): Promise<{ assets: CheckedBundleAsset[]; diagnostics: Diagnostic[] }> => {
  const diagnostics: Diagnostic[] = []
  const assets: CheckedBundleAsset[] = []
  let failed = false
  for (const { path, expectedKinds } of bundleAssetEntries(card)) {
    let bytes: Uint8Array
    try {
      bytes = await source.readAsset(path)
    } catch (e) {
      if (!(e instanceof BundleError) || (e.reason !== "missing-asset" && e.reason !== "no-assets")) throw e
      failed = true
      diagnostics.push({ rule: `bundle-${e.reason}`, level: "error", path: "catalogs", message: e.message })
      continue
    }
    const format = checkMediaBytes(path, bytes)
    if ("error" in format) {
      failed = true
      diagnostics.push({ rule: "bad-media-file", level: "error", path: "catalogs", message: format.error })
      continue
    }
    const mismatched = expectedKinds.find((k) => k !== format.kind)
    if (mismatched !== undefined) {
      failed = true
      diagnostics.push({
        rule: "media-kind-mismatch",
        level: "error",
        path: "catalogs",
        message: `${path} is ${format.kind}, but a referencing catalog expects "${mismatched}"`,
      })
      continue
    }
    if (options.largePngBytes !== undefined && format.ext === "png" && bytes.byteLength > options.largePngBytes)
      diagnostics.push({
        rule: "large-png",
        level: "warn",
        path: "catalogs",
        message: `${path} is a ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB PNG`,
        hint: "saved as WebP or AVIF (or JPEG for a photo) it is often a fraction of the size; the card carries the bytes as they are",
      })
    const checked: CheckedBundleAsset = { path, bytes, ...format }
    if (!failed) await options.onAsset?.(checked)
    assets.push(checked)
  }
  return { assets, diagnostics }
}

/** DOS time's epoch, in local time as zip writers read it: the same bytes in every time zone. */
const FIXED_MTIME = new Date(1980, 0, 1)

/** A card bundle as a .zip: the card deflated, media stored as they are (already compressed), entries sorted with a
 *  fixed time, so the same card and files give the same bytes. */
export const packCardZip = ({
  cardText,
  cardPath = "card.yaml",
  assets,
}: {
  cardText: string
  cardPath?: string
  assets: Iterable<readonly [path: string, bytes: Uint8Array]>
}): Uint8Array => {
  const files = new Map<string, [Uint8Array, { level: 0 | 6 }]>()
  files.set(normalizeBundlePath(cardPath), [new TextEncoder().encode(cardText), { level: 6 }])
  for (const [path, bytes] of assets) {
    const name = normalizeBundlePath(path)
    if (files.has(name)) throw new Error(`The bundle holds ${name} twice`)
    files.set(name, [bytes, { level: 0 }])
  }
  // A null-prototype object keeps names like __proto__ as plain keys; fflate writes them in key order.
  const zippable: Zippable = Object.create(null)
  for (const name of [...files.keys()].sort()) zippable[name] = files.get(name)!
  return zipSync(zippable, { mtime: FIXED_MTIME })
}
