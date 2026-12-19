import { transform } from "sucrase"
import type { ViewSpec } from "./schema.ts"

const transpiledScripts = new Map<string, string>()
const MAX_TRANSPILED_SCRIPTS = 64

/** Strips TypeScript types from a view's `script` via sucrase (<1ms, zero bundler), LRU-cached by source text. */
export const transpileViewScript = (source: string): string => {
  const hit = transpiledScripts.get(source)
  if (hit !== undefined) {
    transpiledScripts.delete(source)
    transpiledScripts.set(source, hit)
    return hit
  }
  const code = transform(source, { transforms: ["typescript"], disableESTransforms: true }).code
  if (transpiledScripts.size >= MAX_TRANSPILED_SCRIPTS) {
    const oldest = transpiledScripts.keys().next().value
    if (oldest !== undefined) transpiledScripts.delete(oldest)
  }
  transpiledScripts.set(source, code)
  return code
}

const compiledByViews = new WeakMap<readonly ViewSpec[], Readonly<Record<string, string>> | null>()

/** Compiles each view's TypeScript `script` once per view list (cached by identity); broken drafts are skipped. */
export const compileViewScripts = (views: readonly ViewSpec[]): Readonly<Record<string, string>> | undefined => {
  const hit = compiledByViews.get(views)
  if (hit !== undefined) return hit ?? undefined
  let out: Record<string, string> | undefined
  for (const v of views) {
    if (!v.script) continue
    try {
      ;(out ??= {})[v.id] = transpileViewScript(v.script)
    } catch {
      // leave uncompiled so a broken draft fails cleanly on mount
    }
  }
  compiledByViews.set(views, out ?? null)
  return out
}
