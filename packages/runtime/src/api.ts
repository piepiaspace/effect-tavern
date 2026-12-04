// Single declarative HTTP API contract (effect/http-api) shared by:
// - packages/server/src/serve.ts (HttpApiBuilder server implementation)
// - packages/server/src/cli-host.ts (HttpApiClient typed client over Wire)
// - packages/client/src/wire.ts (`import type` only — zero Effect runtime in browser)
//
// Streaming SSE routes (`POST /`, `GET /turn`), file downloads (`/stories/:id/export.{md,json}`,
// `/cards/:id/export.yaml`) and raw text card uploads (`POST /cards`) live beside this contract
// on native `HttpRouter` routes in serve.ts.
import type { DecisionConfig as DecisionConfigType, DecisionProbe } from "@effect-tavern/provider/src/decision.ts"
import { DecisionConfig } from "@effect-tavern/provider/src/decision.ts"
import type { Names as ModelNames } from "@effect-tavern/provider/src/names.ts"
import type { ListedModel, Probe, Provider as ProviderType, SecretView } from "@effect-tavern/provider/src/providers.ts"
import { Provider, Secret } from "@effect-tavern/provider/src/providers.ts"
import { ProxySetting } from "@effect-tavern/provider/src/proxy.ts"
import { Schema, Struct } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import type { Diagnostic } from "./lint.ts"
import { Card, type Card as CardType } from "./card.ts"
import { Hat, type Hat as HatType } from "./fragment.ts"
import { CardId, ModelId, StoryId, StoredPackId, StoredPersonaId } from "./ids.ts"
import type { Layer, Local } from "./layer.ts"
import type { CardRow, CardView, DepotRow, DepotView, Hit, Listing, Persona, StoryRow } from "./library.ts"
import type * as L from "./log.ts"
import { Name as PersonaName, Names } from "./names.ts"
import type { RenamedItem } from "./pack-assets.ts"
import type { PreviewNarrateResult } from "./preview.ts"
import type { ActiveContextView, TimelineNode, TurnDetail } from "./projection.ts"
import { Routing, type Routing as RoutingType } from "./session.ts"
import { CheckpointMutation, type CheckpointStanding } from "./storage.ts"
import type { SortOutput } from "./workshop.ts"

/** Zero-overhead type carrier for complex domain responses already validated by the library. */
const passthrough = <T>() => Schema.declare<T>((_u): _u is T => true)

export interface HostFacts {
  pid: number
  version: string
  scripted: boolean
  page: boolean
}

export interface CardInstallResult {
  card: CardRow
  cards: readonly CardRow[]
}

export interface CardWholeResult {
  card: CardType
  rev: string
}

export interface CardSaveResult {
  card: CardRow
  cards: readonly CardRow[]
  rev: string
}

export interface CheckpointStatus {
  standing: CheckpointStanding
  rev?: string
}

export interface PackTransferResult {
  id: string
  renamed: RenamedItem[]
}

export interface StopResult {
  stopped: "withdrawn" | "halted" | null
}

export type NodeDropChange = L.Change<TimelineNode> & { updated?: readonly TimelineNode[] }
export type TimelineSnapshot = L.Snapshot<TimelineNode>

export interface CompileResult {
  candidate: CardType
  diagnostics: readonly Diagnostic[]
}

export interface SortResult {
  candidate: CardType
  placements: typeof SortOutput.Type
}

export interface ReviewResult {
  diagnostics: readonly { path: string; level: string; rule: string; message: string }[]
}

// ── Shared request payload schemas ───────────────────────────────────────────────────────────────────────────────────

export const PersonaPayload = Schema.Struct({
  name: PersonaName,
  text: Schema.String,
  default: Schema.optionalKey(Schema.Boolean),
})
export const HatPayload = Hat.mapFields(Struct.omit(["id"]))
export const ProviderPayload = Provider.mapFields(Struct.omit(["id"]))
export const SecretCreatePayload = Schema.Struct({
  name: Secret.fields.name,
  type: Schema.optionalKey(Secret.fields.type),
  value: Secret.fields.value,
})
export const SecretUpdatePayload = Schema.Struct({
  name: Secret.fields.name,
  type: Schema.optionalKey(Secret.fields.type),
  value: Schema.optionalKey(Secret.fields.value),
})
export const TestProviderPayload = Schema.Struct({ model: Schema.optionalKey(ModelId) })
export const ProxyPayload = Schema.NullOr(ProxySetting)
export const PackPickPayload = Schema.Struct({
  pack: Schema.optionalKey(Schema.NullOr(StoredPackId)),
  reuseStory: Schema.optionalKey(StoryId),
})
export const BindingsPayload = Schema.Struct({ names: Names })
export const ForkPayload = Schema.Struct({ fallbackName: Schema.optionalKey(Schema.String) })
export const TogglePayload = Schema.Struct({
  kind: Schema.Literals(["entries", "products", "lexicon", "fiction"]),
  id: Schema.String,
  enabled: Schema.Boolean,
})
/** A body of exactly these fields: one it does not name is refused, not dropped (the endpoint decodes with the
 *  default options, which drop excess keys silently). */
