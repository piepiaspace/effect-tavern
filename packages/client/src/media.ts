// Browser-safe client media projections: node illustrations + theater attribution, portraits, and card gallery.
import { holds, type Cond, type State } from "@effect-tavern/runtime/src/cond.ts"
import {
  bundlePathError,
  classifyCatalogBase,
  hashMediaTuple,
  joinBundlePath,
  mediaBaseUrlError,
  mediaFileError,
  pickBgmVariant,
  pickIllustrationVariant,
  pickPortraitVariant,
  resolveCatalogUrl,
  resolveMediaUrl,
  type BgmBinding,
  type IllustrationBinding,
  type Media,
  type MediaVariantTarget,
  type NodeMedia,
  type PortraitSlot,
} from "@effect-tavern/runtime/src/media.ts"
import type { StateSpec } from "@effect-tavern/runtime/src/state.ts"
import { catalogOfTheater, type Catalog, type Theater } from "@effect-tavern/runtime/src/theater.ts"
import { compiledOf, condScope } from "./card-state.ts"
import { createMemo, createRoot, runWithOwner, type Accessor } from "solid-js"
import { blocks } from "./markdown.ts"
import { path, storyCard } from "./store.ts"

export {
  hashMediaTuple,
  mediaBaseUrlError,
  mediaFileError,
  pickBgmVariant,
  pickIllustrationVariant,
  pickPortraitVariant,
  resolveCatalogUrl,
  resolveMediaUrl,
  type BgmBinding,
  type IllustrationBinding,
  type Media,
  type MediaVariantTarget,
  type NodeMedia,
  type PortraitSlot,
}

export interface Presentation {
  readonly focus?: readonly [number, number] | undefined
  readonly aspect?: string | undefined
}
const presentation = (item?: Presentation) => ({
  ...(item?.focus && { focus: item.focus }),
  ...(item?.aspect && {
    aspect: item.aspect
      .split("/")
      .map((s) => s.trim())
      .join(" / "),
  }),
})

export interface ResolvedIllustration extends Presentation {
  readonly catalog: string
  readonly id: string
  readonly afterParagraph: number
  readonly occurrence: number
  readonly label: string
  readonly url: string | undefined
  readonly theaterId?: Theater["id"] // the 小剧场 that picked it, enabled: its dice asks it again
}

export interface ResolvedPortrait extends Presentation {
  readonly id: string
  readonly catalog: string
  readonly item: string
  readonly slotLabel: string | undefined
  readonly itemLabel: string | undefined
  readonly label: string
  readonly url: string | undefined
}

export interface ResolvedGalleryItem extends Presentation {
  readonly key: string
  readonly catalog: string
  readonly id: string
  readonly label: string
  readonly gated: boolean
  readonly unlocked: boolean
  readonly revealed: boolean
  readonly masked: boolean
  readonly url: string | undefined
}

export interface ResolvedGalleryCatalog {
  readonly id: string
  readonly items: readonly ResolvedGalleryItem[]
}

export interface ResolvedGallery {
  readonly catalogs: readonly ResolvedGalleryCatalog[]
  readonly items: readonly ResolvedGalleryItem[]
  readonly unlockedCount: number
  readonly revealedCount: number
  readonly totalCount: number
  readonly hasGated: boolean
}

export interface ResolveGalleryOptions {
  readonly storyOpen?: boolean
  readonly pathNodes?: readonly {
    readonly id: number
    readonly applicableViews?: readonly string[]
    readonly prose: string
    readonly theater?: Readonly<Record<string, unknown>>
    readonly media?: NodeMedia
  }[]
  readonly headContext?: { readonly state: unknown; readonly derived?: Readonly<Record<string, unknown>> } | null
  readonly headEvents?: readonly string[]
  readonly showAll?: boolean
  readonly peekedKeys?: ReadonlySet<string>
}

/** The card's own files: bundle path → served URL (`/__media/<sha256>.<ext>`), as CardView.assets carries them. */
type Assets = Readonly<Record<string, string>>
export type MediaViewLike = {
  readonly id?: string
  readonly catalogs?: readonly Catalog[]
  readonly assets?: Assets
  readonly media?: Media
  readonly state?: StateSpec
  readonly layer?: {
    readonly names?: unknown
    readonly theaters?: readonly Pick<Theater, "id" | "on" | "schema" | "surface">[]
  }
}

export const safeMediaUrl = (baseUrl: string | undefined, file: string | undefined): string | undefined => {
  if (!baseUrl || !file) return undefined
  try {
    return resolveMediaUrl(baseUrl, file)
  } catch {
    return undefined
  }
}

