import { transform } from "sucrase"
import { checkSize } from "./policy.ts"

export function compileScript(source: string, max: number, options: { readonly stripDefaultExport?: boolean } = {}) {
  checkSize(source, max)
  const fence = /^\s*\x60{3}(?:javascript|js|typescript|ts)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}\s*$/i.exec(source)
  let raw = fence?.[1] ?? source
  if (options.stripDefaultExport) {
    // Match horizontal whitespace only so line numbers stay 1:1 with the submitted script.
    raw = raw.replace(/^([ \t]*)export[ \t]+default[ \t]+/m, "$1return ")
  }
  const code = transform(raw, {
    transforms: ["typescript"],
    disableESTransforms: true,
    preserveDynamicImport: true,
    keepUnusedImports: true,
  }).code
  return checkSize(code, max)
}