const strictStruct = <F extends Schema.Struct.Fields>(fields: F) => {
  const keys = new Set(Object.keys(fields))
  return Schema.Record(Schema.String, Schema.Unknown)
    .check(
      Schema.makeFilter((body: { readonly [k: string]: unknown }) => {
        const extra = Object.keys(body).filter((k) => !keys.has(k))
        return extra.length === 0 || `unknown field ${extra.join(", ")}`
      }),
    )
    .pipe(Schema.decodeTo(Schema.Struct(fields)))
}
/** A session action on one story, requested alone: open it, or have an empty one take its card's pack again. */
export const StoryUpdatePayload = Schema.Union([
  strictStruct({ open: Schema.Literal(true) }),
  strictStruct({ useCardPack: Schema.Literal(true) }),
])
/** One story's own metadata; the story's row comes back alone. */
export const StoryPatchPayload = strictStruct({
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  starred: Schema.optionalKey(Schema.Boolean),
  persona: Schema.optionalKey(Schema.NullOr(StoredPersonaId)),
  pack: Schema.optionalKey(Schema.NullOr(StoredPackId)),
  follow: Schema.optionalKey(Schema.Literal(true)),
})
export const StoryIdsPayload = Schema.Struct({ ids: Schema.Array(StoryId) })
export const NewStoryPayload = Schema.Struct({ card: CardId })
export const NewCardPayload = Schema.Struct({ title: Schema.optionalKey(Schema.String) })
export const WholeCardPayload = Schema.Struct({ card: Schema.Unknown, rev: Schema.optionalKey(Schema.String) })
export const DepotCreatePayload = Schema.Struct({ location: Schema.String })
export const LinkCardPayload = Schema.Struct({ url: Schema.String, replace: Schema.optionalKey(Schema.Boolean) })
export const PullCardPayload = Schema.Struct({ entry: CardId, replace: Schema.optionalKey(Schema.Boolean) })
export const CompilePayload = Schema.Struct({
  card: Card,
  select: Schema.Array(Schema.String),
  intent: Schema.String,
})
export const SortPayload = Schema.Struct({
  card: Card,
  source: Schema.String,
  paragraphs: Schema.optionalKey(Schema.Array(Schema.String)),
})
export const ReviewPayload = Schema.Struct({ card: Card })

const StoryHeader = { "x-tavern-story": Schema.optionalKey(Schema.String) }

// ── Endpoint groups ──────────────────────────────────────────────────────────────────────────────────────────────────

const HostGroup = HttpApiGroup.make("host").add(
  HttpApiEndpoint.get("get", "/host", {
    disableCodecs: true,
    success: passthrough<HostFacts>(),
  }),
)

