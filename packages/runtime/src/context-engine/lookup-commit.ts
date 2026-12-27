// What a lookup model may commit: local entries and sections, dormant notes, and results its outside tools gave back.
import { Schema } from "effect"
import type { contextLookup } from "../context.ts"
import { TOP } from "../decision.ts"
import type { ExternalEvidence } from "../external-evidence.ts"
import type { ValidatedSelection } from "../lookup-triage.ts"
import type { CommitCheck } from "../stage-execution.ts"
import { cleanKey, type Notes } from "./notes.ts"
import { MAX_EXTERNAL } from "./prompts.ts"

// Each combination has a stable schema for the provider's decoder cache.
const deliver = Schema.Array(Schema.String)
const recallNotes = Schema.optionalKey(deliver)
const external = Schema.optionalKey(deliver)
const entries = Schema.Struct({ deliver })
const withNotes = Schema.Struct({ deliver, recallNotes })
const withOutside = Schema.Struct({ deliver, external })
const withBoth = Schema.Struct({ deliver, recallNotes, external })

/** The commit's schema and its check. `outside`: what the outside tools answered so far, by `ref`; none without them. */
export const lookupCommit = (
  lookup: Pick<ReturnType<typeof contextLookup>, "planDeliveries">,
  notes: Notes,
  outside: ReadonlyMap<string, ExternalEvidence> | undefined,
) => ({
  schema: notes.size ? (outside ? withBoth : withNotes) : outside ? withOutside : entries,
  validateCommit: (
    val: typeof withBoth.Type,
  ): CommitCheck<{ readonly selection: ValidatedSelection; readonly external: readonly ExternalEvidence[] }> => {
    const check = lookup.planDeliveries([...new Set(val.deliver)])
    if (!check.ok) return { ok: false, message: check.message }
    const keys = [...new Set((val.recallNotes ?? []).map(cleanKey))]
    if (keys.length > TOP) return { ok: false, message: `\`recallNotes\` may recall at most ${TOP} notes per turn` }
    for (const key of keys) if (!notes.has(key)) return { ok: false, message: `"${key}": not a note in <notes>` }
    const refs = [...new Set(val.external ?? [])]
    if (refs.length > MAX_EXTERNAL)
      return { ok: false, message: `\`external\` may pick at most ${MAX_EXTERNAL} results per turn` }
    const picked: ExternalEvidence[] = []
    for (const ref of refs) {
      const result = outside?.get(ref)
      if (!result) return { ok: false, message: `"${ref}": not a result of this lookup's outside tools` }
      picked.push(result)
    }
    const deliverIds = check.value.map((resource) => resource.resourceId)
    return {
      ok: true,
      value: {
        selection: {
          _brand: "ValidatedSelection",
          deliverIds,
          noteKeys: keys,
          markedIds: new Set(deliverIds),
          markedNotes: new Set(keys),
        },
        external: picked,
      },
    }
  },
})
