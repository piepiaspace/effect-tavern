// The one stored shape of a role's settings, and the edits that fill many works at once. A setting is there or it is
// not: nothing stands for "cleared" or "as another", so an emptied work and an emptied map leave no key behind.
import type { Pair } from "../ids.ts"
import type { AgentDefinition, AgentDelta, WorkDelta } from "./definition.ts"

const filled = <T extends object>(value: T | undefined): T | undefined =>
  value && Object.keys(value).length ? value : undefined
/** `value` without its keys that hold nothing. */
const kept = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== "")) as T

/** A role's settings with nothing empty in them: the shape they are stored, hashed and compared in. */
export function normalizeDelta({ works, packs, knowledge, externalMcp }: AgentDelta): AgentDelta {
  const each = Object.entries(works ?? {}).flatMap(([name, work]) => {
    const own = filled(kept(work))
    return own ? [[name, own] as const] : []
  })
  return kept({
    works: filled(Object.fromEntries(each)),
    packs: filled(packs),
    knowledge: filled(knowledge),
    externalMcp: externalMcp?.length ? externalMcp : undefined,
  }) as AgentDelta
}

/** One call's settings over the ones a role has: each setting `over` names stands in place of the role's own (an empty
 *  one clears it), and the rest hold. */
export function overlayDelta(base: AgentDelta, over: AgentDelta = {}): AgentDelta {
  const works = { ...base.works }
  for (const [name, settings] of Object.entries(over.works ?? {}))
    works[name] = { ...(Object.hasOwn(works, name) ? works[name] : {}), ...settings }
  return normalizeDelta({
    works,
    packs: { ...base.packs, ...over.packs },
    knowledge: { ...base.knowledge, ...over.knowledge },
    externalMcp: over.externalMcp ?? base.externalMcp,
  })
}

/** The works of a role that a language model does, in the order it declares them. A decision pass has its own
 *  connection and takes none of a work's settings. */
export const languageWorks = ({ works }: Pick<AgentDefinition, "works">): readonly string[] =>
  Object.keys(works).filter((name) => works[name].completion.kind !== "decision")

/** `edit` over the named works (all a language model does, when none is named), the rest of the role's settings kept. */
export function editWorks(
  { definition, delta }: { readonly definition: Pick<AgentDefinition, "works">; readonly delta: AgentDelta },
  edit: (settings: WorkDelta, work: string) => WorkDelta,
  names: readonly string[] = languageWorks(definition),
): AgentDelta {
  const held = delta.works ?? {}
  const works = { ...held }
  for (const name of names) works[name] = edit(Object.hasOwn(held, name) ? held[name] : {}, name)
  return normalizeDelta({ ...delta, works })
}

/** The player's two verbs over many works. Each is a plain write of a model onto works and remembers nothing: `fill`
 *  gives one to the works that have none, `assign` to every work named. */
export const fillModel =
  (model: Pair) =>
  (settings: WorkDelta): WorkDelta =>
    settings.model ? settings : { ...settings, model }
export const assignModel =
  (model: Pair) =>
  (settings: WorkDelta): WorkDelta => ({ ...settings, model })
