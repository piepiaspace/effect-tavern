// The player's own writes of their roles, from the settings page and the command line: the same kernel as the catalog's
// (runtime catalog/writes.ts `applyWhole`), so each is checked and held to the revision it was decided on, and leaves a
// receipt that undoes it. Only here may a role's outside tools change: these are the player's own hands.
import type { AgentDelta } from "@effect-tavern/runtime/src/agents/index.ts"
import type { AgentsWritten, AgentWrite } from "@effect-tavern/runtime/src/api.ts"
import { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { ChangeSink } from "@effect-tavern/runtime/src/catalog/execute.ts"
import { diffTarget } from "@effect-tavern/runtime/src/catalog/merge.ts"
import type { OpPorts } from "@effect-tavern/runtime/src/catalog/op.ts"
import { segmentsOf } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { applyWhole } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import { Cause, Effect, Exit, type Schema } from "effect"
import { InvalidRequest, Refused } from "./errors.ts"
import type { agentLibrary } from "./library-agents.ts"

const OP = "config.apply"
const SUMMARY_CHARS = 200

/** Where a change lies in a role, as a receipt's one line names it: `narrate model`, `packs recall`, `externalMcp`. */
const placeOf = (path: string) => {
  const [map, id = "", key = ""] = segmentsOf(path)
  return map === "works" ? `${id} ${key}`.trim() : `${map} ${id}`.trim()
}

export const agentWrites = (
  ports: OpPorts,
  roles: Pick<ReturnType<typeof agentLibrary>["roles"], "get" | "list">,
  /** Every running client reads the roles that changed again. */
  changes: ChangeSink,
) => {
  const summaryOf = ({ id, delta }: AgentWrite) => {
    const { definition, delta: held } = roles.get(id)
    const places = diffTarget("agent", held as Schema.Json, delta as Schema.Json).map((c) => placeOf(c.path))
    return `${definition.name}: ${[...new Set(places)].join(", ") || "unchanged"}`.slice(0, SUMMARY_CHARS).trim()
  }
  /** Every role named, whole, in one transaction: one that moved since its `rev`, or cannot stand as asked, and none of
   *  them is written. A role already as asked is held to its `rev` and leaves no receipt. */
  const setAll = (writes: readonly AgentWrite[], summary?: string): AgentsWritten => {
    const exit = Effect.runSyncExit(
      applyWhole(
        OP,
        { surface: "http", player: true, ports },
        writes.map((write) => ({
          target: { kind: "agent", id: write.id },
          ...(write.rev !== undefined && { revision: ObjectId.make(write.rev, { disableChecks: true }) }),
          summary: summary ?? summaryOf(write),
          value: write.delta as Schema.Json,
        })),
      ).pipe(
        Effect.tap((receipts) =>
          receipts.length ? changes.announce(receipts.map((r) => ({ kind: "agent", id: r.targetId }))) : Effect.void,
        ),
      ),
    )
    if (Exit.isSuccess(exit)) return { agents: roles.list(), receipts: exit.value }
    const e = Cause.squash(exit.cause)
    if (!(e instanceof CapabilityError)) throw e
    const message = e.message.replace(`${OP}: `, "")
    throw e.code === "conflict"
      ? new Refused({ code: "asset-changed", message, status: 409 })
      : new InvalidRequest({ message })
  }
  return { setAll, set: (id: string, delta: AgentDelta, rev?: string) => setAll([{ id, delta, ...(rev && { rev }) }]) }
}
