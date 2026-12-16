// Browser-safe media schemas, node projection, deterministic variant selection, and HTTPS URL resolution.
import { sha256 } from "@noble/hashes/sha2.js"
import { Schema } from "effect"
import { holds, needsContext, type State } from "./cond.ts"
import { catalogOfTheater, type Catalog, type MediaKind, type Theater } from "./theater.ts"

export const IllustrationBinding = Schema.Struct({
  theater: Schema.String,
})
export type IllustrationBinding = typeof IllustrationBinding.Type

export const PortraitSlot = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  catalog: Schema.String,
})
export type PortraitSlot = typeof PortraitSlot.Type

export const BgmBinding = Schema.Struct({
  theater: Schema.String,
})
export type BgmBinding = typeof BgmBinding.Type

export const Media = Schema.Struct({
  illustrations: Schema.optionalKey(Schema.Array(IllustrationBinding)),
  portraits: Schema.optionalKey(Schema.Array(PortraitSlot)),
  gallery: Schema.optionalKey(Schema.Array(Schema.String)),
  bgm: Schema.optionalKey(BgmBinding),
})
export type Media = typeof Media.Type

export interface NodeMedia {
  illustrations?: readonly { theaterId: string; catalog: string; id: string; afterParagraph: number }[]
  portraits?: readonly { id: string; catalog: string; item: string }[]
  bgm?: { catalog: string; id: string }
}

export function nodeCondition(state: unknown, events: readonly string[], context: () => State) {
  const base = { state }
  let fullState: State | undefined
  return (when: NonNullable<Catalog["items"][number]["when"]>) => {
    return holds(when, needsContext(when) ? (fullState ??= context()) : base, events)
  }
}

/** Project a node's semantic media view from declared card bindings, merged theaters, effective catalogs, and path context. */
export const projectNodeMedia = ({
  media,
  theaters,
  catalogs,
  turnTheaters,
  state,
  events,
  context,
}: {
  media: Media | undefined
  theaters: readonly Theater[]
  catalogs: readonly Catalog[]
  turnTheaters: Readonly<Record<string, unknown>>
  state: unknown
  events: readonly string[]
  context: () => State
}): NodeMedia | undefined => {
  if (!media) return undefined

  // Replay checks catalog membership; an item's selection-time guard may have closed since.
  const picks = (theaterId: string) => {
    const theater = theaters.find((t) => t.id === theaterId)
    if (!theater) return []
    const catalogId = catalogOfTheater(theater)
    const catalog = catalogId ? catalogs.find((c) => c.id === catalogId) : undefined
    if (!catalog) return []
    const value = turnTheaters[theaterId]
    if (typeof value === "string") {
      return catalog.items.some((item) => item.id === value)
        ? [{ catalog: catalog.id, id: value, afterParagraph: undefined as number | undefined }]
        : []
    }
    if (Array.isArray(value)) {
      return value.flatMap((row) => {
        if (!row || typeof row !== "object") return []
        const rec = row as Record<string, unknown>
        const id = rec.id
        return typeof id === "string" && catalog.items.some((item) => item.id === id)
          ? [
              {
                catalog: catalog.id,
                id,
                afterParagraph: typeof rec.afterParagraph === "number" ? rec.afterParagraph : undefined,
              },
            ]
          : []
      })
    }
    if (value && typeof value === "object") {
      const id = (value as Record<string, unknown>).id
      return typeof id === "string" && catalog.items.some((item) => item.id === id)
        ? [{ catalog: catalog.id, id, afterParagraph: undefined as number | undefined }]
        : []
    }
    return []
  }
  const illustrations = media?.illustrations?.flatMap(({ theater }) =>
    picks(theater).flatMap(({ catalog, id, afterParagraph }) =>
      typeof afterParagraph === "number" && Number.isInteger(afterParagraph)
        ? [{ theaterId: theater, catalog, id, afterParagraph }]
        : [],
    ),
  )
  const track = media?.bgm && picks(media.bgm.theater)[0]
  const bgm = track && { catalog: track.catalog, id: track.id }

  const matches = nodeCondition(state, events, context)
  const select = (slot: PortraitSlot) => {
    const cat = catalogs.find((c) => c.id === slot.catalog)
    const matched = cat?.items.find((i) => !i.when || matches(i.when))
    return matched ? [{ id: slot.id ?? slot.catalog, catalog: slot.catalog, item: matched.id }] : []
  }
  const portraits = media?.portraits?.flatMap(select)
  if (!illustrations?.length && !portraits?.length && !bgm) return undefined
  return {
    ...(illustrations?.length && { illustrations }),
    ...(portraits?.length && { portraits }),
    ...(bgm && { bgm }),
  }
}

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

