import type { MediaVariantTarget, NodeMedia } from "../media.ts"
import type { TimelineNode } from "../projection.ts"
import type { Revision } from "../revision.ts"
import type { Phase } from "../session.ts"
import { fieldMeta, type CompiledState, type FieldMeta } from "../state.ts"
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

/** Inline views that should mount at a specific turn node (excludes `dock` and `stage`). */
export const eligibleInlineViews = (
  views: readonly ViewSpec[] | undefined,
  at: ViewMountContext,
): readonly ViewSpec[] => {
  if (!views?.length) return []
  return views.filter((v) => {
    if (effectiveSurface(v) !== "inline") return false
    return viewMount(v, { applies: viewApplies(v, at), head: at.head, theater: at.theater }) === undefined
  })
}

/** Inline views mounted on a turn node excluding `latest` (which lives in the stable tail slot). */
export const eligibleNodeViews = (views: readonly ViewSpec[] | undefined, at: ViewMountContext): readonly ViewSpec[] =>
  eligibleInlineViews(views, at).filter((v) => effectiveResidency(v) !== "latest")

/** Inline `latest` views that should mount in the stable tail slot at the active branch head. */
export const eligibleLatestViews = (
  views: readonly ViewSpec[] | undefined,
  at: Omit<ViewMountContext, "head">,
): readonly ViewSpec[] => {
  if (!views?.length) return []
  return views.filter((v) => {
    if (effectiveSurface(v) !== "inline" || effectiveResidency(v) !== "latest") return false
    return viewMount(v, { applies: viewApplies(v, at), head: true, theater: at.theater }) === undefined
  })
}

/** Persistent `dock`, `stream` or `stage` views active at the branch head. */
export const eligibleSurfaceViews = (
  views: readonly ViewSpec[] | undefined,
  surface: "dock" | "stream" | "stage",
  at: Omit<ViewMountContext, "head">,
): readonly ViewSpec[] => {
  if (!views?.length) return []
  return views.filter((v) => {
    if (effectiveSurface(v) !== surface) return false
    return viewMount(v, { applies: viewApplies(v, at), head: true, theater: at.theater }) === undefined
  })
}

/** The `dock`, `stream` or `stage` views that mount on an empty story (`mountsOnEmpty`); `applicableViews`: the
 *  guarded views whose `when` holds on the card's starting state. */
export const eligibleEmptyViews = (
  views: readonly ViewSpec[] | undefined,
  surface: "dock" | "stream" | "stage",
  at: { readonly greetings: number; readonly applicableViews?: readonly string[] },
): readonly ViewSpec[] =>
  (views ?? []).filter((v) => effectiveSurface(v) === surface && mountsOnEmpty(v, at) && viewApplies(v, at))

/** Theater IDs claimed by any mounted view at the given node (including active dock/stage on head). */
export const claimedNodeTheaters = (
  views: readonly ViewSpec[] | undefined,
  at: ViewMountContext,
): ReadonlySet<string> => {
  const claimed = new Set<string>()
  if (!views?.length) return claimed
  for (const v of views) {
    if (!v.consumes?.length) continue
    const surface = effectiveSurface(v)
    if (surface !== "inline" && !at.head) continue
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

export const projectFrontendMedia = ({
  catalogs,
  nodeMedia,
  nodeId = 0,
  resolveTarget,
  resolveUrl,
}: ProjectMediaInput): FrontendSnapshot["media"] => {
  const resolveFor = (target: MediaVariantTarget): string | undefined =>
    resolveTarget ? resolveTarget(target) : resolveUrl?.(target.catalog, target.item)

  const catalogMap: Record<string, Record<string, ResolvedMediaItem>> = {}
  for (const cat of catalogs ?? []) {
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
    catalogMap[cat.id] = items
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

/** The run in flight as a view sees it: under `parentId` at the floor after `parentNumber` (0 for a root), its node
 *  once `pending` is written (`history.ts` `readerLine`), with what that node's facts emitted and told so far. */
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
  events: input.pending?.events ?? [],
  told: input.pending?.told ?? [],
})

/**
 * Shared interactivity rule across GUI and CLI: only active head persistent views
 * (`latest`, `dock`, `stream`, `stage`) accept RPC actions. Per-turn (`turn`/`past`) inline views are read-only.
 */
export const isViewInteractive = (
  view: Pick<ViewSpec, "surface" | "residency" | "consumes">,
  at: { readonly head: boolean; readonly busy?: boolean },
): boolean => at.head && !at.busy && (effectiveSurface(view) !== "inline" || effectiveResidency(view) === "latest")

export interface FrontendPreviewInput {
  readonly views: readonly ViewSpec[]
  readonly node: TimelineNode
  readonly theaters: readonly Theater[]
  readonly compiledState: CompiledState
  readonly names: Readonly<Record<string, string>>
  readonly catalogs?: readonly Catalog[]
  readonly head: boolean
  readonly opening?: boolean
  readonly history?: readonly TimelineNode[]
}

export interface FrontendViewReport {
  readonly id: string
  readonly label?: string
  /** Where the view mounts and the box it gets there (`resolveFrame`). */
  readonly frame: ResolvedFrame
  /** Which turns an inline view mounts on; a dock or a stage reads the newest turn and has none. */
  readonly residency?: ViewResidency
  readonly consumes: readonly string[]
  readonly eligible: boolean
  readonly mounted: boolean
  readonly reason?: MountReason
  readonly snapshot?: FrontendSnapshot
}

/** A preview has no story behind it: its snapshots name no revision a write could be checked against. */
const PREVIEW_REVISION = "preview"

export const previewFrontendViews = (input: FrontendPreviewInput): readonly FrontendViewReport[] => {
  const media = projectFrontendMedia({
    catalogs: input.catalogs,
    nodeMedia: input.node.media,
  })
  const state = input.node.latestContext?.state ?? input.node.state ?? {}
  const derived = input.node.latestContext?.derived ?? input.node.derived ?? {}
  const meta = fieldMeta(input.compiledState, state)
  const { line } = readerLine(input.history ?? [input.node])
  const turn = line.at(-1) ?? null

  const evaluated = input.views.map((view) => {
    const surface = effectiveSurface(view)
    const residency = effectiveResidency(view)
    const applies = viewApplies(view, input.node)
    const baseReason = viewMount(view, { applies, head: input.head, theater: input.node.theater })
    return { view, surface, residency, eligible: baseReason === undefined, baseReason }
  })

  const hasActiveStage = evaluated.some((e) => e.surface === "stage" && e.eligible)

  return evaluated.map(({ view, surface, residency, eligible, baseReason }) => {
    const reason: MountReason | undefined =
      baseReason ?? (hasActiveStage && surface !== "stage" ? "stage-takeover" : undefined)
    const mounted = reason === undefined
    const snapshot = mounted
      ? projectFrontendSnapshot({
          view,
          latest: input.head,
          interactive: isViewInteractive(view, { head: input.head }),
          status: { phase: "idle", busy: false, streaming: false, runId: null },
          revision: PREVIEW_REVISION,
          state,
          derived,
          meta,
          turn,
          ...(view.history !== undefined && { history: historyWindow(line, view.history) }),
          names: input.names,
          media,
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
