// A card's views in a page of your own when view scripts are already compiled (for example from a tavern's `CardView`)
// or written in plain JavaScript: zero TypeScript transpiler (`sucrase`) in the bundle.
import type { EmptyStory } from "@effect-tavern/runtime/src/api.ts"
import {
  assembleFrontendDocument as runtimeAssembleDocument,
  buildFrontendCsp,
  type AssembleDocumentOptions as RuntimeAssembleOptions,
} from "@effect-tavern/runtime/src/frontend/assemble.ts"
import {
  eligibleHeadViews as runtimeEligibleHeadViews,
  eligibleLatestViews as runtimeEligibleLatestViews,
  eligibleNodeViews as runtimeEligibleNodeViews,
  inFlightDraft,
  isViewInteractive as runtimeIsViewInteractive,
  projectFrontendMedia,
  projectFrontendSnapshot as runtimeProjectSnapshot,
  snapshotAt as runtimeSnapshotAt,
  type ProjectSnapshotInput as RuntimeProjectSnapshotInput,
  type SnapshotAtInput as RuntimeSnapshotAtInput,
  type ViewMountContext,
} from "@effect-tavern/runtime/src/frontend/project.ts"
import type { FrontendSnapshot, TurnAudio } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import {
  effectiveSurface,
  resolveFrame,
  ViewSpec,
  type ResolvedFrame,
  type ViewHistory,
  type ViewSurface,
} from "@effect-tavern/runtime/src/frontend/schema.ts"

export type ViewSpecInput = typeof ViewSpec.Encoded

export interface AssembleDocumentOptions extends Omit<RuntimeAssembleOptions, "view"> {
  readonly view: Pick<ViewSpecInput, "id" | "consumes" | "html" | "css" | "script" | "history">
}
export const assembleFrontendDocument = runtimeAssembleDocument as (options: AssembleDocumentOptions) => string
export { buildFrontendCsp }

export {
  mountFrontendHost,
  RpcRefused,
  type FrontendFrame,
  type FrontendHostHandlers,
  type FrontendHostSession,
  type RpcAnswer,
} from "@effect-tavern/runtime/src/frontend/host.ts"
export {
  committedTurn,
  foldHistory,
  historyDelta,
  historyWindow,
  readerLine,
  type SiblingsOf,
  type TurnMedia,
} from "@effect-tavern/runtime/src/frontend/history.ts"

export interface ProjectSnapshotInput extends Omit<RuntimeProjectSnapshotInput, "view"> {
  readonly view: Pick<ViewSpecInput, "id" | "surface" | "consumes">
}
export interface SnapshotAtInput extends Omit<RuntimeSnapshotAtInput, "view"> {
  readonly view: Pick<ViewSpecInput, "id" | "surface" | "consumes">
}
export const projectFrontendSnapshot = runtimeProjectSnapshot as (input: ProjectSnapshotInput) => FrontendSnapshot
export const snapshotAt = runtimeSnapshotAt as (input: SnapshotAtInput) => FrontendSnapshot
export const isViewInteractive = runtimeIsViewInteractive as (
  view: Pick<ViewSpecInput, "surface" | "residency" | "consumes">,
  at: { readonly head: boolean },
) => boolean
export const eligibleNodeViews = runtimeEligibleNodeViews as <V extends ViewSpecInput = ViewSpec>(
  views: readonly V[] | undefined,
  at: ViewMountContext,
) => readonly V[]
export const eligibleLatestViews = runtimeEligibleLatestViews as <V extends ViewSpecInput = ViewSpec>(
  views: readonly V[] | undefined,
  at: Omit<ViewMountContext, "head">,
) => readonly V[]
export const eligibleHeadViews = runtimeEligibleHeadViews as <V extends ViewSpecInput = ViewSpec>(
  views: readonly V[] | undefined,
  surface: "dock" | "stream" | "stage",
  at: { readonly head: Omit<ViewMountContext, "head"> | undefined; readonly empty?: EmptyStory },
) => readonly V[]
export { inFlightDraft, projectFrontendMedia, type ViewMountContext }

/** A picture as a page's lightbox shows it. */
export interface LightboxItem {
  readonly src: string
  readonly label: string
  readonly aspect?: string
}
/** What a view's `tavern.lightbox(catalog, item)` opens (`onLightbox`), read off the snapshot the host last pushed: an
 *  item of the card's catalogs, or a picture a media companion made, which a view names by its role and its place
 *  (`tavern.lightbox(ill.agent, ill.itemId)`). None where the page has no address for it. */
export const lightboxItem = (
  { media, turn, history = [] }: FrontendSnapshot,
  catalog: string,
  item: string,
): LightboxItem | undefined => {
  const hit =
    media.catalogs[catalog]?.[item] ??
    [...(turn ? [turn] : []), ...history]
      .flatMap((t) => t.illustrations)
      .find((ill) => ill.kind === "generated" && ill.agent === catalog && ill.itemId === item)
  if (hit?.src === undefined) return undefined
  return { src: hit.src, label: hit.label, ...(hit.aspect !== undefined && { aspect: hit.aspect }) }
}

export type * from "@effect-tavern/runtime/src/frontend/protocol.ts"
/** What a picture and a sound a media companion made both say of themselves. */
export type MadeForTurn = TurnAudio
export { effectiveSurface, resolveFrame, ViewSpec, type ResolvedFrame, type ViewHistory, type ViewSurface }