/** A catalog item's `aspect` as the gate takes it: a positive `W / H` between 1 / 4 and 4 / 1. Returns an error reason, or
 *  undefined when it is one. */
export const mediaAspectError = (aspect: string): string | undefined => {
  const parts = typeof aspect === "string" ? /^\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*$/.exec(aspect) : null
  const ratio = parts ? Number(parts[1]) / Number(parts[2]) : NaN
  return ratio >= 0.25 && ratio <= 4 ? undefined : "aspect must be a positive W / H ratio between 1 / 4 and 4 / 1"
}
/** A catalog item's `focus` as the gate takes it: two coordinates in [0, 1]. */
export const mediaFocusError = (focus: readonly number[]): string | undefined =>
  focus.length === 2 && focus.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1)
    ? undefined
    : "focus coordinates must be in [0, 1]"

/** Validate a production HTTPS media directory URL; returns an error reason or undefined when valid. */
export const mediaBaseUrlError = (baseUrl: string): string | undefined => {
  if (typeof baseUrl !== "string" || !baseUrl.trim() || baseUrl !== baseUrl.trim())
    return "media baseUrl must be a non-empty https:// URL without surrounding whitespace"
  if (hasControlChar(baseUrl)) return "media baseUrl must not contain control characters"
  if (baseUrl.includes("\\")) return "media baseUrl must not contain backslashes"
  if (baseUrl.includes("?") || baseUrl.includes("#")) return "media baseUrl must not include query or hash"
  if (!baseUrl.startsWith("https://")) return "media baseUrl must use https://"
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return "media baseUrl is not a valid URL"
  }
  if (url.protocol !== "https:" || !url.hostname) return "media baseUrl must use https://"
  if (url.username || url.password) return "media baseUrl must not include credentials"
  if (url.search || url.hash) return "media baseUrl must not include query or hash"
  const afterScheme = baseUrl.slice("https://".length)
  const slash = afterScheme.indexOf("/")
  if (slash >= 0) {
    const rawPath = afterScheme.slice(slash + 1)
    const trimmed = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath
    if (trimmed && trimmed.split("/").some((s) => !s || s === "." || s === ".."))
      return "media baseUrl must not contain empty or dot path segments"
  }
  return undefined
}

/** Validate a relative media file path within a catalog baseUrl; returns an error reason or undefined when valid. */
export const mediaFileError = (file: string): string | undefined => {
  if (typeof file !== "string" || !file.trim()) return "media variant file must not be empty"
  if (file !== file.trim()) return "media variant file must not have surrounding whitespace"
  if (hasControlChar(file)) return "media variant file must not contain control characters"
  if (file.startsWith("/")) return "media variant file must be relative (no leading /)"
  if (file.endsWith("/")) return "media variant file must name a file (no trailing /)"
  if (file.includes("\\")) return "media variant file must not contain backslashes"
  if (URL_SCHEME.test(file)) return "media variant file must be a relative path, not a URL"
  const segments = file.split("/")
  if (segments.some((s) => !s)) return "media variant file must not contain empty path segments"
  if (segments.some((s) => s === "." || s === "..")) return "media variant file must not contain . or .. segments"
  return undefined
}

/** A path inside a card bundle as the gate takes it (identical rules to `mediaFileError`). Compared after
 *  `normalizeBundlePath` on both sides, so an NFD name on disk meets the NFC one in YAML. */
export const bundlePathError = (path: string): string | undefined => mediaFileError(path)
export const normalizeBundlePath = (path: string): string => path.normalize("NFC")
export const joinBundlePath = (dir: string, file: string): string => normalizeBundlePath(dir ? `${dir}/${file}` : file)

/** Where a catalog's variants live: a remote https directory, or a directory inside the card bundle ("" its root). */
export type CatalogBase =
  | { readonly kind: "remote"; readonly baseUrl: string }
  | { readonly kind: "bundle"; readonly dir: string }
  | { readonly kind: "invalid"; readonly reason: string }