export const safeCatalogUrl = (
  catalogs: readonly Catalog[] | undefined,
  target: MediaVariantTarget,
  assets?: Assets,
): string | undefined => {
  try {
    return resolveCatalogUrl(catalogs, target, assets)
  } catch {
    return undefined
  }
}

/** One file of a catalog, wherever its base lives: a remote https directory or the card's own bundle. */
const catalogFileUrl = (cat: Catalog, file: string | undefined, assets: Assets | undefined): string | undefined => {
  const base = classifyCatalogBase(cat.baseUrl)
  if (base.kind === "remote") return safeMediaUrl(base.baseUrl, file)
  if (!file || base.kind === "invalid" || bundlePathError(file)) return undefined
  return assets?.[joinBundlePath(base.dir, file)]
}

const showsInGallery = (cat: Catalog | undefined): cat is Catalog =>
  !!cat && (cat.kind === undefined || cat.kind === "image") && classifyCatalogBase(cat.baseUrl).kind !== "invalid"

type RawIllustrationRow = {
  readonly catalog: string
  readonly id: string
  readonly afterParagraph: number
}

/** A theater's rows that place a picture (runtime media.ts `projectNodeMedia`): `{ id, afterParagraph }` with an
 *  item of the theater's `x-catalog` and a whole paragraph number. */
const extractTheaterIllustrations = (
  theater: Pick<Theater, "schema">,
  value: unknown,
  catalogs: readonly Catalog[] | undefined,
): RawIllustrationRow[] => {
  if (!Array.isArray(value)) return []
  const catalogId = catalogOfTheater(theater as Theater)
  if (!catalogId) return []
  const cat = catalogs?.find((c) => c.id === catalogId)
  if (!cat) return []
  const out: RawIllustrationRow[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const { id, afterParagraph } = row as Record<string, unknown>
    if (
      typeof id === "string" &&
      typeof afterParagraph === "number" &&
      Number.isInteger(afterParagraph) &&
      cat.items.some((item) => item.id === id)
    ) {
      out.push({ catalog: cat.id, id, afterParagraph })
    }
  }
  return out
}

const emptyIds: ReadonlySet<string> = new Set()

export const illustrationTheaterIds = (media: Media | null | undefined): ReadonlySet<string> => {
  if (!media?.illustrations?.length) return emptyIds
  return new Set(media.illustrations.map((b) => b.theater))
}

export const countEffectiveIllustrations = (
  theater: Pick<Theater, "id" | "schema">,
  node: { readonly prose: string; readonly theater: Readonly<Record<string, unknown>> },
  catalogs: readonly Catalog[] | undefined,
): number => {
  const value = node.theater[theater.id]
  if (!Array.isArray(value) || value.length === 0) return 0
  const validRows = extractTheaterIllustrations(theater, value, catalogs)
  if (!validRows.length) return 0
  const blockCount = blocks(node.prose).length
  if (blockCount < 1) return 0
  let count = 0
  for (const r of validRows) {
    if (r.afterParagraph >= 1 && r.afterParagraph <= blockCount) count++
  }
  return count
}

// The occurrence counts every projected row, including rows outside the current prose.
function* visibleIllustrations(ills: NonNullable<NodeMedia["illustrations"]>, blockCount: number) {
  const occurrences = new Map<string, number>()
  for (const ill of ills) {
    const key = `${ill.catalog}\0${ill.id}`
    const occurrence = occurrences.get(key) ?? 0
    occurrences.set(key, occurrence + 1)
    if (Number.isInteger(ill.afterParagraph) && ill.afterParagraph >= 1 && ill.afterParagraph <= blockCount) {
      yield { ill, occurrence }
    }
  }
}

const emptyIllustrations: ReadonlyMap<number, readonly ResolvedIllustration[]> = new Map()

