import { type ResourceId, entryResourceId } from "./ids.ts"
import type { ExecutionMode } from "./plan.ts"
// Resource identity, immutable deliveries and request-local residency. Story unlocks are
// resolved by derived.ts; a lookup can only see this already-authorized resource set.
import type { State as Paths } from "./cond.ts"
import type { Lore } from "./lore.ts"
import type { PackEntry } from "./layer.ts"
import type { PlayerCatalogItem } from "./projection.ts"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
export { policy } from "./lore.ts"
import { policy, fixedPosition, maxLayerById, sectionTitle, type Disclosure, type ContextPolicy } from "./lore.ts"
import { countOccurrences, termsOf } from "./context-search.ts"

export type Source = "card" | "pack"
export interface DeliverySnapshot {
  readonly resourceId: ResourceId
  readonly revision: string
  readonly title: string
  readonly text: string
  readonly source: Source
  readonly residency: "permanent" | "window" | "turn"
  readonly superseded?: string
}
export interface Resource extends DeliverySnapshot {
  summary?: string
  judge?: string // an on_demand entry's surfacing criterion: the decision model's question, shown in the lookup catalog
  access: { model: boolean; player: boolean }
  activation: "always" | "on_demand"
  position?: "head" | "tail"
  disclosures: readonly Disclosure[]
  of?: ResourceId // a section's entry resource (`card:<entry>` or `pack:<row>/<entry>`); never frozen into the snapshot
}
const encoder = new TextEncoder()
const sha256Hex = (text: string): string => bytesToHex(sha256(encoder.encode(text)))
const loreRevCache = new WeakMap<readonly string[], Map<number, { text: string; rev: string }>>()
const sectionRevCache = new WeakMap<{ readonly text: string }, { text: string; rev: string }>()
const packResourcesCache = new WeakMap<PackEntry, readonly Resource[]>()

