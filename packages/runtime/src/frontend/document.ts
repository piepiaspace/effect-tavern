import {
  assembleFrontendDocument,
  buildFrontendCsp,
  fragmentDocument,
  FRONTEND_CSP,
  type AssembleDocumentOptions,
} from "./assemble.ts"
import { transpileViewScript } from "./transpile.ts"

export { assembleFrontendDocument, buildFrontendCsp, fragmentDocument, FRONTEND_CSP, transpileViewScript }
export type BuildDocumentOptions = AssembleDocumentOptions

/**
 * Assembles the sandbox `srcdoc`, stripping TypeScript from `view.script` when `compiledScript` is not already given.
 */
export const buildFrontendDocument = (options: BuildDocumentOptions): string =>
  assembleFrontendDocument({
    ...options,
    compiledScript:
      options.compiledScript ?? (options.view.script ? transpileViewScript(options.view.script) : undefined),
  })
