import type { DocPage } from "../catalog/docs.ts"
import type { CapabilityPack, WorkContract } from "./definition.ts"
import type { ResolvedAgent } from "./resolve.ts"
import { capabilitiesFor, workOf } from "./capabilities.ts"

export interface InstructionProjection {
  readonly builtin: string
  readonly knowledge: string
  /** Unmodified editor text. Only the final prompt includes the delimiters. */
  readonly additions: string
  readonly system: string
}

const join = (parts: readonly string[]) => parts.filter(Boolean).join("\n\n")

function userAdditions(raw: string): string {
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

/** Base material is already present in a compiled story document. Only the role's own contributions go around it. */
export function instructionsFor(
  role: ResolvedAgent,
  work: WorkContract,
  capabilities: ReadonlySet<CapabilityPack>,
  base?: string,
  pages: readonly DocPage[] = [],
) {
  const builtin: string[] = []
  const system: string[] = []
  const contributed: string[] = []
  let knowledge = ""
  let additions = ""
  for (const part of work.prompt.parts) {
    if (part.kind === "input" && part.slot === "base") {
      const tools = work.completion.kind === "text" ? capabilities.has("catalog") : capabilities.size > 0
      const supplied = base ?? (tools ? part.withTools : undefined) ?? part.text ?? ""
      builtin.push(supplied)
      system.push(supplied)
      continue
    }
    let text: string
    switch (part.kind) {
      case "literal":
        text = part.text
        builtin.push(text)
        break
      case "knowledge":
        knowledge = reading(role, pages, capabilities.has("catalog"))
        text = knowledge
        break
      case "additions":
        additions = role.userAdditions ?? ""
        text = userAdditions(additions)
        break
      default:
        continue
    }
    system.push(text)
    contributed.push(text)
  }
  return {
    projection: { builtin: join(builtin), knowledge, additions, system: join(system) },
    contributed: join(contributed),
  }
}

export function projectInstructions(
  role: ResolvedAgent,
  work: string,
  base?: string,
  pages?: readonly DocPage[],
): InstructionProjection {
  const contract = workOf(role, work)
  return instructionsFor(role, contract, capabilitiesFor(role, contract), base, pages).projection
}
