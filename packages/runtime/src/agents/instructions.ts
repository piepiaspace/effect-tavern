// A role's prompt, laid out: its declared parts in order, each either text the role itself settles (literals, the pages it
// carries, what the player adds) or a place for what the work's compiler supplies. Requests, previews, the settings view
// and the offline compilers all read this one list (prompt-layout.ts puts the material in).
import type { DocPage } from "../catalog/docs.ts"
import type { Hat, HatEntry } from "../fragment.ts"
import { deliverLine } from "../hat-messages.ts"
import type { SourceRef } from "../trace.ts"
import type { CapabilityPack } from "./definition.ts"
import { resolveWork, type ResolvedAgent } from "./resolve.ts"

export type InstructionPartKind = "builtin" | "hat" | "knowledge" | "additions"
/** A run of what a role is told that comes from one place. */
export interface InstructionPart {
  readonly of: InstructionPartKind
  readonly text: string
}
/** What a role is told, in the order it is told it: no part is empty, and no two neighbours are of one kind. A Hat's
 *  holes stand as written, and the player's additions inside their delimiters. */
export interface InstructionProjection {
  readonly parts: readonly InstructionPart[]
  readonly system: string
}

export type LaidPart =
  | {
      readonly kind: "text"
      readonly of: "builtin" | "knowledge" | "additions"
      readonly text: string
      readonly source: SourceRef
    }
  /** `text`: what the slot says before a request supplies it. A Hat's slots are `hat.<slot>`. */
  | { readonly kind: "slot"; readonly slot: string; readonly text?: string }
export type PromptLayout = readonly LaidPart[]

const join = (parts: readonly string[]) => parts.filter(Boolean).join("\n\n")

/** The player's additions as a role is told them: inside their delimiters, which their own words cannot close. */
export function userAdditions(raw: string): string {
  if (!raw.trim()) return ""
  const body = raw.replace(/<(\/?user_additions)(?![\w-])/gi, "‹$1")
  return `<user_additions>\n${body}\n</user_additions>`
}

function reading(role: ResolvedAgent, pages: readonly DocPage[], pointers: boolean): string {
  const whole: string[] = []
  const index: string[] = []
  for (const { id } of role.definition.knowledge) {
    const mode = role.knowledge[id]
    if (mode === "off" || (mode === "on-demand" && !pointers)) continue
    const page = pages.find((p) => p.id === id)
    if (!page) continue
    if (mode === "always") {
      const body = page.sections.map((s) => (s.anchor ? `## ${s.heading}\n\n${s.text}` : s.text))
      whole.push(join([`# ${page.title}`, ...body]))
    } else {
      index.push(`- ${page.id} — ${page.description || page.title}`)
    }
  }
  if (index.length)
    whole.push(
      ["Search the handbook in English with docs_search. Read a page or section with docs_read.", ...index].join("\n"),
    )
  return join(whole)
}

export function layoutFor(
  role: ResolvedAgent,
  work: string,
  capabilities: ReadonlySet<CapabilityPack>,
  {
    hat,
    pages = [],
    equipped = false,
  }: {
    readonly hat?: Hat | undefined
    readonly pages?: readonly DocPage[] | undefined
    readonly equipped?: boolean | undefined
  } = {},
): PromptLayout {
  const source: SourceRef = { kind: "local", path: `agents.${role.definition.id}`, label: role.definition.name }
  const { contract, settings } = resolveWork(role, work)
  const tools = equipped || (contract.completion.kind === "text" ? capabilities.has("catalog") : capabilities.size > 0)
  const text = (of: "builtin" | "knowledge" | "additions", value: string): LaidPart[] =>
    value ? [{ kind: "text", of, text: value, source }] : []
  return contract.prompt.parts.flatMap((part): LaidPart[] => {
    switch (part.kind) {
      case "literal":
        return text("builtin", part.text)
      case "knowledge":
        return text("knowledge", reading(role, pages, capabilities.has("catalog")))
      case "additions":
        return text("additions", userAdditions(settings.userAdditions ?? ""))
      case "hat":
        return [{ kind: "slot", slot: `hat.${part.slot}` }]
      case "delivery":
        return [{ kind: "slot", slot: "delivery", text: deliverLine(hat) }]
      case "input":
        return [{ kind: "slot", slot: part.slot, text: (tools ? part.withTools : undefined) ?? part.text }]
    }
  })
}

/** The words a layout already holds, as one text: `supplied` fills the slots the caller has words for. */
export const layoutText = (layout: PromptLayout, supplied: Readonly<Record<string, string | undefined>> = {}): string =>
  join(layout.map((part) => (part.kind === "slot" ? (supplied[part.slot] ?? part.text ?? "") : part.text)))

const entryText = (m: HatEntry) =>
  join([("reasoning" in m && m.reasoning) || "", (m.role === "tool" && m.toolInput) || "", m.text])

/** `hat`: the one worn, as this work's requests carry it (hat-projection.ts). */
export const instructionsOf = (layout: PromptLayout, hat?: Hat): InstructionProjection => {
  const slots = { ...hat?.narrate, "review.head": hat?.review?.head }
  const worn = Object.fromEntries(
    Object.entries(slots).map(([slot, entries]) => [`hat.${slot}`, join((entries ?? []).map(entryText))]),
  )
  const parts: InstructionPart[] = []
  for (const part of layout) {
    const text = layoutText([part], worn)
    if (!text) continue
    const of = part.kind === "text" ? part.of : part.slot.startsWith("hat.") ? "hat" : "builtin"
    const last = parts.at(-1)
    if (last?.of === of) parts[parts.length - 1] = { of, text: join([last.text, text]) }
    else parts.push({ of, text })
  }
  return { parts, system: join(parts.map((part) => part.text)) }
}