const StoriesGroup = HttpApiGroup.make("stories")
  .add(
    HttpApiEndpoint.get("list", "/stories", {
      disableCodecs: true,
      headers: StoryHeader,
      success: passthrough<Listing>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/stories", {
      disableCodecs: true,
      headers: StoryHeader,
      payload: NewStoryPayload,
      success: passthrough<Listing>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteMany", "/stories", {
      disableCodecs: true,
      headers: StoryHeader,
      payload: StoryIdsPayload,
      success: passthrough<Listing>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("search", "/stories/search", {
      disableCodecs: true,
      query: { q: Schema.optionalKey(Schema.String) },
      success: passthrough<Hit[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/stories/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      headers: StoryHeader,
      payload: StoryUpdatePayload,
      success: passthrough<Listing>(),
    }),
  )
  .add(
    HttpApiEndpoint.patch("patch", "/stories/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: StoryPatchPayload,
      success: passthrough<{ story: StoryRow }>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/stories/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      headers: StoryHeader,
      success: passthrough<Listing>(),
    }),
  )

const CheckpointsGroup = HttpApiGroup.make("checkpoints")
  .add(
    HttpApiEndpoint.get("get", "/checkpoints/:kind/:id", {
      disableCodecs: true,
      params: { kind: Schema.String, id: Schema.String },
      success: passthrough<CheckpointStatus>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("mutate", "/checkpoints/:kind/:id", {
      disableCodecs: true,
      params: { kind: Schema.String, id: Schema.String },
      payload: CheckpointMutation,
      success: passthrough<CheckpointStatus>(),
    }),
  )

const PersonasGroup = HttpApiGroup.make("personas")
  .add(
    HttpApiEndpoint.get("list", "/personas", {
      disableCodecs: true,
      success: passthrough<readonly Persona[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("put", "/personas/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: PersonaPayload,
      success: passthrough<readonly Persona[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/personas/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<readonly Persona[]>(),
    }),
  )

const HatsGroup = HttpApiGroup.make("hats")
  .add(
    HttpApiEndpoint.get("list", "/hats", {
      disableCodecs: true,
      success: passthrough<readonly HatType[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("put", "/hats/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: HatPayload,
      success: passthrough<readonly HatType[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/hats/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<readonly HatType[]>(),
    }),
  )

const PacksGroup = HttpApiGroup.make("packs")
  .add(
    HttpApiEndpoint.post("transfer", "/pack-transfers", {
      disableCodecs: true,
      payload: Schema.Unknown,
      success: passthrough<PackTransferResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("list", "/packs", {
      disableCodecs: true,
      success: passthrough<readonly Layer[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("fork", "/packs/:id/fork", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: ForkPayload,
      success: passthrough<Layer>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("toggle", "/packs/:id/toggle", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: TogglePayload,
      success: passthrough<{ ok: true; pack: Layer }>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("put", "/packs/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: Schema.Unknown,
      success: passthrough<readonly Layer[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/packs/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<readonly Layer[]>(),
    }),
  )

const SecretsGroup = HttpApiGroup.make("secrets")
  .add(
    HttpApiEndpoint.get("list", "/secrets", {
      disableCodecs: true,
      success: passthrough<readonly SecretView[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("add", "/secrets", {
      disableCodecs: true,
      payload: SecretCreatePayload,
      success: passthrough<SecretView>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("value", "/secrets/:id/value", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<{ value: string }>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("set", "/secrets/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: SecretUpdatePayload,
      success: passthrough<readonly SecretView[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/secrets/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<readonly SecretView[]>(),
    }),
  )

const ProvidersGroup = HttpApiGroup.make("providers")
  .add(
    HttpApiEndpoint.get("list", "/providers", {
      disableCodecs: true,
      success: passthrough<readonly ProviderType[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("put", "/providers/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: ProviderPayload,
      success: passthrough<readonly ProviderType[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/providers/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<readonly ProviderType[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("models", "/providers/:id/models", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<ListedModel[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("test", "/providers/:id/test", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: TestProviderPayload,
      success: passthrough<Probe[]>(),
    }),
  )

const SettingsGroup = HttpApiGroup.make("settings")
  .add(
    HttpApiEndpoint.get("modelNames", "/models/names", {
      disableCodecs: true,
      success: passthrough<ModelNames>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("proxy", "/network/proxy", {
      disableCodecs: true,
      success: passthrough<typeof ProxySetting.Type | null>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("setProxy", "/network/proxy", {
      disableCodecs: true,
      payload: ProxyPayload,
      success: passthrough<typeof ProxySetting.Type | null>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("decision", "/decision", {
      disableCodecs: true,
      success: passthrough<DecisionConfigType | null>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("setDecision", "/decision", {
      disableCodecs: true,
      payload: DecisionConfig,
      success: passthrough<DecisionConfigType | null>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("testDecision", "/decision/test", {
      disableCodecs: true,
      success: passthrough<DecisionProbe>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("routing", "/routing", {
      disableCodecs: true,
      success: passthrough<RoutingType>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("setRouting", "/routing", {
      disableCodecs: true,
      payload: Routing,
      success: passthrough<RoutingType>(),
    }),
  )

const CardsGroup = HttpApiGroup.make("cards")
  .add(
    HttpApiEndpoint.get("list", "/cards", {
      disableCodecs: true,
      success: passthrough<readonly CardRow[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("locals", "/locals", {
      disableCodecs: true,
      success: passthrough<Record<string, Local>>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/cards/new", {
      disableCodecs: true,
      payload: NewCardPayload,
      success: passthrough<CardInstallResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("freeChat", "/cards/free-chat", {
      disableCodecs: true,
      payload: NewCardPayload,
      success: passthrough<CardInstallResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("link", "/cards/link", {
      disableCodecs: true,
      payload: LinkCardPayload,
      success: passthrough<CardInstallResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("view", "/cards/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<CardView>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/cards/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<readonly CardRow[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("whole", "/cards/:id/whole", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<CardWholeResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("saveWhole", "/cards/:id/whole", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: WholeCardPayload,
      success: passthrough<CardSaveResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("local", "/cards/:id/local", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<Local>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("setLocal", "/cards/:id/local", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: Schema.Unknown,
      success: passthrough<Local>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("setLocalPack", "/cards/:id/local/pack", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: PackPickPayload,
      success: passthrough<Local>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("setLocalNames", "/cards/:id/local/names", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: BindingsPayload,
      success: passthrough<Local>(),
    }),
  )
  .add(
    HttpApiEndpoint.put("toggle", "/cards/:id/toggle", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: TogglePayload,
      success: passthrough<{ ok: true; card: CardRow }>(),
    }),
  )

const DepotsGroup = HttpApiGroup.make("depots")
  .add(
    HttpApiEndpoint.get("list", "/depots", {
      disableCodecs: true,
      success: passthrough<readonly DepotRow[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("add", "/depots", {
      disableCodecs: true,
      payload: DepotCreatePayload,
      success: passthrough<readonly DepotRow[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("view", "/depots/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<DepotView>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/depots/:id", {
      disableCodecs: true,
      params: { id: Schema.String },
      success: passthrough<readonly DepotRow[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("pull", "/depots/:id/pull", {
      disableCodecs: true,
      params: { id: Schema.String },
      payload: PullCardPayload,
      success: passthrough<CardInstallResult>(),
    }),
  )

const AuthorGroup = HttpApiGroup.make("author")
  .add(
    HttpApiEndpoint.post("compile", "/author/compile", {
      disableCodecs: true,
      payload: CompilePayload,
      success: passthrough<CompileResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("sort", "/author/sort", {
      disableCodecs: true,
      payload: SortPayload,
      success: passthrough<SortResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("review", "/author/review", {
      disableCodecs: true,
      payload: ReviewPayload,
      success: passthrough<ReviewResult>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("preview", "/preview", {
      disableCodecs: true,
      payload: Schema.Unknown,
      success: passthrough<PreviewNarrateResult>(),
    }),
  )

const StoryGroup = HttpApiGroup.make("story")
  .add(
    HttpApiEndpoint.get("card", "/card", {
      disableCodecs: true,
      headers: StoryHeader,
      success: passthrough<CardView>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("context", "/context", {
      disableCodecs: true,
      headers: StoryHeader,
      query: { node: Schema.String },
      success: passthrough<ActiveContextView>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("nodes", "/nodes", {
      disableCodecs: true,
      headers: StoryHeader,
      success: passthrough<TimelineSnapshot>(),
    }),
  )
  .add(
    HttpApiEndpoint.delete("dropNode", "/nodes/:id", {
      disableCodecs: true,
      headers: StoryHeader,
      params: { id: Schema.String },
      success: passthrough<NodeDropChange>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("nodeDetail", "/nodes/:id/detail", {
      disableCodecs: true,
      headers: StoryHeader,
      params: { id: Schema.String },
      success: passthrough<TurnDetail>(),
    }),
  )
  .add(
    HttpApiEndpoint.get("nodeTrace", "/nodes/:id/trace", {
      disableCodecs: true,
      headers: StoryHeader,
      params: { id: Schema.String },
      success: passthrough<readonly unknown[]>(),
    }),
  )
  .add(
    HttpApiEndpoint.post("stop", "/stop", {
      disableCodecs: true,
      headers: StoryHeader,
      success: passthrough<StopResult>(),
    }),
  )

export const TavernApi = HttpApi.make("tavern")
  .add(HostGroup)
  .add(StoriesGroup)
  .add(CheckpointsGroup)
  .add(PersonasGroup)
  .add(HatsGroup)
  .add(PacksGroup)
  .add(SecretsGroup)
  .add(ProvidersGroup)
  .add(SettingsGroup)
  .add(CardsGroup)
  .add(DepotsGroup)
  .add(AuthorGroup)
  .add(StoryGroup)

// ── Type-only helpers for zero-Effect browser client (`packages/client/src/wire.ts`) ─────────────────────────────────

type Groups = (typeof TavernApi)["groups"]
type GroupByName<G extends keyof Groups> = Groups[G]
type EndpointByName<
  G extends keyof Groups,
  E extends keyof GroupByName<G>["endpoints"],
> = GroupByName<G>["endpoints"][E]

/** Decoded success response type of an endpoint in `TavernApi`. */
export type ApiSuccess<G extends keyof Groups, E extends keyof GroupByName<G>["endpoints"]> =
  EndpointByName<G, E> extends { readonly "~Success": { readonly Type: infer A } } ? A : never

/** Request payload type of an endpoint in `TavernApi`. */
export type ApiPayload<G extends keyof Groups, E extends keyof GroupByName<G>["endpoints"]> =
  EndpointByName<G, E> extends { readonly "~Payload": { readonly Type: infer A } } ? A : never
