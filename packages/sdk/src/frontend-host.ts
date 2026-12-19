// A card's views in a page of your own when view scripts are already compiled (for example from a tavern's `CardView`)
// or written in plain JavaScript: zero TypeScript transpiler (`sucrase`) in the bundle.
export {
  assembleFrontendDocument,
  buildFrontendCsp,
  type AssembleDocumentOptions,
} from "@effect-tavern/runtime/src/frontend/assemble.ts"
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
} from "@effect-tavern/runtime/src/frontend/history.ts"
export {
  eligibleHeadViews,
  eligibleLatestViews,
  eligibleNodeViews,
  inFlightDraft,
  isViewInteractive,
  projectFrontendMedia,
  projectFrontendSnapshot,
  snapshotAt,
  type ProjectSnapshotInput,
  type SnapshotAtInput,
} from "@effect-tavern/runtime/src/frontend/project.ts"
export type * from "@effect-tavern/runtime/src/frontend/protocol.ts"
export {
  effectiveSurface,
  resolveFrame,
  ViewSpec,
  type ResolvedFrame,
  type ViewHistory,
  type ViewSurface,
} from "@effect-tavern/runtime/src/frontend/schema.ts"