export const resolveNodeIllustrations = (
  node:
    | {
        readonly id: number
        readonly prose?: string
        readonly media?: NodeMedia
        readonly theater?: Readonly<Record<string, unknown>>
      }
    | null
    | undefined,
  view: MediaViewLike | null | undefined,
  blockCount?: number,
): ReadonlyMap<number, readonly ResolvedIllustration[]> => {
  const ills = node?.media?.illustrations
  if (!node || !ills?.length) return emptyIllustrations
  const totalBlocks = blockCount ?? blocks(node.prose ?? "").length
  if (totalBlocks < 1) return emptyIllustrations

  const buckets = new Map<number, ResolvedIllustration[]>()
  for (const { ill, occurrence } of visibleIllustrations(ills, totalBlocks)) {
    const cat = view?.catalogs?.find((c) => c.id === ill.catalog)
    const entry = cat?.items.find((item) => item.id === ill.id)
    const label = entry?.label ?? ill.id
    const url = safeCatalogUrl(
      view?.catalogs,
      { kind: "illustration", nodeId: node.id, catalog: ill.catalog, item: ill.id, occurrence },
      view?.assets,
    )
    const producer = view?.layer?.theaters?.find((p) => p.id === ill.theaterId)
    const theaterId = producer && producer.on !== false ? producer.id : undefined
    const resolved: ResolvedIllustration = {
      ...presentation(entry),
      catalog: ill.catalog,
      id: ill.id,
      afterParagraph: ill.afterParagraph,
      occurrence,
      label,
      url,
      ...(theaterId !== undefined && { theaterId }),
    }
    const list = buckets.get(ill.afterParagraph)
    if (list) list.push(resolved)
    else buckets.set(ill.afterParagraph, [resolved])
  }

  return buckets.size ? buckets : emptyIllustrations
}

export const resolvePortraits = (
  node: { readonly media?: NodeMedia } | null | undefined,
  view: MediaViewLike | null | undefined,
): ResolvedPortrait[] => {
  const hits = node?.media?.portraits
  if (!hits?.length) return []
  return hits.map((p) => {
    const slot = view?.media?.portraits?.find((s) => (s.id ?? s.catalog) === p.id)
    const slotLabel = slot?.label
    const cat = view?.catalogs?.find((c) => c.id === p.catalog)
    const entry = cat?.items.find((i) => i.id === p.item)
    const itemLabel = entry?.label
    const label = itemLabel ?? slotLabel ?? p.item
    const url = safeCatalogUrl(
      view?.catalogs,
      { kind: "portrait", slot: p.id, catalog: p.catalog, item: p.item },
      view?.assets,
    )
    return {
      id: p.id,
      catalog: p.catalog,
      item: p.item,
      ...presentation(entry),
      slotLabel,
      itemLabel,
      label,
      url,
    }
  })
}

export { activeStoryMatchesCard } from "./store.ts"

const samePortraits = (a: readonly ResolvedPortrait[], b: readonly ResolvedPortrait[]): boolean =>
  a.length === b.length &&
  a.every(
    (p, i) =>
      p.id === b[i]?.id &&
      p.catalog === b[i]?.catalog &&
      p.item === b[i]?.item &&
      p.slotLabel === b[i]?.slotLabel &&
      p.itemLabel === b[i]?.itemLabel &&
      p.label === b[i]?.label &&
      p.url === b[i]?.url &&
      p.aspect === b[i]?.aspect &&
      p.focus?.[0] === b[i]?.focus?.[0] &&
      p.focus?.[1] === b[i]?.focus?.[1],
  )

const emptyPortraits: readonly ResolvedPortrait[] = []
let portraitsMemo: Accessor<readonly ResolvedPortrait[]> | undefined

const samePortraitHits = (
  a: NonNullable<NodeMedia["portraits"]> | undefined,
  b: NonNullable<NodeMedia["portraits"]> | undefined,
): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) &&
  (a ?? []).every((p, i) => p.id === b?.[i]?.id && p.catalog === b?.[i]?.catalog && p.item === b?.[i]?.item)

const ensurePortraitsMemo = (): Accessor<readonly ResolvedPortrait[]> => {
  if (portraitsMemo) return portraitsMemo
  portraitsMemo = runWithOwner(null, () =>
    createRoot(() => {
      const headHits = createMemo(() => path().at(-1)?.media?.portraits, { equals: samePortraitHits })
      return createMemo(
        () => {
          const view = storyCard.current
          if (!view) return emptyPortraits
          const hits = headHits()
          if (!hits?.length) return emptyPortraits
          const next = resolvePortraits({ media: { portraits: hits } }, view)
          return next.length ? next : emptyPortraits
        },
        { equals: samePortraits },
      )
    }),
  )
  return portraitsMemo
}

export const activePortraits = (): readonly ResolvedPortrait[] => ensurePortraitsMemo()()

export const condReadsEvent = (cond: Cond | undefined): boolean => {
  if (!cond) return false
  if ("event" in cond) return true
  if ("all" in cond) return cond.all.some(condReadsEvent)
  if ("any" in cond) return cond.any.some(condReadsEvent)
  if ("not" in cond) return condReadsEvent(cond.not)
  return false
}

