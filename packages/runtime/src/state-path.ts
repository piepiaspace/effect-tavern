import { getAtPointer, pointerToTokens, tokensToPointer } from "./state-schema.ts"

export type ScopeNamespace = "state" | "derived" | "lore" | "meta"

export interface ScopePath {
  readonly namespace: ScopeNamespace
  readonly pointer: string
}

/** Parse state-context paths independent of their namespace and notation. */
export const parseScopePath = (raw: string): ScopePath => {
  const tokens = [...pointerToTokens(raw)]
  const head = tokens[0]
  if (head === "state" || head === "fields") return { namespace: "state", pointer: tokensToPointer(tokens.slice(1)) }
  if (head === "derived" || head === "lore" || head === "meta")
    return { namespace: head, pointer: tokensToPointer(tokens.slice(1)) }
  return { namespace: "state", pointer: tokensToPointer(tokens) }
}

/** Read a state context, including its flat pointer-keyed metadata projection. */
export const readScopePath = (context: Record<string, unknown>, raw: string): unknown => {
  const { namespace, pointer } = parseScopePath(raw)
  const bucket = context[namespace]
  if (bucket === undefined) return undefined
  if ((namespace === "derived" || namespace === "lore") && bucket !== null && typeof bucket === "object") {
    const key = pointerToTokens(pointer).join(".")
    if (key && Object.hasOwn(bucket, key)) return (bucket as Record<string, unknown>)[key]
  }
  if (namespace === "meta" && bucket !== null && typeof bucket === "object") {
    const values = bucket as Record<string, unknown>
    const tokens = pointerToTokens(pointer)
    if (tokens[0]?.startsWith("/") && Object.hasOwn(values, tokens[0])) {
      const value = values[tokens[0]]
      const tail = tokens.slice(1)
      return tail.length ? getAtPointer(value, tokensToPointer(tail)) : value
    }
    for (let length = tokens.length; length > 0; length--) {
      const key = tokensToPointer(tokens.slice(0, length))
      if (!Object.hasOwn(values, key)) continue
      const value = values[key]
      const tail = tokens.slice(length)
      return tail.length ? getAtPointer(value, tokensToPointer(tail)) : value
    }
  }
  return pointer ? getAtPointer(bucket, pointer) : bucket
}
