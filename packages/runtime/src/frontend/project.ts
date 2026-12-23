import type { MediaVariantTarget, NodeMedia } from "../media.ts"
import type { EmptyStory } from "../api.ts"
import type { TimelineNode } from "../projection.ts"
import type { Revision } from "../revision.ts"
import type { Phase } from "../session.ts"
import type { CompiledState } from "../state.ts"
import { fieldMeta, type FieldMeta } from "../state-meta.ts"
import type { Catalog, Theater } from "../theater.ts"
import { historyWindow, readerLine } from "./history.ts"
import type {
  CommittedTurnView,
  FrontendSnapshot,
  FrontendStatus,
  InFlightDraftView,
  ResolvedMediaItem,
} from "./protocol.ts"
import {
  effectiveResidency,
  effectiveSurface,
  mountsOnEmpty,
  resolveFrame,
  viewApplies,
  viewMount,
  type MountReason,
  type ResolvedFrame,
  type ViewResidency,
  type ViewSpec,
} from "./schema.ts"

export interface ViewMountContext {
  readonly head: boolean
  readonly theater: Readonly<Record<string, unknown>>
  readonly applicableViews?: readonly string[]
}

const mountableViews = (
  views: readonly ViewSpec[] | undefined,
  at: ViewMountContext,
  match: (v: ViewSpec) => boolean,
): readonly ViewSpec[] =>
  views?.length
    ? views.filter(
        (v) =>
          match(v) && viewMount(v, { applies: viewApplies(v, at), head: at.head, theater: at.theater }) === undefined,
      )
    : []

/** Inline views that should mount at a specific turn node (excludes `dock` and `stage`). */
export const eligibleInlineViews = (
  views: readonly ViewSpec[] | undefined,
  at: ViewMountContext,
): readonly ViewSpec[] => mountableViews(views, at, (v) => effectiveSurface(v) === "inline")

/** Inline views mounted on a turn node excluding `latest` (which lives in the stable tail slot). */
export const eligibleNodeViews = (views: readonly ViewSpec[] | undefined, at: ViewMountContext): readonly ViewSpec[] =>
  mountableViews(views, at, (v) => effectiveSurface(v) === "inline" && effectiveResidency(v) !== "latest")

/** Inline `latest` views that should mount in the stable tail slot at the active branch head. */
export const eligibleLatestViews = (
  views: readonly ViewSpec[] | undefined,
  at: Omit<ViewMountContext, "head">,
): readonly ViewSpec[] =>
  mountableViews(
    views,
    { ...at, head: true },
    (v) => effectiveSurface(v) === "inline" && effectiveResidency(v) === "latest",
  )

/** Persistent `dock`, `stream` or `stage` views active at the branch head. */
export const eligibleSurfaceViews = (
  views: readonly ViewSpec[] | undefined,
  surface: "dock" | "stream" | "stage",
  at: Omit<ViewMountContext, "head">,
): readonly ViewSpec[] => mountableViews(views, { ...at, head: true }, (v) => effectiveSurface(v) === surface)

/** The `dock`, `stream` or `stage` views that mount on an empty story (`mountsOnEmpty`); `applicableViews`: the
 *  guarded views whose `when` holds on the card's starting state (`StoryTimeline.empty`). */
export const eligibleEmptyViews = (
  views: readonly ViewSpec[] | undefined,
  surface: "dock" | "stream" | "stage",
  at: { readonly applicableViews?: readonly string[] },
): readonly ViewSpec[] =>
  (views ?? []).filter((v) => effectiveSurface(v) === surface && mountsOnEmpty(v) && viewApplies(v, at))

/** The `dock`, `stream` or `stage` views the reader mounts where its story stands: at the head node, or with none (an
 *  empty story) the ones that mount there. Every host asks this one question (client shell, CLI preview). */
export const eligibleHeadViews = (
  views: readonly ViewSpec[] | undefined,
  surface: "dock" | "stream" | "stage",
  at: {
    readonly head: Omit<ViewMountContext, "head"> | undefined
    readonly empty?: EmptyStory
  },
): readonly ViewSpec[] =>
  at.head ? eligibleSurfaceViews(views, surface, at.head) : eligibleEmptyViews(views, surface, at.empty ?? {})

/** Theater IDs claimed by any mounted view at the given node (including an active dock, stream or stage on head). With a
 *  stream drawing the reading flow at the head, no inline view mounts there to claim one. */
