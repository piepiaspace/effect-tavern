import { openHandle } from "./agents/handle.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { resolveAgents, type ResolvedAgent } from "./agents/resolve.ts"
import { PAGES } from "./catalog/docs-corpus.ts"

const incident = `Incident bound: start with diagnostics_incident and paginate diagnostics_messages. Prove wire faults from frozen roles, part sequences and errors, distinguish the frozen snapshot from live config_read settings, and state plainly what unseen prose cannot show.`

export const prepareAuthor = (role: ResolvedAgent, model?: Model) =>
  openHandle(role).prepare("chat", { model, pages: PAGES })

/** The exact role projection shown in settings, followed by this conversation's grant and local instructions. */
export const chatInstructions = (
  bound: boolean,
  custom?: string,
  system: string = prepareAuthor(resolveAgents({})["builtin:author"]).instructions.system,
) => [system, bound && incident, custom].filter(Boolean).join("\n\n")