export const galleryReadsEvent = (view: MediaViewLike | null | undefined): boolean => {
  const ids = view?.media?.gallery
  if (!ids?.length) return false
  for (const id of ids) {
    const cat = view?.catalogs?.find((c) => c.id === id)
    if (!showsInGallery(cat)) continue
    if (cat.items.some((item) => condReadsEvent(item.when))) return true
  }
  return false
}

const safeHolds = (cond: Cond, state: State, events: readonly string[] | undefined): boolean => {
  try {
    return holds(cond, state, events ?? [])
  } catch {
    return false
  }
}

const emptyGallery: ResolvedGallery = {
  catalogs: [],
  items: [],
  unlockedCount: 0,
  revealedCount: 0,
  totalCount: 0,
  hasGated: false,
}

export const resolveGallery = (
  view: MediaViewLike | null | undefined,
  options: ResolveGalleryOptions = {},
): ResolvedGallery => {
  const galleryIds = view?.media?.gallery
  if (!galleryIds?.length || !view?.catalogs?.length) return emptyGallery

  const seenCatalogs = new Set<string>()
  const validCatalogs: Catalog[] = []
  for (const id of galleryIds) {
    if (seenCatalogs.has(id)) continue
    seenCatalogs.add(id)
    const cat = view.catalogs.find((c) => c.id === id)
    if (showsInGallery(cat)) validCatalogs.push(cat)
  }
  if (!validCatalogs.length) return emptyGallery

  const storyOpen = Boolean(options.storyOpen)
  const showAll = Boolean(options.showAll)
  const pathRevealed = new Set<string>()
  const pathUrls = new Map<string, string>()

  if (storyOpen && options.pathNodes?.length) {
    for (const n of options.pathNodes) {
      if (n.media?.illustrations?.length) {
        for (const { ill, occurrence } of visibleIllustrations(n.media.illustrations, blocks(n.prose).length)) {
          const key = `${ill.catalog}\0${ill.id}`
          pathRevealed.add(key)
          const url = safeCatalogUrl(
            view.catalogs,
            { kind: "illustration", nodeId: n.id, catalog: ill.catalog, item: ill.id, occurrence },
            view.assets,
          )
          if (url !== undefined) pathUrls.set(key, url)
        }
      }
      if (n.media?.portraits?.length) {
        for (const p of n.media.portraits) {
          const key = `${p.catalog}\0${p.item}`
          pathRevealed.add(key)
          const url = safeCatalogUrl(
            view.catalogs,
            { kind: "portrait", slot: p.id, catalog: p.catalog, item: p.item },
            view.assets,
          )
          if (url !== undefined) pathUrls.set(key, url)
        }
      }
    }
  }

  const head = storyOpen ? options.headContext : undefined
  let scope: State | undefined
  const headScope = () => (scope ??= condScope(compiledOf(view.state), head!.state, head!.derived))
  const catalogsOut: ResolvedGalleryCatalog[] = []
  const itemsOut: ResolvedGalleryItem[] = []
  let unlockedCount = 0
  let revealedCount = 0
  let hasGated = false

  for (const cat of validCatalogs) {
    const catItems: ResolvedGalleryItem[] = []
    const seenItems = new Set<string>()
    for (const item of cat.items) {
      if (seenItems.has(item.id)) continue
      seenItems.add(item.id)
      const key = `${cat.id}\0${item.id}`
      const when = item.when
      const gated = when !== undefined
      if (gated) hasGated = true
      const unlocked =
        !gated || (storyOpen && (pathRevealed.has(key) || (!!head && safeHolds(when, headScope(), options.headEvents))))
      const revealed = unlocked || showAll || Boolean(options.peekedKeys?.has(key))
      const masked = !revealed
      if (unlocked) unlockedCount++
      if (revealed) revealedCount++
      const url = masked
        ? undefined
        : ((storyOpen ? pathUrls.get(key) : undefined) ?? catalogFileUrl(cat, item.variants?.[0], view.assets))
      const resolvedItem: ResolvedGalleryItem = {
        key,
        catalog: cat.id,
        id: item.id,
        label: item.label ?? item.id,
        ...presentation(item),
        gated,
        unlocked,
        revealed,
        masked,
        url,
      }
      catItems.push(resolvedItem)
      itemsOut.push(resolvedItem)
    }
    if (catItems.length) catalogsOut.push({ id: cat.id, items: catItems })
  }

  if (!itemsOut.length) return emptyGallery
  return { catalogs: catalogsOut, items: itemsOut, unlockedCount, revealedCount, totalCount: itemsOut.length, hasGated }
}
