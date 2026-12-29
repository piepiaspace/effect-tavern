// A template (Hat) as a file: written out without its id, and read back whole or refused.
import { isToolName } from "@effect-tavern/provider/src/deliver.ts"
import {
  HAT_NARRATE_SLOTS,
  normalizeHatDelivery,
  type Hat,
  type HatEntry,
} from "@effect-tavern/runtime/src/fragment.ts"
import { validToolInput } from "./connections.ts"

export const serializeHat = (h: Hat): string =>
  JSON.stringify({ ...normalizeHatDelivery(h), id: undefined }, null, 2) + "\n"
const parseHatEntries = (v: unknown): HatEntry[] | null => {
  if (!Array.isArray(v)) return null
  const out: HatEntry[] = []
  for (const raw of v) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    const x = raw as Record<string, unknown>
    if (x.role === "system" || x.role === "user" || x.role === "assistant") {
      if (typeof x.text !== "string") return null
      if (x.reasoning !== undefined && typeof x.reasoning !== "string") return null
      out.push({
        role: x.role,
        text: x.text,
        ...(typeof x.reasoning === "string" && x.reasoning !== "" && { reasoning: x.reasoning }),
      })
    } else if (x.role === "tool") {
      if (typeof x.toolName !== "string" || typeof x.text !== "string") return null
      if (x.toolName.trim() && !isToolName(x.toolName.trim())) return null
      if (x.toolInput !== undefined && (typeof x.toolInput !== "string" || !validToolInput(x.toolInput))) return null
      if (x.toolCallId !== undefined && typeof x.toolCallId !== "string") return null
      if (x.reasoning !== undefined && typeof x.reasoning !== "string") return null
      out.push({
        role: "tool",
        toolName: x.toolName.trim(),
        ...(typeof x.toolInput === "string" && { toolInput: x.toolInput }),
        text: x.text,
        ...(typeof x.toolCallId === "string" && x.toolCallId.trim() && { toolCallId: x.toolCallId.trim() }),
        ...(typeof x.reasoning === "string" && x.reasoning !== "" && { reasoning: x.reasoning }),
      })
    } else {
      return null
    }
  }
  return out
}
const HAT_KEYS = ["name", "deliver", "tool", "wrap", "narrate", "review"] as const
/** A file's `tool`: strings at most, its name (trimmed) one every vendor accepts; null refuses the file. */
const parseHatTool = (v: unknown): NonNullable<Hat["tool"]> | undefined | null => {
  if (v === undefined) return undefined
  if (!v || typeof v !== "object" || Array.isArray(v)) return null
  const x = v as Record<string, unknown>
  const out: { name?: string; description?: string; param?: string } = {}
  for (const k of ["name", "description", "param"] as const) {
    const field = x[k]
    if (field === undefined) continue
    if (typeof field !== "string") return null
    out[k] = k === "name" ? field.trim() : field
  }
  return out.name && !isToolName(out.name) ? null : out
}
export const parseHatFile = (raw: string, fallbackName: string): Omit<Hat, "id"> | null => {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const rec = body as Record<string, unknown>
  if (!HAT_KEYS.some((key) => Object.hasOwn(rec, key))) return null
  if (rec.deliver !== undefined && rec.deliver !== "text" && rec.deliver !== "tool") return null
  if (rec.toolChoice !== undefined && rec.toolChoice !== "auto" && rec.toolChoice !== "force") return null
  if (rec.name !== undefined && typeof rec.name !== "string") return null
  if (rec.wrap !== undefined && typeof rec.wrap !== "boolean") return null
  const tool = parseHatTool(rec.tool)
  if (tool === null) return null
  const narrate = rec.narrate
  if (narrate !== undefined && (!narrate || typeof narrate !== "object" || Array.isArray(narrate))) return null
  const nRec = narrate as Record<string, unknown> | undefined
  const parsedNarrate: Partial<Record<(typeof HAT_NARRATE_SLOTS)[number], HatEntry[]>> = {}
  if (nRec) {
    for (const slot of HAT_NARRATE_SLOTS) {
      if (nRec[slot] === undefined) continue
      const parsed = parseHatEntries(nRec[slot])
      if (!parsed) return null
      if (parsed.length) parsedNarrate[slot] = parsed
    }
  }
  const review = rec.review
  if (review !== undefined && (!review || typeof review !== "object" || Array.isArray(review))) return null
  const rRec = review as Record<string, unknown> | undefined
  let revHead: HatEntry[] | undefined
  if (rRec?.head !== undefined) {
    const parsed = parseHatEntries(rRec.head)
    if (!parsed) return null
    if (parsed.length) revHead = parsed
  }
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : fallbackName
  return normalizeHatDelivery({
    name,
    ...(rec.toolChoice !== undefined && { toolChoice: rec.toolChoice }),
    ...(rec.deliver === "tool" && { deliver: "tool" as const }),
    ...(tool && { tool }),
    ...(rec.wrap === true && { wrap: true }),
    ...(Object.keys(parsedNarrate).length > 0 && { narrate: parsedNarrate }),
    ...(revHead?.length && { review: { head: revHead } }),
  })
}
