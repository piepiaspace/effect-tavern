// Browser-safe client media projections: portraits and the card gallery (a turn's pictures are illustrations.ts).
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
import {
  catalogOfTheater,
  type Catalog,
  type ProductRunMode,
  type Theater,
} from "@effect-tavern/runtime/src/theater.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { compiledOf, condScope } from "./card-state.ts"
import { createMemo, createRoot, runWithOwner, type Accessor } from "solid-js"
import { blocks } from "./markdown.ts"
import { visibleIllustrations } from "./illustrations.ts"
import { path } from "./reading-line.ts"
import { storyCard } from "./card-view.ts"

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
export const presentation = (item?: Presentation) => ({
  ...(item?.focus && { focus: item.focus }),
  ...(item?.aspect && {
    aspect: item.aspect
      .split("/")
      .map((s) => s.trim())
      .join(" / "),
  }),
})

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
    readonly theaters?: readonly (Pick<Theater, "id" | "on" | "schema" | "surface"> & {
      readonly mode?: ProductRunMode
    })[]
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

/** What a catalog is called: by the portrait or the picture that draws from it, else its id. */
export const catalogTitle = (c: Pick<CardView, "media" | "layer">, catalogId: string): string => {
  const slot = c.media?.portraits?.find((s) => s.catalog === catalogId && s.label)
  if (slot?.label) return slot.label
  const pictures = new Set(c.media?.illustrations?.map((b) => b.theater))
  return (
    c.layer.theaters.find((p) => pictures.has(p.id) && p.label && catalogOfTheater(p) === catalogId)?.label ?? catalogId
  )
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
