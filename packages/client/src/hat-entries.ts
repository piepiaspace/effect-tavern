// One message of a template made over: into another role, and with or without its reasoning.
import type { HatEntry } from "@effect-tavern/runtime/src/fragment.ts"

export type EntryRole = "system" | "user" | "assistant" | "tool"

export const switchEntryRole = (x: HatEntry, role: EntryRole): HatEntry => {
  if (x.role === role) return x
  if (role === "tool") {
    return {
      role: "tool",
      toolName: "",
      toolInput: "{}",
      text: x.text,
      ...(x.reasoning && { reasoning: x.reasoning }),
    }
  }
  if (role === "assistant") {
    return { role: "assistant", text: x.text, ...(x.reasoning && { reasoning: x.reasoning }) }
  }
  return { role, text: x.text }
}
export const withReasoning = (x: HatEntry, reasoning: string, trimBlank = false): HatEntry => {
  const { reasoning: _, ...rest } = x
  const keep = trimBlank ? Boolean(reasoning.trim()) : Boolean(reasoning)
  return keep ? { ...rest, reasoning } : rest
}
