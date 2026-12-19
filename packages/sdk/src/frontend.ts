// A card's views in a page of your own: the document a view runs in (`buildFrontendDocument`, stripping TypeScript in
// the page), the host that runs beside it (`mountFrontendHost`: the port, what changed since what the view holds, its
// calls and its stop), the snapshot a view reads where a story stands, its history kept by deltas, and the protocol's
// types. No model and no sandbox: a page bundles it alone. Use `./frontend/host` when view scripts are pre-compiled.
import { buildFrontendDocument as runtimeBuildDocument } from "@effect-tavern/runtime/src/frontend/document.ts"
import type { AssembleDocumentOptions } from "./frontend-host.ts"

export * from "./frontend-host.ts"
export type BuildDocumentOptions = AssembleDocumentOptions
export const buildFrontendDocument = runtimeBuildDocument as (options: BuildDocumentOptions) => string
