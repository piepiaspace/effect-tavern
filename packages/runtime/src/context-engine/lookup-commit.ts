// What a lookup model may commit: local entries and sections, dormant notes, results its outside tools gave back, and
// earlier turns to be read word for word.
import { Schema } from "effect"
import type { CapabilityPack } from "../agents/index.ts"
import type { contextLookup } from "../context.ts"
import { TOP } from "../decision.ts"
import type { ExternalEvidence } from "../external-evidence.ts"
import { NodeId } from "../ids.ts"
import type { ValidatedSelection } from "../lookup-triage.ts"
import type { CommitCheck } from "../stage-execution.ts"
import { cleanKey, type Notes } from "./notes.ts"
import { MAX_EXTERNAL, MAX_HISTORY_REFS } from "./prompts.ts"
import { readsHistory } from "./recalled-history.ts"

const deliver = Schema.Array(Schema.String)
const optional = {
  recallNotes: Schema.optionalKey(deliver),
  external: Schema.optionalKey(deliver),
  historyRefs: Schema.optionalKey(Schema.Array(Schema.Number)),
}
const whole = Schema.Struct({ deliver, ...optional })
type LookupCommit = typeof whole
const made = new Map<string, LookupCommit>()
/** `deliver` and the named fields. Each combination has a stable schema for the provider's decoder cache. */
const commitOf = (fields: readonly (keyof typeof optional)[]): LookupCommit => {
  const id = fields.join()
  let schema = made.get(id)
  if (!schema) {
    const picked = Object.fromEntries(fields.map((f) => [f, optional[f]]))
    // the fields left out are optional: what decodes here is what the whole one reads
    made.set(id, (schema = Schema.Struct({ deliver, ...picked }) as unknown as LookupCommit))
  }
  return schema
}

/** What a lookup settled on: the lore and notes it delivers, the outside results it picked, and the turns it hands over
 *  word for word. */
export interface LookupPick {
  readonly selection: ValidatedSelection
  readonly external: readonly ExternalEvidence[]
  readonly history: readonly NodeId[]
}

/** The commit's schema and its check. `outside`: what the outside tools answered so far, by `ref`; none without them.
 *  `history`: the turns the story remembers on this branch, and which of them may be handed over. Only a loop that can
 *  read the history is asked for any (`loopSchema`): one request could name a node id only by guessing. */
export const lookupCommit = (
  lookup: Pick<ReturnType<typeof contextLookup>, "planDeliveries">,
  notes: Notes,
  outside: ReadonlyMap<string, ExternalEvidence> | undefined,
  history: { readonly remembered: ReadonlySet<number>; readonly retired: ReadonlySet<NodeId> },
) => {
  const fields = [...(notes.size ? (["recallNotes"] as const) : []), ...(outside ? (["external"] as const) : [])]
  return {
    schema: commitOf(fields),
    loopSchema: (capabilities: ReadonlySet<CapabilityPack>) =>
      commitOf(readsHistory(capabilities, history.retired) ? [...fields, "historyRefs"] : fields),
    validateCommit: (val: LookupCommit["Type"]): CommitCheck<LookupPick> => {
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
      const cited = new Set<NodeId>()
      for (const ref of val.historyRefs ?? []) {
        if (!history.remembered.has(ref))
          return { ok: false, message: `turn #${ref}: not a turn this story remembers on this branch` }
        // one still in the narrator's window is read there already, and a silent step has no words
        const id = NodeId.make(ref)
        if (history.retired.has(id)) cited.add(id)
      }
      if (cited.size > MAX_HISTORY_REFS)
        return { ok: false, message: `\`historyRefs\` may name at most ${MAX_HISTORY_REFS} turns` }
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
          history: [...cited].sort((a, b) => a - b),
        },
      }
    },
  }
}
