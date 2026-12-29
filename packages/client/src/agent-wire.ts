// The agent roles' own writes (#380), the recent transcript's ceiling, and what a role is told. The reads every settings
// write shares stay in wire.ts, which these report to: a role's model or a new ceiling changes what a story runs on.
import type { AgentDelta } from "@effect-tavern/runtime/src/agents/index.ts"
import { budgetRevision } from "@effect-tavern/runtime/src/budget.ts"
import { NARRATOR, notesOn, roleOf } from "./agents.ts"
import { writes } from "./asset-writes.ts"
import { registry } from "./atom.ts"
import { noteText } from "./connections.ts"
import { t } from "./i18n.ts"
import { agents, budget, hats, providers } from "./library.ts"
import { req } from "./route.ts"
import { notify } from "./toast.ts"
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
/** What the narrator's template does on its model, as they stand. */
const notesNow = () => {
  const roles = registry.get(agents)
  const worn = roleOf(roles, NARRATOR)?.hat
  return notesOn(
    registry.get(providers),
    roles,
    registry.get(hats).find((h) => h.id === worn),
  )
}
/** An edit made on the role's own page: a refusal is said, and a note on the narrator's template it brought about is
 *  said once. */
export const saveRole = (id: string, edit: (d: AgentDelta) => AgentDelta): Promise<void> => {
  const before = id === NARRATOR ? notesNow() : []
  return putAgent(id, edit).then(
    () => {
      if (id !== NARRATOR) return
      for (const n of notesNow()) if (!before.includes(n)) notify.hint(`hat-note:${n}`, noteText(n))
    },
    () => notify.error(t("common.saveFailed")),
  )
}
/** The recent transcript's ceiling for every story (null: none). The one that stands leaves it as it is. */
export const putBudget = (ceiling: number | null): Promise<void> =>
  writes.budget.run("budget", async () => {
    const held = registry.get(budget) ?? (await req("GET /budget"))
    if (held.ceiling === ceiling) return registry.set(budget, held)
    const payload = { budget: { ceiling }, rev: budgetRevision(held) }
    registry.set(budget, await stage.wrote(req("PUT /budget", { payload })))
  })
/** What a role is told, as a request of it is assembled (the server's own assembly, never drawn up here). */
export const fetchInstructions = (id: string, work: string | undefined, signal?: AbortSignal) =>
  req("GET /agents/:id/instructions", { params: { id }, query: { work }, signal })