export const revision = (value: unknown): string =>
  sha256Hex(
    JSON.stringify(value, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  )
export const layerSeparator = "\n\n"
export const loreResource = (
  entry: ContextPolicy & {
    id: string
    title?: string
    summary?: string
    judge?: string
    source?: "card" | "pack"
    position?: "head" | "tail"
    layers: readonly string[]
  },
  depth: number,
): Resource => {
  const source = entry.source ?? "card"
  const text = entry.layers.slice(0, depth).join(layerSeparator)
  let byDepth = loreRevCache.get(entry.layers)
  let cached = byDepth?.get(depth)
  if (!cached || cached.text !== text) {
    cached = { text, rev: revision({ text, depth }) }
    if (!byDepth) {
      byDepth = new Map()
      loreRevCache.set(entry.layers, byDepth)
    }
    byDepth.set(depth, cached)
  }
  const title = entry.title?.trim() ?? ""
  const summary = entry.summary?.trim()
  const judge = entry.judge?.trim()
  return {
    resourceId: entryResourceId(source, entry.id),
    revision: cached.rev,
    title,
    ...(summary ? { summary } : {}),
    ...(judge ? { judge } : {}),
    text,
    source,
    ...policy(source, entry),
    position: entry.position,
    disclosures:
      !entry.position && source === "card"
        ? Array.from({ length: depth }, (_, i) => ({ id: entry.id, layer: i + 1 }))
        : [],
  }
}
/** Sections are on-demand resources, never player-readable or disclosive; the entry remains unchanged. */
export const sectionResources = (
  entry: ContextPolicy & {
    id: string
    source?: "card" | "pack"
    sections?: readonly { id: string; title?: string; text: string }[]
  },
  depth: number,
): Resource[] => {
  const source = entry.source ?? "card"
  const p = policy(source, entry)
  return depth < 1
    ? []
    : (entry.sections ?? []).map((x) => {
        const explicitTitle = x.title?.trim()
        let cached = sectionRevCache.get(x)
        if (!cached || cached.text !== x.text) {
          cached = { text: x.text, rev: revision({ text: x.text }) }
          sectionRevCache.set(x, cached)
        }
        return {
          resourceId: entryResourceId(source, entry.id, x.id),
          revision: cached.rev,
          title: explicitTitle ?? "",
          text: x.text,
          source,
          access: { model: p.access.model || p.activation === "on_demand", player: false },
          activation: "on_demand",
          residency: p.residency,
          disclosures: [],
          of: entryResourceId(source, entry.id),
        }
      })
}
/** Static faces in the standing head count as held without a journal delivery. */
const inStandingHead = (r: Pick<Resource, "position">) => r.position === "head"

export const turnDeliveries = (resources: readonly Resource[], selected: readonly Resource[]) => [
  ...resources.filter(
    (r) => r.source === "card" && !r.position && r.access.model && r.activation === "always" && r.text.trim(),
  ),
  ...selected.filter((r) => !r.position),
]

export const freeze = (r: Resource, previous?: DeliverySnapshot): DeliverySnapshot => ({
  resourceId: r.resourceId,
  revision: r.revision,
  title: r.title,
  text: r.text,
  source: r.source,
  residency: r.residency,
  ...(previous && previous.revision !== r.revision ? { superseded: previous.revision } : {}),
})
export const catalogEntry = (r: Resource): PlayerCatalogItem => {
  const title = r.title.slice(0, 160)
  const summary = r.summary?.replace(/\s+/g, " ").slice(0, 240)
  return {
    resourceId: r.resourceId,
    title,
    ...(summary && { summary }),
    category: r.source === "pack" ? r.resourceId.slice(5).split("/")[0] : "card",
    source: r.source,
    available: true,
  }
}
/** The latest actually injected snapshot per identity; a logical ID alone never means resident. */
export const latest = (snapshots: readonly DeliverySnapshot[]) => [
  ...new Map(snapshots.map((s) => [s.resourceId, s])).values(),
]
/** Permanent deliveries survive, turn deliveries do not, and only each resource's latest revision can reside. */
export const residentOn = (
  path: readonly { deliveries: readonly DeliverySnapshot[] }[],
  start: number,
): DeliverySnapshot[] => {
  const last = new Map<string, { snap: DeliverySnapshot; at: number }>()
  path.forEach((t, i) => {
    for (const d of t.deliveries) last.set(d.resourceId, { snap: d, at: i })
  })
  return [...last.values()]
    .filter(({ snap, at }) => snap.residency === "permanent" || (snap.residency === "window" && at >= start))
    .map(({ snap }) => snap)
}

/** A catalog line gives an entry's id, title, summary, residency and unread sections. */
interface CatalogLabel {
  resourceId: string
  title: string
  summary?: string
}
export interface Unit extends CatalogLabel {
  judge?: string // an unread face's author criterion (decision.ts asks it in place of the title)
  resident?: boolean
  sections?: readonly CatalogLabel[]
}
/** Internal quick-triage subjects. Excerpts stay out of catalog, search and host-tool results. */
interface RetrievalLabel extends CatalogLabel {
  excerpt?: string
}
export interface RetrievalUnit extends Unit {
  excerpt?: string
  sections?: readonly RetrievalLabel[]
}
/** What lookup can read this turn: the whole pool when it fits, else counts, the judged entries the budget holds (a
 *  judge is a criterion no search term meets: it stays out of the index) and the top 8 input matches. */
export type Catalog =
  | { complete: true; units: Unit[] }
  | { complete: false; counts: Partial<Record<Source, number>>; judged: Unit[]; matched: Unit[] }
// Catalog budgets limit the slow prompt display. Decision requests have separate limits in lookup-triage.ts.
const CATALOG_UNITS = 256
/** A direct lookup sees only what this lists, so it holds 240 entries with 100-character summaries (#366). The agent
 *  loop searches for the rest and stays short, as each of its steps resends the list. */
export const CATALOG_CHARS: Record<ExecutionMode, number> = { direct: 36_000, agent: 7_600 }
const headOf = (u: { title: string; summary?: string }) => [u.title, u.summary].filter(Boolean).join(" — ")
/** The bar ends the ID: with only a space there, models copy the title into the resource ID. */
const catalogLine = (id: string, detail: string) => (detail ? `${id} | ${detail}` : id)
const lineOf = (u: Unit) =>
  [
    catalogLine(
      u.resourceId,
      [headOf(u), u.resident ? "(resident: sections only)" : u.judge && `[judge: ${u.judge}]`]
        .filter(Boolean)
        .join(" "),
    ),
    ...(u.sections ?? []).map((x) => `  ${catalogLine(x.resourceId, sectionTitle(u.title, x.title))}`),
  ].join("\n")
/** The catalog as the LLM loop's first request reads it (and `card view --stage lookup`). */
export const catalogBlock = (c: Catalog) =>
  c.complete
    ? [`Available (${c.units.length}, complete):`, ...c.units.map(lineOf)].join("\n")
    : [
        `${Object.values(c.counts).reduce((n, x) => n + x, 0)} entries available, too many to list. By source: ${Object.entries(
          c.counts,
        )
          .map(([s, n]) => `${n} from ${s}`)
          .join(", ")}`,
        ...(c.judged.length ? ["With a judge:", ...c.judged.map(lineOf)] : []),
        ...(c.matched.length ? ["Matching <input>:", ...c.matched.map(lineOf)] : []),
      ].join("\n")

/** A recall scope lists each permitted resource ID explicitly, including readable sections. */
export const contextLookup = (
  resources: readonly Resource[],
  injected: readonly DeliverySnapshot[],
  scope?: ReadonlySet<string>,
) => {
  const byId = new Map<string, Resource>(resources.map((r) => [r.resourceId, r]))
  const sectionsByParent = new Map<string, Resource[]>()
  for (const r of resources) if (r.of) sectionsByParent.set(r.of, [...(sectionsByParent.get(r.of) ?? []), r])
  const emptyModelFace = (r: Resource) => !r.of && r.access.model && !r.text.trim()
  const preheld = resources.filter((r) => inStandingHead(r) || emptyModelFace(r))
  const held = new Map([...injected, ...preheld].map((s) => [s.resourceId, s]))
  const delivered: DeliverySnapshot[] = []
  const disclosures: Disclosure[] = []
  const unheld = (r: Resource) => held.get(r.resourceId)?.revision !== r.revision
  const accessible = (r: Resource) => r.access.model || !unheld(r)
  const inScope = (id: string) => !scope || scope.has(id)
  const open = (r: Resource) => {
    if (!r.access.model || r.activation !== "on_demand" || !inScope(r.resourceId)) return false
    if (!r.of) return true
    const parent = byId.get(r.of)
    return !!parent && inScope(r.of) && accessible(parent)
  }
  /** An entry's sections not in this request: its directory, on the lookup side only (§3), never in a snapshot. */
  const sectionsOf = (id: string) => {
    const list = sectionsByParent.get(id)
    return list ? list.filter((x) => open(x) && unheld(x)) : []
  }
  const directory = (xs: readonly Resource[]) =>
    xs.map((x) => ({ resourceId: x.resourceId, title: x.title.slice(0, 160) }))
  const isReadableEntry = (r: Resource) =>
    !r.of && accessible(r) && ((open(r) && unheld(r)) || sectionsOf(r.resourceId).length > 0)
  /** The search units: an entry (never a section) whose own face is unread, or that still has an unread section. */
  const readable = () => resources.filter(isReadableEntry)
  const indexEntry = (r: Resource) => {
    const sections = sectionsOf(r.resourceId)
    return {
      r,
      sections,
      name: r.resourceId.toLowerCase().replace(/^.*[:/]/, ""),
      anchor: [r.resourceId, r.title, ...(r.summary ? [r.summary] : [])].join("\n").toLowerCase(),
      // a resident face is already in the request: only its name and its unread sections can match
      text: [
        ...(unheld(r) ? [r.text] : []),
        ...sections.map((x) => (x.text.startsWith(x.title) ? x.text : `${x.title}\n${x.text}`)),
      ]
        .join("\n")
        .toLowerCase(),
    }
  }
  const buildSearchIndex = () => readable().map(indexEntry)
  let searchIndex: ReturnType<typeof buildSearchIndex> | undefined
  const updateSearchIndex = (affectedIds: ReadonlySet<string>) => {
    if (!searchIndex || !affectedIds.size) return
    const next: ReturnType<typeof buildSearchIndex> = []
    for (const entry of searchIndex) {
      const id = entry.r.resourceId
      if (!affectedIds.has(id)) next.push(entry)
      else if (isReadableEntry(entry.r)) next.push(indexEntry(entry.r))
    }
    searchIndex = next
  }
  const search = (query: string, scope: "all" | Source = "all", limit = 8) => {
    const pool = (searchIndex ??= buildSearchIndex()).filter(({ r }) => scope === "all" || r.source === scope)
    const phrase = query.trim().toLowerCase()
    const haystacks = pool.flatMap((x) => [x.anchor, x.text])
    const terms = termsOf(query, haystacks)
    // Break ties by rarity in the visible pool before counting repeated mentions.
    const matches = terms.map((t) => new Set(pool.filter((x) => x.anchor.includes(t) || x.text.includes(t))))
    const score = (x: (typeof pool)[number]) => [
      terms.filter((t) => x.anchor.includes(t)).length,
      Number(x.name === phrase || x.r.title.toLowerCase() === phrase),
      terms.filter((t) => x.name.startsWith(t)).length,
      Number(x.anchor.includes(phrase)),
      terms.filter((t) => x.text.includes(t)).length,
      Number(x.text.includes(phrase)),
      matches.reduce((n, entries) => n + (entries.has(x) ? 1 / entries.size : 0), 0),
      terms.reduce((n, t) => n + countOccurrences(x.text, t), 0),
    ]
    const hit = (x: Resource) => terms.some((t) => `${x.title}\n${x.text}`.toLowerCase().includes(t))
    return pool
      .filter((x) => matches.some((entries) => entries.has(x)))
      .map((x) => ({ ...x, s: score(x) }))
      .sort((a, b) => b.s.reduce((d, n, i) => d || n - a.s[i], 0))
      .slice(0, limit)
      .map(({ r, sections }) => {
        const summary = r.summary?.replace(/\s+/g, " ").slice(0, 240)
        return {
          title: r.title.slice(0, 160),
          ...(summary ? { summary } : {}),
          source: r.source,
          resourceId: r.resourceId,
          revision: r.revision,
          ...(held.has(r.resourceId) && unheld(r) ? { supersedes: held.get(r.resourceId)!.revision } : {}),
          ...(unheld(r) && r.judge ? { judge: r.judge } : {}),
          ...(unheld(r) ? {} : { resident: true as const }), // only its sections are left to read
          // ponytail: every unread section, bounded by lint's 8 per entry; page them when an entry may hold more
          ...(sections.length
            ? { sections: directory([...sections.filter(hit), ...sections.filter((x) => !hit(x))]) }
            : {}),
        }
      })
  }
  /** Lookup gets the frozen face plus its current unread directory. */
  const told = (s: DeliverySnapshot) => ({ ...s, sections: directory(sectionsOf(s.resourceId)) })
  /** Pure delivery planner (zero side effects): validates authorization, auto-includes unheld parent faces, and enforces the 8-resource cap. */
  const planDeliveries = (refs: readonly string[]) => {
    const ids = [...new Set(refs)]
    const selected: Resource[] = []
    for (const id of ids) {
      const r = byId.get(id)
      if (!r || !open(r))
        return {
          ok: false as const,
          code: "unavailable_resource",
          message: `${id}: unavailable; search for accessible resources.`,
        }
      // A section supplements its entry, never goes on alone: an entry not in the request comes first (§3).
      const face = r.of === undefined ? undefined : byId.get(r.of)
      if (face && unheld(face) && !selected.includes(face)) selected.push(face)
      if (!selected.includes(r)) selected.push(r)
    }
    if (selected.length > 8)
      return {
        ok: false as const,
        code: "too_many_refs",
        message: "Read at most 8 resources per call; a section's entry counts when it is not resident.",
      }
    return { ok: true as const, value: selected }
  }
  /** Deliver up to 8 resources on the lookup path (pre-turn decision, object, or code-mode commit). */
  const read = (refs: readonly string[]) => {
    const planned = planDeliveries(refs)
    if (!planned.ok) return planned
    const affected = new Set<string>()
    const results = planned.value.map((r) => {
      const previous = held.get(r.resourceId)
      if (previous?.revision === r.revision) return { resourceId: r.resourceId, revision: r.revision, resident: true }
      const snapshot = freeze(r, previous)
      held.set(r.resourceId, snapshot)
      affected.add(r.of ?? r.resourceId)
      delivered.push(snapshot)
      disclosures.push(...r.disclosures)
      return snapshot
    })
    updateSearchIndex(affected)
    // an entry's unread sections ride on its result, after the whole call, never on the frozen snapshot
    return {
      ok: true as const,
      value: results.map((x) => {
        const xs = sectionsOf(x.resourceId)
        return xs.length ? { ...x, sections: directory(xs) } : x
      }),
    }
  }
  const label = (r: Resource): CatalogLabel => {
    const summary = r.summary?.replace(/\s+/g, " ").slice(0, 240)
    return { resourceId: r.resourceId, title: r.title.slice(0, 160), ...(summary && { summary }) }
  }
  const describeUnits = (describe: (r: Resource) => RetrievalLabel): RetrievalUnit[] =>
    readable().map((r) => {
      const xs = sectionsOf(r.resourceId)
      return {
        ...describe(r),
        ...(unheld(r) ? r.judge && { judge: r.judge } : { resident: true as const }),
        ...(xs.length > 0 ? { sections: xs.map(describe) } : {}),
      }
    })
  const units = (): Unit[] => describeUnits(label)
  /** Private quick-triage subjects, with bounded excerpts kept out of host-facing catalog and search results. */
  const retrievalUnits = (): RetrievalUnit[] =>
    describeUnits((r) => {
      const item: RetrievalLabel = label(r)
      if (!item.summary && !r.judge) item.excerpt = r.text.replace(/\s+/g, " ").trim().slice(0, 120)
      return item
    })
  const catalog = (query: string, execution: ExecutionMode): Catalog => {
    const pool = readable()
    const all = units()
    const n = all.reduce((n, u) => n + (u.resident ? 0 : 1) + (u.sections?.length ?? 0), 0)
    if (n <= CATALOG_UNITS && all.map(lineOf).join("\n").length <= CATALOG_CHARS[execution])
      return { complete: true, units: all }
    const counts: Partial<Record<Source, number>> = {}
    for (const r of pool) counts[r.source] = (counts[r.source] ?? 0) + 1
    let room = CATALOG_CHARS[execution] // judged entries in order, until one no longer fits
    const judged = all.filter((u) => u.judge && (room -= lineOf(u).length + 1) >= 0)
    const matched = query.trim() ? search(query).filter((x) => !judged.some((u) => u.resourceId === x.resourceId)) : []
    return { complete: false, counts, judged, matched }
  }
  /** Strictly read-only peek over authorized resources (up to 8 IDs): zero delivery or disclosure side effects. */
  const peek = (refs: readonly string[]) => {
    const ids = [...new Set(refs)]
    if (ids.length > 8)
      return {
        ok: false as const,
        code: "too_many_refs",
        message: "Read at most 8 resources per call.",
      }
    const out: Record<string, string> = {}
    for (const id of ids) {
      const r = byId.get(id)
      if (!r || !open(r))
        return {
          ok: false as const,
          code: "unavailable_resource",
          message: `${id}: unavailable; search for accessible resources.`,
        }
      out[id] = r.text
    }
    return { ok: true as const, value: out }
  }
  return {
    snapshot: () => {
      const frozen = contextLookup(resources, [...injected, ...delivered], scope && new Set(scope))
      return { units: frozen.units, catalog: frozen.catalog, search: frozen.search, peek: frozen.peek }
    },
    readable,
    units,
    retrievalUnits,
    search,
    catalog,
    planDeliveries,
    read,
    peek,
    told,
    delivered,
    disclosures,
  }
}

/** Materialize unlocked lore and pack entries before applying reader permissions. */
export const resourcesAt = ({
  lore: I,
  state: s,
  seen,
  packs,
}: {
  lore: Lore<Paths, readonly string[]>
  state: Paths
  seen: readonly Disclosure[]
  packs: readonly PackEntry[]
}): Resource[] => {
  const maxLayer = seen.length ? maxLayerById(seen) : undefined
  const entries: Resource[] = I.entries.flatMap((e) => {
    const depth = I.currentWithDepth(e, s, maxLayer?.get(e.id) ?? 0)
    if (!depth) return []
    return [loreResource(e, depth), ...sectionResources(e, depth)]
  })
  for (const e of packs) {
    let cached = packResourcesCache.get(e)
    if (!cached) {
      const packEntry = { ...e, source: "pack" as const, position: fixedPosition(e), layers: [e.text] }
      cached = [loreResource(packEntry, 1), ...sectionResources(packEntry, 1)]
      packResourcesCache.set(e, cached)
    }
    entries.push(...cached)
  }
  return [...new Map(entries.map((r) => [r.resourceId, r])).values()]
}
