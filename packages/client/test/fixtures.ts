import { CardId, NodeId, ResourceId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import {
  type AgentDefinition,
  type AgentDelta,
  type AgentDeltas,
  openHandle,
  type ResolvedAgent,
  resolveAgents,
  type WorkDelta,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { HOUSE_AGENTS } from "@effect-tavern/runtime/src/agents/companions.ts"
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
  mediaAgents: null,
  updated: 1,
  turns: 0,
  last: null,
  busy: null,
  contentRevision: 0,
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
    mediaAgents: [],
    pack: null,
    persona: null,
    personaChoice: "follow",
    follows: null,
    timelineKey: "",
    ...rest,
    layer: { ...emptyLayer(), ...layer },
  }
}

/** The roles that ship under these changes, as `GET /agents` answers. */
export const rolesOn = (deltas: AgentDeltas = {}): readonly ResolvedAgent[] =>
  Object.values(resolveAgents(deltas, HOUSE_AGENTS))
/** A role's changes that are one model for each task named. */
export const running = (model: NonNullable<WorkDelta["model"]>, ...works: readonly string[]): AgentDelta => ({
  works: Object.fromEntries(works.map((work) => [work, { model }])),
})
/** The roles' routes over one table of changes: `answer` is undefined for a request that is not theirs, `puts` what was
 *  written, in order, and `batches` how many roles each batch wrote; `pages` is the handbook a role may carry, `hats` the
 *  templates one may wear. */
export const rolesHost = (
  start: AgentDeltas = {},
  definitions: readonly AgentDefinition[] = HOUSE_AGENTS,
  pages: readonly DocPage[] = [],
  hats: readonly Hat[] = [],
) => {
  let deltas = start
  type Write = { readonly id: string; readonly delta: AgentDelta; readonly rev?: string }
  const puts: Pick<Write, "id" | "delta">[] = []
  const batches: number[] = []
  const undos: { readonly id: string; readonly before: AgentDelta }[] = []
  const list = () => Object.values(resolveAgents(deltas, definitions))
  /** All of them or none: one that moved since its `rev` refuses the rest with it. */
  const write = (writes: readonly Write[]): Response => {
    const roles = list()
    const moved = ({ id, rev }: Write) => rev !== roles.find((r) => r.definition.id === id)?.revision
    if (writes.some((w) => w.rev !== undefined && moved(w)))
      return Response.json({ message: "stale", code: "asset-changed" }, { status: 409 })
    const receipts = writes.map(({ id, delta }) => {
      puts.push({ id, delta })
      undos.push({ id, before: deltas[id] ?? {} })
      deltas = { ...deltas, [id]: delta }
      return { id: String(undos.length - 1), targetKind: "agent", targetId: id }
    })
    return Response.json({ agents: list(), receipts })
  }
  return {
    puts,
    batches,
    list,
    of: (id: string): AgentDelta => deltas[id] ?? {},
    put: (id: string, delta: AgentDelta) => (deltas = { ...deltas, [id]: delta }),
    answer: (method: string, path: string, body?: string): Response | undefined => {
      const [route, query] = path.split("?")
      if (route === "/agents") return Response.json(list())
      if (route === "/agents/batch") {
        const { writes } = JSON.parse(body ?? "{}") as { writes: readonly Write[] }
        batches.push(writes.length)
        return write(writes)
      }
      const undo = /^\/receipts\/(\d+)\/undo$/.exec(route)?.[1]
      if (undo) {
        const { id, before } = undos[Number(undo)]
        deltas = { ...deltas, [id]: before }
        return Response.json({ receipt: { targetKind: "agent", targetId: id }, state: "undone" })
      }
      const [, id, told] = /^\/agents\/([^/]+)(\/instructions)?$/.exec(decodeURIComponent(route)) ?? []
      const role = list().find((r) => r.definition.id === id)
      if (!id || !role) return undefined
      if (told) {
        const work = new URLSearchParams(query).get("work") ?? Object.keys(role.definition.works)[0]
        const worn = role.delta.works?.[work]?.hat
        const hat = hats.find((h) => h.id === worn)
        return Response.json(openHandle(role).prepare(work, { pages, ...(hat && { hat }) }).instructions)
      }
      if (method !== "PUT") return Response.json(role)
      return write([{ id, ...(JSON.parse(body ?? "{}") as Omit<Write, "id">) }])
    },
  }
}
