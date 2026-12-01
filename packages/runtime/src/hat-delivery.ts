import type { Fragment, Hat, HatEntry } from "./fragment.ts"
import { isToolName, NARRATIVE_TOOL, toolNameProblem } from "@effect-tavern/provider/src/deliver.ts"

export const isConstrainedFiction = (f: Fragment): boolean =>
  f.when !== undefined || (f.role !== undefined && f.role !== "system")

export const HAT_NARRATE_SLOTS = ["lead", "head", "turn", "tail"] as const

/** The hat in its one stored shape: `toolChoice`, `tool` and `wrap` only under `deliver: "tool"` (toolChoice defaulting
 *  to `auto`); a blank `tool` field, an empty `tool` and `wrap: false` dropped. Never contradictory. */
export const normalizeHatDelivery = <T extends Omit<Hat, "id">>({ toolChoice, tool, wrap, ...hat }: T): T => {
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

/** Plain words for why the hat's delivery tool name cannot be sent, or undefined when it can or names none. */
export const hatToolProblem = (hat: Pick<Hat, "tool">): string | undefined => {
  const name = hat.tool?.name
  return name === undefined || name.trim() === "" || isToolName(name) ? undefined : toolNameProblem(name)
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