export const claimedNodeTheaters = (
  views: readonly ViewSpec[] | undefined,
  at: ViewMountContext,
): ReadonlySet<string> => {
  const claimed = new Set<string>()
  if (!views?.length) return claimed
  const streamed = at.head && eligibleSurfaceViews(views, "stream", at).length > 0
  for (const v of views) {
    if (!v.consumes?.length) continue
    const surface = effectiveSurface(v)
    if (surface !== "inline" && !at.head) continue
    if (surface === "inline" && streamed) continue
    if (viewMount(v, { applies: viewApplies(v, at), head: at.head, theater: at.theater }) === undefined) {
      for (const id of v.consumes) claimed.add(id)
    }
  }
  return claimed
}

export interface ProjectMediaInput {
  readonly catalogs?: readonly Catalog[]
  readonly nodeMedia?: NodeMedia
  readonly nodeId?: number
  readonly resolveTarget?: (target: MediaVariantTarget) => string | undefined
  readonly resolveUrl?: (catalog: string, item: string) => string | undefined
}

const EMPTY_CATALOGS: Readonly<Record<string, Readonly<Record<string, ResolvedMediaItem>>>> = {}
const catalogMapCache = new WeakMap<
  readonly Catalog[],
  {
    readonly resolver: unknown
    readonly nodeId: number
    readonly map: Readonly<Record<string, Readonly<Record<string, ResolvedMediaItem>>>>
  }
>()

export const projectFrontendMedia = ({
  catalogs,
  nodeMedia,
  nodeId = 0,
  resolveTarget,
  resolveUrl,
}: ProjectMediaInput): FrontendSnapshot["media"] => {
  const resolveFor = (target: MediaVariantTarget): string | undefined =>
    resolveTarget ? resolveTarget(target) : resolveUrl?.(target.catalog, target.item)

  const resolver = resolveTarget ?? resolveUrl
  let catalogMap: Readonly<Record<string, Readonly<Record<string, ResolvedMediaItem>>>> = EMPTY_CATALOGS
  if (catalogs?.length) {
    const hit = catalogMapCache.get(catalogs)
    if (hit && hit.resolver === resolver && hit.nodeId === nodeId) {
      catalogMap = hit.map
    } else {
      const built: Record<string, Record<string, ResolvedMediaItem>> = {}
      for (const cat of catalogs) {
        const items: Record<string, ResolvedMediaItem> = {}
        for (const item of cat.items) {
          const src = resolveFor({ kind: "illustration", nodeId, catalog: cat.id, item: item.id })
          items[item.id] = {
            id: item.id,
            label: item.label ?? item.id,
            ...(src !== undefined ? { src } : {}),
            ...(item.aspect !== undefined ? { aspect: item.aspect } : {}),
            ...(item.focus !== undefined ? { focus: [item.focus[0], item.focus[1]] as const } : {}),
          }
        }
        built[cat.id] = items
      }
      catalogMapCache.set(catalogs, { resolver, nodeId, map: built })
      catalogMap = built
    }
  }

  const portraits: Record<string, ResolvedMediaItem> = {}
  for (const p of nodeMedia?.portraits ?? []) {
    const base = catalogMap[p.catalog]?.[p.item]
    const src = resolveFor({ kind: "portrait", slot: p.id, catalog: p.catalog, item: p.item })
    portraits[p.id] = {
      id: p.item,
      label: base?.label ?? p.item,
      ...(src !== undefined ? { src } : {}),
      ...(base?.aspect !== undefined ? { aspect: base.aspect } : {}),
      ...(base?.focus !== undefined ? { focus: [base.focus[0], base.focus[1]] as const } : {}),
    }
  }

  const bgm = nodeMedia?.bgm
    ? (() => {
        const base = catalogMap[nodeMedia.bgm.catalog]?.[nodeMedia.bgm.id]
        const src = resolveFor({ kind: "bgm", nodeId, catalog: nodeMedia.bgm.catalog, item: nodeMedia.bgm.id })
        return {
          id: nodeMedia.bgm.id,
          label: base?.label ?? nodeMedia.bgm.id,
          ...(src !== undefined ? { src } : {}),
        }
      })()
    : undefined

  return {
    portraits,
    ...(bgm ? { bgm } : {}),
    catalogs: catalogMap,
  }
}

export interface ProjectSnapshotInput {
  readonly view: Pick<ViewSpec, "id" | "surface" | "consumes">
  readonly latest: boolean
  readonly interactive: boolean
  readonly status: FrontendStatus
  readonly revision: Revision
  readonly state: unknown
  readonly derived?: Readonly<Record<string, unknown>>
  readonly meta?: Readonly<Record<string, FieldMeta>>
  readonly turn: CommittedTurnView | null
  readonly draft?: InFlightDraftView | null
  /** The whole committed line up to `turn`, for a view that declares `history`: the host cuts its window and keeps
   *  it by deltas (history.ts). */
  readonly history?: readonly CommittedTurnView[]
  readonly names?: Readonly<Record<string, string>>
  readonly media?: FrontendSnapshot["media"]
  readonly composer?: { readonly text: string; readonly note: string }
  readonly scheme?: "light" | "dark"
}

