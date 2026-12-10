import { transform } from "sucrase"
import { checkSize } from "./policy.ts"

export function javascript(source: string, max: number, module = false) {
  checkSize(source, max)
  const fence = /^\s*\x60{3}(?:javascript|js|typescript|ts)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}\s*$/i.exec(source)
  const code = transform(fence?.[1] ?? source, {
    transforms: module ? ["typescript", "imports"] : ["typescript"],
    disableESTransforms: true,
    preserveDynamicImport: true,
    keepUnusedImports: true,
  }).code
  return checkSize(code, max)
}
