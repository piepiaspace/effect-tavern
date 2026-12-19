// A card's views in a page of your own: the document a view runs in (`buildFrontendDocument`), the host that runs
// beside it (`mountFrontendHost`: the port, what changed since what the view holds, its calls and its stop), the
// snapshot a view reads where a story stands, its history kept by deltas, and the protocol's types. No model and no
// sandbox: a page bundles it alone.
export {
  buildFrontendCsp,
  buildFrontendDocument,
  type BuildDocumentOptions,
} from "@effect-tavern/runtime/src/frontend/document.ts"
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
