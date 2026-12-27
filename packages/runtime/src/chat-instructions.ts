import { openHandle } from "./agents/handle.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { layoutText, type PromptLayout } from "./agents/instructions.ts"
import { resolveAgents, type ResolvedAgent } from "./agents/resolve.ts"
import { PAGES } from "./catalog/docs-corpus.ts"

const incident = `Incident bound: start with diagnostics_incident and paginate diagnostics_messages. Prove wire faults from frozen roles, part sequences and errors, distinguish the frozen snapshot from live config_read settings, and state plainly what unseen prose cannot show.`

export const prepareAuthor = (role: ResolvedAgent, model?: Model) =>
  openHandle(role).prepare("chat", { model, pages: PAGES })

/** The role's prompt as the settings show it, with what a bound incident asks of it in its place. */
export const chatInstructions = (
  bound: boolean,
  layout: PromptLayout = prepareAuthor(resolveAgents({})["builtin:author"]).layout,
) => layoutText(layout, bound ? { boundContext: incident } : {})
