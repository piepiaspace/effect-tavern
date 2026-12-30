// The pictures that stand in a turn's prose: the card's own, picked by a theater, and those a media companion made.
import { isGenerated, type NodeIllustration } from "@effect-tavern/runtime/src/generated-media.ts"
import { catalogOfTheater, type Catalog, type Theater } from "@effect-tavern/runtime/src/theater.ts"
import { blocks } from "./markdown.ts"
import {
  presentation,
  safeCatalogUrl,
  type Media,
  type MediaViewLike,
  type NodeMedia,
  type Presentation,
} from "./media.ts"

export interface ResolvedIllustration extends Presentation {
  readonly catalog: string
  readonly id: string
  readonly afterParagraph: number
  readonly occurrence: number
  readonly label: string
  readonly url: string | undefined
  readonly made?: { readonly agent: string; readonly itemId: string } // a companion's: its dice has this one made again
  readonly theaterId?: Theater["id"] // the 小剧场 that picked it, enabled: its dice asks it again
}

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
  const catalogId = catalogOfTheater(theater)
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

const inProse = ({ afterParagraph: at }: NodeIllustration, blockCount: number): boolean =>
  Number.isInteger(at) && at >= 1 && at <= blockCount
// The card's own pictures. The occurrence counts every projected row, including rows outside the current prose.
export function* visibleIllustrations(ills: readonly NodeIllustration[], blockCount: number) {
  const occurrences = new Map<string, number>()
  for (const ill of ills) {
    if (isGenerated(ill)) continue
    const key = `${ill.catalog}\0${ill.id}`
    const occurrence = occurrences.get(key) ?? 0
    occurrences.set(key, occurrence + 1)
    if (inProse(ill, blockCount)) yield { ill, occurrence }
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
  const put = (ill: ResolvedIllustration) => {
    const list = buckets.get(ill.afterParagraph)
    if (list) list.push(ill)
    else buckets.set(ill.afterParagraph, [ill])
  }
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
    put({
      ...presentation(entry),
      catalog: ill.catalog,
      id: ill.id,
      afterParagraph: ill.afterParagraph,
      occurrence,
      label,
      url,
      ...(theaterId !== undefined && { theaterId }),
    })
  }
  for (const ill of ills)
    if (isGenerated(ill) && inProse(ill, totalBlocks))
      put({
        ...(ill.aspect !== undefined && { aspect: ill.aspect }),
        catalog: ill.agent,
        id: ill.itemId,
        afterParagraph: ill.afterParagraph,
        occurrence: 0,
        label: ill.label ?? "",
        url: ill.url,
        made: { agent: ill.agent, itemId: ill.itemId },
      })

  return buckets.size ? buckets : emptyIllustrations
}