export const projectFrontendSnapshot = (input: ProjectSnapshotInput): FrontendSnapshot => {
  const singleConsumed = input.view.consumes?.length === 1 ? input.view.consumes[0] : undefined
  const value = singleConsumed !== undefined ? input.turn?.theaters[singleConsumed] : undefined
  return {
    view: {
      id: input.view.id,
      surface: effectiveSurface(input.view),
      latest: input.latest,
      interactive: input.interactive,
    },
    revision: input.revision,
    status: input.status,
    state: input.state ?? {},
    derived: input.derived ?? {},
    meta: input.meta ?? {},
    ...(value !== undefined && { value }),
    turn: input.turn,
    draft: input.draft ?? null,
    ...(input.history !== undefined && { history: input.history }),
    names: input.names ?? {},
    media: input.media ?? { portraits: {}, catalogs: {} },
    composer: input.composer ?? { text: "", note: "" },
    theme: { scheme: input.scheme ?? "light" },
  }
}

/** A view's snapshot where a story stands, as every host assembles it (the client's reader, the CLI preview, an SDK
 *  host): on a node, its state, derived and media; on an empty story (no node), the starting state the story's timeline
 *  gives (`empty`), else the state's initial. */
export interface SnapshotAtInput extends Omit<ProjectSnapshotInput, "state" | "derived" | "meta" | "media"> {
  readonly node: TimelineNode | undefined
  readonly compiledState?: CompiledState
  readonly empty?: EmptyStory
  readonly catalogs?: readonly Catalog[]
  /** A catalog item's address for the page (projectFrontendMedia). */
  readonly resolveTarget?: (target: MediaVariantTarget) => string | undefined
}
export const snapshotAt = ({ node, compiledState, empty, catalogs, resolveTarget, ...rest }: SnapshotAtInput) => {
  const state = node ? (node.state ?? {}) : (empty?.state ?? compiledState?.initial ?? {})
  return projectFrontendSnapshot({
    ...rest,
    state,
    derived: node ? (node.derived ?? {}) : (empty?.derived ?? {}),
    meta: compiledState ? fieldMeta(compiledState, state) : {},
    media: projectFrontendMedia({
      catalogs,
      nodeMedia: node?.media,
      ...(node && { nodeId: node.id }),
      ...(resolveTarget && { resolveTarget }),
    }),
  })
}

/** The run in flight as a view sees it: under `parentId` at the floor after `parentNumber` (0 for a root), its node
 *  once `pending` is written (`history.ts` `readerLine`), with the state that node leaves and what its facts emitted
 *  and told so far. */
export const inFlightDraft = (input: {
  readonly runId: string
  readonly phase: Phase
  readonly parentId: number | null
  readonly parentNumber: number
  readonly input: { readonly text: string; readonly note?: string }
  readonly text: string
  readonly pending?: TimelineNode
}): InFlightDraftView => ({
  runId: input.runId,
  parentId: input.parentId,
  targetNumber: input.parentNumber + 1,
  phase: input.phase,
  input: { text: input.input.text, ...(input.input.note ? { note: input.input.note } : {}) },
  text: input.text,
  nodeId: input.pending?.id ?? null,
  state: input.pending?.state ?? null,
  derived: input.pending ? (input.pending.derived ?? {}) : null,
  events: input.pending?.events ?? [],
  told: input.pending?.told ?? [],
})

/**
 * Shared interactivity rule across GUI and CLI: only active head persistent views
 * (`latest`, `dock`, `stream`, `stage`) accept RPC actions. Per-turn (`turn`/`past`) inline views are read-only.
 * It is where the view stands, never whether a run is in flight: that is the status's `busy`.
 */
export const isViewInteractive = (
  view: Pick<ViewSpec, "surface" | "residency" | "consumes">,
  at: { readonly head: boolean },
): boolean => at.head && (effectiveSurface(view) !== "inline" || effectiveResidency(view) === "latest")

