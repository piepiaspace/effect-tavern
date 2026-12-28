import { CardId, NodeId, ResourceId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import {
  type AgentDefinition,
  type AgentDelta,
  type AgentDeltas,
  BUILTIN_AGENTS,
  type InstructionProjection,
  openHandle,
  type ResolvedAgent,
  resolveAgents,
} from "@effect-tavern/runtime/src/agents/index.ts"
import type { DocPage } from "@effect-tavern/runtime/src/catalog/docs.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"

export const timelineNode = (id: number, parent: number | null, prose: string, text = `in${id}`): TimelineNode => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  prose,
  input: { text },
  invocations: [],
  theater: {},
  proseStatus: "generated",
  deliverySummary: [],
  changeSummary: { patches: 0, deliveries: 0, theaters: 0 },
})
export const token = (resourceId: string) => ({
  resourceId: ResourceId.make(resourceId),
  title: `Title ${resourceId}`,
  source: "pack" as const,
})

export const makeStoryRow = (overrides: Partial<StoryRow> = {}): StoryRow => ({
  kind: "story",
  id: StoryId.make(1),
  card: CardId.make("c"),
  title: null,
  starred: false,
  pack: null,
  persona: null,
  policy: null,
  updated: 1,
  turns: 0,
  last: null,
  busy: null,
  ...overrides,
})

const emptyLayer = (): CardView["layer"] => ({
  frame: [],
  tail: [],
  theaters: [],
  entries: [],
  lexicon: [],
  snippets: [],
  format: [],
  names: {},
  holes: [],
  dropped: [],
})

export const makeCardView = (
  overrides: Omit<Partial<CardView>, "layer"> & { layer?: Partial<CardView["layer"]> } = {},
): CardView => {
  const id = overrides.id ?? CardId.make("c")
  const { layer, ...rest } = overrides
  return {
    id,
    title: "Card",
    origin: { via: "file" },
    facets: {
      fields: false,
      logic: false,
      theaters: false,
      lore: false,
      openings: false,
      tokens: 0,
    },
    greetings: [],
    guard: 0,
    lore: { entries: 0, layers: 0 },
    tokens: { head: 0 },
    fiction: [],
    local: { id: `local:${id}`, name: "", card: id },
    pack: null,
    persona: null,
    personaChoice: "follow",
    follows: null,
    timelineKey: "",
    ...rest,
    layer: { ...emptyLayer(), ...layer },
  }
}

/** The built-in roles under these changes, as `GET /agents` answers. */
export const rolesOn = (deltas: AgentDeltas = {}): readonly ResolvedAgent[] => Object.values(resolveAgents(deltas))
/** The roles' routes over one table of changes: `answer` is undefined for a request that is not theirs, `puts` what was
 *  written, in order; `pages` is the handbook a role may carry, `hats` the templates one may wear. */
export const rolesHost = (
  start: AgentDeltas = {},
  definitions: readonly AgentDefinition[] = BUILTIN_AGENTS,
  pages: readonly DocPage[] = [],
  hats: readonly Hat[] = [],
) => {
  let deltas = start
  const puts: { readonly id: string; readonly delta: AgentDelta }[] = []
  const list = () => Object.values(resolveAgents(deltas, definitions))
  return {
    puts,
    list,
    of: (id: string): AgentDelta => deltas[id] ?? {},
    put: (id: string, delta: AgentDelta) => (deltas = { ...deltas, [id]: delta }),
    answer: (method: string, path: string, body?: string): Response | undefined => {
      const [route, query] = path.split("?")
      if (route === "/agents") return Response.json(list())
      const [, id, told] = /^\/agents\/([^/]+)(\/instructions)?$/.exec(decodeURIComponent(route)) ?? []
      const role = list().find((r) => r.definition.id === id)
      if (!id || !role) return undefined
      if (told) {
        const work = new URLSearchParams(query).get("work") ?? Object.keys(role.definition.works)[0]
        const { instructions } = openHandle(role).prepare(work, { pages })
        const worn = hats.find((h) => h.id === role.hat)
        const slots = [worn?.narrate?.lead, worn?.narrate?.head, worn?.narrate?.turn, worn?.narrate?.tail]
        const hat = slots
          .flatMap((s) => s ?? [])
          .map((m) => m.text)
          .join("\n\n")
        const system = [hat, instructions.system].filter(Boolean).join("\n\n")
        return Response.json({ ...instructions, hat, system } satisfies InstructionProjection)
      }
      if (method !== "PUT") return Response.json(role)
      const { delta, rev } = JSON.parse(body ?? "{}") as { delta: AgentDelta; rev?: string }
      if (rev !== undefined && rev !== role.revision) return Response.json({ message: "stale" }, { status: 409 })
      puts.push({ id, delta })
      deltas = { ...deltas, [id]: delta }
      return Response.json(list())
    },
  }
}
