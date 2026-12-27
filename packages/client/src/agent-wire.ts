// The agent roles' own writes (#380), the recent transcript's ceiling, and what a role is told. The reads every settings
// write shares stay in wire.ts, which these report to: a role's model or a new ceiling changes what a story runs on.
import type { AgentDelta } from "@effect-tavern/runtime/src/agents/index.ts"
import { revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import { writes } from "./asset-writes.ts"
import { registry } from "./atom.ts"
import { agents, budget } from "./library.ts"
import { req } from "./route.ts"
import { rerun, stage } from "./wire.ts"

/** Each edit runs on the changes the write before it left, clicks at once too; an edit changing nothing sends nothing.
 *  One role's write can move another's model (it follows), so the answer is every role. */
export const putAgent = (id: string, edit: (d: AgentDelta) => AgentDelta): Promise<void> =>
  writes.agent.run(id, async () => {
    const role = registry.get(agents).find((a) => a.definition.id === id)
    if (!role) return
    const delta = edit(role.delta)
    if (delta !== role.delta)
      await rerun(req("PUT /agents/:id", { params: { id }, payload: { delta, rev: role.revision } }))
  })
/** The recent transcript's ceiling for every story (null: none). The one that stands leaves it as it is. */
export const putBudget = (ceiling: number | null): Promise<void> =>
  writes.budget.run("budget", async () => {
    const held = registry.get(budget) ?? (await req("GET /budget"))
    if (held.ceiling === ceiling) return registry.set(budget, held)
    const rev = revisionHash(held.from === "install" ? { ceiling: held.ceiling } : {})
    registry.set(budget, await stage.wrote(req("PUT /budget", { payload: { budget: { ceiling }, rev } })))
  })
/** What a role is told, as a request of it is assembled (the server's own assembly, never drawn up here). */
export const fetchInstructions = (id: string, work: string | undefined, signal?: AbortSignal) =>
  req("GET /agents/:id/instructions", { params: { id }, query: { work }, signal })