export const classifyCatalogBase = (baseUrl: string | undefined): CatalogBase => {
  if (baseUrl === undefined) return { kind: "bundle", dir: "" }
  if (typeof baseUrl === "string" && baseUrl.startsWith("https://")) {
    const reason = mediaBaseUrlError(baseUrl)
    return reason ? { kind: "invalid", reason } : { kind: "remote", baseUrl }
  }
  if (typeof baseUrl !== "string" || URL_SCHEME.test(baseUrl) || baseUrl.startsWith("/"))
    return { kind: "invalid", reason: "media baseUrl must be an https:// URL or a relative directory inside the card" }
  const dir = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl
  const reason = bundlePathError(dir)
  return reason
    ? {
        kind: "invalid",
        reason: reason.replace("media variant file", "media baseUrl").replace("bundle path", "media baseUrl"),
      }
    : { kind: "bundle", dir: normalizeBundlePath(dir) }
}

/** A catalog names media, not plain choices: a host binding draws it, or it says so itself (kind, base or variants). */
export const isMediaCatalog = (cat: Catalog, hostBoundIds: ReadonlySet<string>): boolean =>
  hostBoundIds.has(cat.id) ||
  cat.kind !== undefined ||
  cat.baseUrl !== undefined ||
  cat.items.some((i) => i.variants !== undefined)

/** A card's host-bound expected MediaKind per catalog id (illustrations/portraits/gallery -> image; bgm -> audio). */
const catalogHostKinds = (card: { readonly media?: Media; readonly theaters?: readonly Theater[] }) => {
  const byCatalog = new Map<string, Set<MediaKind>>()
  const add = (id: string | undefined, kind: MediaKind) => {
    if (!id) return
    const set = byCatalog.get(id) ?? new Set<MediaKind>()
    set.add(kind)
    byCatalog.set(id, set)
  }
  const ofTheater = (id: string) => {
    const t = card.theaters?.find((x) => x.id === id)
    return t ? catalogOfTheater(t) : undefined
  }
  for (const b of card.media?.illustrations ?? []) add(ofTheater(b.theater), "image")
  for (const s of card.media?.portraits ?? []) add(s.catalog, "image")
  for (const g of card.media?.gallery ?? []) add(g, "image")
  if (card.media?.bgm) add(ofTheater(card.media.bgm.theater), "audio")
  return byCatalog
}

export interface BundleAssetEntry {
  readonly path: string
  readonly expectedKinds: readonly MediaKind[]
}

/** Every bundle file a card's catalogs name, normalized and sorted, paired with every expected MediaKind. */
export const bundleAssetEntries = (card: {
  readonly catalogs?: readonly Catalog[]
  readonly media?: Media
  readonly theaters?: readonly Theater[]
}): BundleAssetEntry[] => {
  const hostKinds = catalogHostKinds(card)
  const out = new Map<string, Set<MediaKind>>()
  for (const cat of card.catalogs ?? []) {
    const base = classifyCatalogBase(cat.baseUrl)
    if (base.kind !== "bundle") continue
    const expected = cat.kind !== undefined ? [cat.kind] : [...(hostKinds.get(cat.id) ?? [])]
    for (const item of cat.items)
      for (const file of item.variants ?? []) {
        if (bundlePathError(file)) continue
        const path = joinBundlePath(base.dir, file)
        const kinds = out.get(path) ?? new Set<MediaKind>()
        for (const k of expected) kinds.add(k)
        out.set(path, kinds)
      }
  }
  return [...out.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, kinds]) => ({ path, expectedKinds: [...kinds].sort() }))
}

/** Every bundle path a card's catalogs name, normalized, sorted, once each: what an install must find in its source.
 *  Remote catalogs and malformed paths (the gate's to report) name none. */
export const bundleAssetPaths = (catalogs: readonly Catalog[] | undefined): string[] =>
  bundleAssetEntries({ catalogs }).map((e) => e.path)

/** The closed set of media files a bundle may carry, by canonical extension. No SVG: it is a document that runs script. */
export const MEDIA_FORMATS = {
  webp: { kind: "image", mime: "image/webp" },
  png: { kind: "image", mime: "image/png" },
  jpg: { kind: "image", mime: "image/jpeg" },
  gif: { kind: "image", mime: "image/gif" },
  avif: { kind: "image", mime: "image/avif" },
  mp3: { kind: "audio", mime: "audio/mpeg" },
  ogg: { kind: "audio", mime: "audio/ogg" },
  opus: { kind: "audio", mime: "audio/ogg" },
  m4a: { kind: "audio", mime: "audio/mp4" },
  wav: { kind: "audio", mime: "audio/wav" },
  flac: { kind: "audio", mime: "audio/flac" },
  mp4: { kind: "video", mime: "video/mp4" },
  webm: { kind: "video", mime: "video/webm" },
  woff2: { kind: "font", mime: "font/woff2" },
  woff: { kind: "font", mime: "font/woff" },
  ttf: { kind: "font", mime: "font/ttf" },
  otf: { kind: "font", mime: "font/otf" },
} as const satisfies Record<string, { kind: MediaKind; mime: string }>
export type MediaExt = keyof typeof MEDIA_FORMATS
export const isMediaExt = (ext: string): ext is MediaExt => Object.hasOwn(MEDIA_FORMATS, ext)

