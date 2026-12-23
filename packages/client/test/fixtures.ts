import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { CardId, ModelId, NodeId, ProviderId, ResourceId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"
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
      hasPlayerCharacter: true,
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

/** An install whose every stage runs on a model without tools. */
export const toolless: { readonly providers: readonly Provider[]; readonly routing: Routing } = {
  providers: [
    {
      id: ProviderId.make("relay"),
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "http://localhost:1" } },
      models: [{ id: ModelId.make("plain"), capabilities: { tools: false } }],
    },
  ],
  routing: { default: { provider: ProviderId.make("relay"), model: ModelId.make("plain") } },
}
