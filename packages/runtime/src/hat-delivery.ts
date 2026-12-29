import type { Hat, HatEntry, HatToolHandshake } from "./fragment.ts"
import { isToolName, NARRATIVE_TOOL, toolNameProblem } from "@effect-tavern/provider/src/deliver.ts"

export const HAT_NARRATE_SLOTS = ["lead", "head", "turn", "tail"] as const

/** A request's handshakes each under an id of their own (Anthropic refuses one used twice): the first keeps the id it
 *  writes, a repeat goes by its place (hat-messages.ts). */
const ownCallIds = <T extends Omit<Hat, "id">>(hat: T): T => {
  const seen = new Set<string>()
  const own = (entries: readonly HatEntry[] | undefined) =>
    entries?.map((entry) => {
      const id = entry.role === "tool" ? entry.toolCallId?.trim() : undefined
      if (!id) return entry
      if (!seen.has(id)) return (seen.add(id), entry)
      const { toolCallId: _, ...rest } = entry as HatToolHandshake
      return rest
    })
  const narrate =
    hat.narrate &&
    Object.fromEntries(HAT_NARRATE_SLOTS.flatMap((s) => (hat.narrate![s] ? [[s, own(hat.narrate![s])]] : [])))
  seen.clear() // the review head is another request's
  const head = own(hat.review?.head)
  return { ...hat, ...(narrate && { narrate }), ...(head && { review: { head } }) }
}

/** The hat in its one stored shape: `toolChoice`, `tool` and `wrap` only under `deliver: "tool"` (toolChoice defaulting
 *  to `auto`); a blank `tool` field, an empty `tool` and `wrap: false` dropped; no handshake id written twice. Never
 *  contradictory. */
export const normalizeHatDelivery = <T extends Omit<Hat, "id">>({ toolChoice, tool, wrap, ...rest }: T): T => {
  const hat = ownCallIds(rest)
  if (hat.deliver !== "tool") return hat as T
  const kept = Object.fromEntries(
    Object.entries(tool ?? {}).filter(([, v]) => typeof v === "string" && v.trim() !== ""),
  ) as NonNullable<Hat["tool"]>
  return {
    ...hat,
    toolChoice: toolChoice ?? "auto",
    ...(Object.keys(kept).length > 0 && { tool: kept }),
    ...(wrap === true && { wrap: true }),
  } as T
}

/** Whether the hat wraps narrate's story context into its delivery tool (#220): tool delivery with `wrap: true`. */
export const hatWraps = (hat: Pick<Hat, "deliver" | "wrap"> | undefined): boolean =>
  hat?.deliver === "tool" && hat.wrap === true

/** The delivery tool's name a hat puts in force: its own `tool.name`, else `narrative`; none under text delivery. */
export const hatToolName = (hat: Pick<Hat, "deliver" | "tool"> | undefined): string | undefined =>
  hat?.deliver === "tool" ? hat.tool?.name?.trim() || NARRATIVE_TOOL : undefined

/** Plain words for why a tool name the hat writes, its delivery tool's or a handshake's, cannot be sent; undefined when
 *  every one can or it names none. */
export const hatToolProblem = (hat: Pick<Hat, "tool" | "narrate" | "review">): string | undefined => {
  const name = hat.tool?.name
  if (name?.trim() && !isToolName(name)) return toolNameProblem(name)
  const bad = [...HAT_NARRATE_SLOTS.flatMap((slot) => hat.narrate?.[slot] ?? []), ...(hat.review?.head ?? [])].find(
    (e): e is HatToolHandshake => e.role === "tool" && !!e.toolName.trim() && !isToolName(e.toolName.trim()),
  )
  return bad && toolNameProblem(bad.toolName.trim(), "handshake's tool")
}

/** Whether a HatEntry carries non-blank content (skipping empty editor rows). */
export const hatEntryActive = (entry: HatEntry): boolean =>
  entry.role === "tool"
    ? Boolean(entry.toolName.trim())
    : Boolean(entry.text.trim() || (entry.role === "assistant" && entry.reasoning?.trim()))

/** Whether a Hat declares at least one non-blank `role: "tool"` handshake in the given stage. */
export const hatHasToolHandshake = (hat: Hat | undefined, stage: "narrate" | "review" = "narrate"): boolean => {
  if (!hat) return false
  if (stage === "review") return (hat.review?.head ?? []).some((e) => e.role === "tool" && Boolean(e.toolName.trim()))
  return HAT_NARRATE_SLOTS.some((slot) =>
    (hat.narrate?.[slot] ?? []).some((e) => e.role === "tool" && Boolean(e.toolName.trim())),
  )
}

/** Whether a Hat writes reasoning on an assistant message or a tool handshake in the given stage (anthropic never sends it). */
export const hatHasReasoning = (hat: Hat | undefined, stage: "narrate" | "review" = "narrate"): boolean => {
  if (!hat) return false
  const entries =
    stage === "review" ? (hat.review?.head ?? []) : HAT_NARRATE_SLOTS.flatMap((s) => hat.narrate?.[s] ?? [])
  return entries.some(
    (e) => (e.role === "assistant" || e.role === "tool") && hatEntryActive(e) && Boolean(e.reasoning?.trim()),
  )
}