/** A file's canonical media extension by its name (`.JPEG` is `jpg`), or undefined when it is no media file. */
export const mediaExtOf = (path: string): MediaExt | undefined => {
  const dot = path.lastIndexOf(".")
  if (dot < 0 || dot < path.lastIndexOf("/")) return undefined
  const raw = path.slice(dot + 1).toLowerCase()
  const ext = raw === "jpeg" ? "jpg" : raw
  return isMediaExt(ext) ? ext : undefined
}

const ascii = (b: Uint8Array, at: number, s: string) => {
  if (b.length < at + s.length) return false
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false
  return true
}
const prefix = (b: Uint8Array, sig: readonly number[]) => b.length >= sig.length && sig.every((x, i) => b[i] === x)
/** The brands of an ISO BMFF `ftyp` box at the start (major first), or undefined when there is none. Requires a valid
 *  32-bit box size (>= 16, 4-byte aligned, within the buffer) so stray ASCII like `<!--ftyp-->` never passes. */
const ftypBrands = (b: Uint8Array): string[] | undefined => {
  if (!ascii(b, 4, "ftyp") || b.length < 16) return undefined
  const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0
  if (size < 16 || (size & 3) !== 0 || size > b.length) return undefined
  const brand = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3])
  const out = [brand(8)]
  for (let at = 16; at + 4 <= size; at += 4) out.push(brand(at))
  return out
}
const IMAGE_BRANDS = new Set("avif,avis,mif1,msf1,heic,heix".split(","))
const M4A_BRANDS = new Set("M4A ,M4B ,mp41,mp42,isom,iso2,iso5,iso6,qt  ,dash,mmp4".split(","))
const MP4_BRANDS = new Set(
  "isom,iso2,iso3,iso4,iso5,iso6,mp41,mp42,avc1,hvc1,hev1,av01,M4V ,qt  ,3gp4,3gp5,3gp6,dash,msdh,msix,f4v ,mmp4".split(
    ",",
  ),
)
const isBmff = (b: Uint8Array, ok: Set<string>) => {
  const x = ftypBrands(b)
  return !!x && !IMAGE_BRANDS.has(x[0]) && x.some((k) => ok.has(k))
}
const sniffers: Record<MediaExt, (b: Uint8Array) => boolean> = {
  webp: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP"),
  png: (b) => prefix(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: (b) => prefix(b, [0xff, 0xd8, 0xff]),
  gif: (b) => ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a"),
  avif: (b) => !!ftypBrands(b)?.some((x) => x === "avif" || x === "avis"),
  mp3: (b) => ascii(b, 0, "ID3") || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  ogg: (b) => ascii(b, 0, "OggS"),
  opus: (b) => ascii(b, 0, "OggS"),
  m4a: (b) => isBmff(b, M4A_BRANDS),
  wav: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WAVE"),
  flac: (b) => ascii(b, 0, "fLaC"),
  mp4: (b) => isBmff(b, MP4_BRANDS),
  webm: (b) => {
    if (!prefix(b, [0x1a, 0x45, 0xdf, 0xa3])) return false
    for (let i = 4; i + 4 <= Math.min(b.length, 64); i++) if (ascii(b, i, "webm")) return true
    return false
  },
  woff2: (b) => ascii(b, 0, "wOF2"),
  woff: (b) => ascii(b, 0, "wOFF"),
  ttf: (b) => prefix(b, [0x00, 0x01, 0x00, 0x00]) || ascii(b, 0, "true"),
  otf: (b) => ascii(b, 0, "OTTO"),
}

/** A bundle file's format, checked twice: its name must be a known media extension, and its first bytes must be that
 *  format's. What a card says is a `.png` and is really HTML never reaches the host's origin. */
export const checkMediaBytes = (
  path: string,
  bytes: Uint8Array,
): { readonly ext: MediaExt; readonly kind: MediaKind; readonly mime: string } | { readonly error: string } => {
  const ext = mediaExtOf(path)
  if (!ext) return { error: `${path} is not a supported media file (${Object.keys(MEDIA_FORMATS).join(", ")})` }
  if (!sniffers[ext](bytes)) return { error: `${path} does not begin like a .${ext} file` }
  return { ext, ...MEDIA_FORMATS[ext] }
}

/** Resolve a validated relative media file against a strict https:// catalog baseUrl. */
export const resolveMediaUrl = (baseUrl: string, file: string): string => {
  const baseErr = mediaBaseUrlError(baseUrl)
  if (baseErr) throw new Error(baseErr)
  const fileErr = mediaFileError(file)
  if (fileErr) throw new Error(fileErr)
  const url = new URL(baseUrl)
  const basePath = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`
  const encoded = file
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/")
  return `${url.origin}${basePath}${encoded}`
}

const encoder = new TextEncoder()

/** Hash an unambiguous length-prefixed UTF-8 string tuple with SHA-256 and read the leading big-endian uint32. */
export const hashMediaTuple = (parts: readonly string[]): number => {
  const encoded = parts.map((p) => encoder.encode(p))
  const total = encoded.reduce((sum, b) => sum + 4 + b.byteLength, 0)
  const buf = new Uint8Array(total)
  const view = new DataView(buf.buffer)
  let offset = 0
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.byteLength, false)
    offset += 4
    buf.set(bytes, offset)
    offset += bytes.byteLength
  }
  const digest = sha256(buf)
  return ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0
}

const pickFromTuple = <T>(variants: readonly T[], parts: readonly string[]): T => {
  if (!variants.length) throw new Error("variants must not be empty")
  return variants[hashMediaTuple(parts) % variants.length]
}

export const pickIllustrationVariant = <T = string>(
  variants: readonly T[],
  key: { nodeId: number; catalog: string; item: string; occurrence?: number },
): T =>
  pickFromTuple(variants, ["illustration", String(key.nodeId), key.catalog, key.item, String(key.occurrence ?? 0)])

export const pickPortraitVariant = <T = string>(
  variants: readonly T[],
  key: { slot: string; catalog: string; item: string },
): T => pickFromTuple(variants, ["portrait", key.slot, key.catalog, key.item])

export const pickBgmVariant = <T = string>(
  variants: readonly T[],
  key: { nodeId: number; catalog: string; item: string },
): T => pickFromTuple(variants, ["bgm", String(key.nodeId), key.catalog, key.item])

export type MediaVariantTarget =
  | {
      readonly kind: "view"
      readonly viewId: string
      readonly slot: string
      readonly catalog: string
      readonly item: string
    }
  | {
      readonly kind: "illustration"
      readonly nodeId: number
      readonly catalog: string
      readonly item: string
      readonly occurrence?: number
    }
  | {
      readonly kind: "portrait"
      readonly slot: string
      readonly catalog: string
      readonly item: string
    }
  | {
      readonly kind: "bgm"
      readonly nodeId: number
      readonly catalog: string
      readonly item: string
    }

export const resolveCatalogVariant = (
  catalogs: readonly Catalog[] | undefined,
  target: MediaVariantTarget,
): string | undefined => {
  const cat = catalogs?.find((c) => c.id === target.catalog)
  const entry = cat?.items.find((i) => i.id === target.item)
  if (!entry?.variants?.length) return undefined
  switch (target.kind) {
    case "illustration":
      return pickIllustrationVariant(entry.variants, target)
    case "view":
      return pickFromTuple(entry.variants, ["view", target.viewId, target.slot, target.catalog, target.item])
    case "portrait":
      return pickPortraitVariant(entry.variants, target)
    case "bgm":
      return pickBgmVariant(entry.variants, target)
  }
}

/** A variant's URL: on its remote directory, or, for a bundle catalog, the host path the install stored it under
 *  (`assets`, CardView's; none, no URL). */
export const resolveCatalogUrl = (
  catalogs: readonly Catalog[] | undefined,
  target: MediaVariantTarget,
  assets?: Readonly<Record<string, string>>,
): string | undefined => {
  const cat = catalogs?.find((c) => c.id === target.catalog)
  if (!cat) return undefined
  const file = resolveCatalogVariant(catalogs, target)
  if (file === undefined) return undefined
  const base = classifyCatalogBase(cat.baseUrl)
  if (base.kind === "remote") return resolveMediaUrl(base.baseUrl, file)
  if (base.kind === "invalid" || bundlePathError(file)) return undefined
  return assets?.[joinBundlePath(base.dir, file)]
}