export interface FrontendPreviewInput {
  readonly views: readonly ViewSpec[]
  /** The turn read; none for an empty story, read on the card's starting state before its first turn. */
  readonly node?: TimelineNode
  readonly theaters: readonly Theater[]
  readonly compiledState: CompiledState
  readonly names: Readonly<Record<string, string>>
  readonly catalogs?: readonly Catalog[]
  readonly head: boolean
  readonly history?: readonly TimelineNode[]
  /** The empty story's guarded views that hold (`StoryTimeline.empty`), read for an empty story. */
  readonly empty?: EmptyStory
}

export interface FrontendViewReport {
  readonly id: string
  readonly label?: string
  /** Where the view mounts and the box it gets there (`resolveFrame`). */
  readonly frame: ResolvedFrame
  /** Which turns an inline view mounts on; a dock, a stream or a stage reads the newest turn and has none. */
  readonly residency?: ViewResidency
  readonly consumes: readonly string[]
  readonly eligible: boolean
  readonly mounted: boolean
  readonly reason?: MountReason
  readonly snapshot?: FrontendSnapshot
}

/** A preview has no story behind it: its snapshots name no revision a write could be checked against. */
const PREVIEW_REVISION = "preview"

/** Each view at a node, or on an empty story (no `node`), as the reader mounts it: by the predicates the client's shell
 *  reads (`viewMount`, `mountsOnEmpty`), a stage taking the reader from every other view and a stream the reading flow
 *  from the inline ones. */
export const previewFrontendViews = (input: FrontendPreviewInput): readonly FrontendViewReport[] => {
  const node = input.node
  const { line } = readerLine(input.history ?? (node ? [node] : []), undefined, { catalogs: input.catalogs ?? [] })
  const turn = line.at(-1) ?? null
  const head = node ? input.head : true
  const empty = input.empty ?? {}

  const evaluated = input.views.map((view) => {
    const surface = effectiveSurface(view)
    const residency = effectiveResidency(view)
    const baseReason: MountReason | undefined = node
      ? viewMount(view, { applies: viewApplies(view, node), head, theater: node.theater })
      : !mountsOnEmpty(view)
        ? "not-on-empty"
        : viewApplies(view, empty)
          ? undefined
          : "guard-false"
    return { view, surface, residency, eligible: baseReason === undefined, baseReason }
  })

  const staged = evaluated.some((e) => e.surface === "stage" && e.eligible)
  const streamed = evaluated.some((e) => e.surface === "stream" && e.eligible)

  return evaluated.map(({ view, surface, residency, eligible, baseReason }) => {
    const reason: MountReason | undefined =
      baseReason ??
      (staged && surface !== "stage"
        ? "stage-takeover"
        : streamed && surface === "inline"
          ? "stream-takeover"
          : undefined)
    const mounted = reason === undefined
    const snapshot = mounted
      ? snapshotAt({
          view,
          node,
          compiledState: input.compiledState,
          ...(input.empty && { empty: input.empty }),
          ...(input.catalogs && { catalogs: input.catalogs }),
          latest: head,
          interactive: isViewInteractive(view, { head }),
          status: { phase: "idle", busy: false, streaming: false, runId: null },
          revision: PREVIEW_REVISION,
          turn,
          ...(view.history !== undefined && { history: historyWindow(line, view.history) }),
          names: input.names,
        })
      : undefined
    return {
      id: view.id,
      ...(view.label ? { label: view.label } : {}),
      frame: resolveFrame(view),
      ...(surface === "inline" ? { residency } : {}),
      consumes: view.consumes ?? [],
      eligible,
      mounted,
      ...(reason ? { reason } : {}),
      ...(snapshot ? { snapshot } : {}),
    }
  })
}

/** A view's place and box as an author reads it: `inline/turn, height 168px`, `side dock, width 340px, weight 1`,
 *  `stage`. */
export const formatPlacement = (frame: ResolvedFrame, residency?: ViewResidency): string => {
  if (frame.surface === "stage" || frame.surface === "stream") return frame.surface
  if (frame.surface === "inline")
    return `inline/${residency}, ${"aspect" in frame ? `aspect ${Number(frame.aspect.toFixed(3))}` : `height ${frame.height}px`}`
  const extent = "width" in frame ? `width ${frame.width}px` : `height ${frame.height}px`
  return `${frame.dock} dock, ${extent}, weight ${frame.weight}`
}

export const formatFrontendPreview = (reports: readonly FrontendViewReport[]): string =>
  reports
    .map((r) => {
      const head = `${r.id}${r.label ? ` (${r.label})` : ""} [${formatPlacement(r.frame, r.residency)}]`
      if (!r.mounted) return `${head}: not mounted (${r.reason})`
      const consumed = r.consumes.length ? ` consumes=[${r.consumes.join(", ")}]` : ""
      return `${head}: mounted${consumed}`
    })
    .join("\n")
