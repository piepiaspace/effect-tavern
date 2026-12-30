// The agent roles' own writes (#380), the recent transcript's ceiling, and what a role is told. The reads every settings
// write shares stay in wire.ts, which these report to: a task's model or a new ceiling changes what a story runs on.
import { budgetRevision } from "@effect-tavern/runtime/src/budget.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import type { Pair } from "@effect-tavern/runtime/src/session.ts"
import { type Edit, type ModelVerb, NARRATOR, notesOn, roleOf, settingsOf, withModels } from "./agents.ts"
import { writes } from "./asset-writes.ts"
import { registry } from "./atom.ts"
import { noteText } from "./connections.ts"
import { t } from "./i18n.ts"
import { agents, budget, hats, providers } from "./library.ts"
import { req } from "./route.ts"
import { notify } from "./toast.ts"
import { rerun, stage } from "./wire.ts"

/** Each edit runs on the changes the write before it left, clicks at once too; an edit changing nothing sends nothing. */
export const putAgent = (id: string, edit: Edit): Promise<void> =>
  writes.agent.run(id, async () => {
    const role = roleOf(registry.get(agents), id)
    if (!role) return
    const delta = edit(role)
    if (sameValue(delta, role.delta)) return
    const written = req("PUT /agents/:id", { params: { id }, payload: { delta, rev: role.revision } })
    await rerun(written.then((w) => w.agents))
  })
/** What the narration's template does on its model, as they stand. */
const notesNow = () => {
  const roles = registry.get(agents)
  const worn = settingsOf(roleOf(roles, NARRATOR), "narrate").hat
  return notesOn(
    registry.get(providers),
    roles,
    registry.get(hats).find((h) => h.id === worn),
  )
}
/** An edit made on the role's own page: a refusal is said, and a note on the narration's template it brought about is
 *  said once. */
export const saveRole = (id: string, edit: Edit): Promise<void> => {
  const before = id === NARRATOR ? notesNow() : []
  return putAgent(id, edit).then(
    () => {
      if (id !== NARRATOR) return
      for (const n of notesNow()) if (!before.includes(n)) notify.hint(`hat-note:${n}`, noteText(n))
    },
    () => notify.error(t("common.saveFailed")),
  )
}
/** One model written over the tasks of many roles in one step, all of them or none. What was written is said, with the
 *  way back beside it; a refusal is said and answers false. */
export const saveModels = async (ids: readonly string[], verb: ModelVerb, pair: Pair): Promise<boolean> => {
  const edit = withModels(verb, pair)
  let receipts: readonly string[] = []
  try {
    await writes.agent.run("batch", async () => {
      const changed = registry.get(agents).flatMap((role) => {
        const { id } = role.definition
        const delta = edit(role)
        return ids.includes(id) && !sameValue(delta, role.delta) ? [{ id, delta, rev: role.revision }] : []
      })
      if (!changed.length) return
      const written = req("POST /agents/batch", { payload: { writes: changed } })
      await rerun(written.then((w) => w.agents))
      receipts = (await written).receipts.map((r) => r.id)
    })
  } catch {
    notify.error(t("common.saveFailed"))
    return false
  }
  if (receipts.length)
    notify.success(t("agents.modelsSet"), {
      action: { label: t("common.undo"), onAction: () => void undoModels(receipts) },
    })
  return true
}
/** Every write taken back that still stands; one changed since is left as it is, and said. */
const undoModels = (receipts: readonly string[]): Promise<void> =>
  writes.agent
    .run("batch", async () => {
      const undone = await Promise.allSettled(receipts.map((id) => req("POST /receipts/:id/undo", { params: { id } })))
      await rerun(req("GET /agents"))
      if (undone.some((u) => u.status === "rejected")) notify.error(t("agents.undoFailed"))
    })
    .catch(() => notify.error(t("common.saveFailed")))
/** The recent transcript's ceiling for every story (null: none). The one that stands leaves it as it is. */
export const putBudget = (ceiling: number | null): Promise<void> =>
  writes.budget.run("budget", async () => {
    const held = registry.get(budget) ?? (await req("GET /budget"))
    if (held.ceiling === ceiling) return registry.set(budget, held)
    const payload = { budget: { ceiling }, rev: budgetRevision(held) }
    registry.set(budget, await stage.wrote(req("PUT /budget", { payload })))
  })
/** What a role is told for a task, as a request of it is assembled (the server's own assembly, never drawn up here). */
export const fetchInstructions = (id: string, work: string, signal?: AbortSignal) =>
  req("GET /agents/:id/instructions", { params: { id }, query: { work }, signal })
