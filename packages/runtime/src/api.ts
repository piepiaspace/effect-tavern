// Single declarative HTTP API contract (effect/http-api) shared by:
// - packages/server/src/serve.ts (HttpApiBuilder server implementation)
// - packages/server/src/cli-host.ts (HttpApiClient typed client over Wire)
// - packages/client/src/route.ts (`import type` only, by route: no TavernApi or schema value in the browser bundle)
//
// Streaming SSE routes (`POST /`, `GET /turn`), file downloads (`/stories/:id/export.{md,json}`,
// `/cards/:id/export.yaml`) and raw text uploads (`POST /cards`, `POST /storybook/parse`) live beside this contract
// on native `HttpRouter` routes in serve.ts.
import type { DecisionConfig as DecisionConfigType, DecisionProbe } from "@effect-tavern/provider/src/decision.ts"
import { DecisionConfig } from "@effect-tavern/provider/src/decision.ts"
import type { NameTable } from "@effect-tavern/provider/src/names.ts"
import type { ListedModel, Probe, Provider as ProviderType, SecretView } from "@effect-tavern/provider/src/providers.ts"
import { Provider, Secret } from "@effect-tavern/provider/src/providers.ts"
import { ProxySetting } from "@effect-tavern/provider/src/proxy.ts"
import { Schema, Struct } from "effect"
import { HttpApi, type HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { del, get, ok, patch, post, put, strictStruct, type PathParamNames } from "./api-route.ts"
import { ChatsGroup } from "./api-chats.ts"
import type { Diagnostic } from "./lint.ts"
import type { DraftView, OpenedDraft } from "./catalog/drafts.ts"
import type { MutationReceipt, ReceiptView } from "./catalog/receipt.ts"
import { catalog, type AnsweredDoor, type Ops } from "./catalog/registry.ts"
import { PlannedWrite, type CardDraft } from "./catalog/writes.ts"
import { opsFor } from "./catalog/surfaces.ts"
import { Card, type Card as CardType } from "./card.ts"
import { Hat, type Hat as HatType } from "./fragment.ts"
import { CardId, ModelId, RunId, StoryId, StoredPackId, StoredPersonaId } from "./ids.ts"
import { Local as LocalSchema, type Layer, type Local } from "./layer.ts"
import type { CardRow, CardView, DepotRow, DepotView, Hit, Listing, Persona, StoryRow } from "./library.ts"
import { type AppearancePrefs, PRESET_KEYS } from "./theme.ts"
import type * as L from "./log.ts"
import { Name as PersonaName, Names } from "./names.ts"
import { PackTransfer, type RenamedItem } from "./pack-assets.ts"
import { OutsideSettings } from "./outside.ts"
import { ExternalMcpPayload, type ExternalMcpServer } from "./external-mcp.ts"
import { PipelinePolicy } from "./plan.ts"
import type { PreviewActResult } from "./frontend/protocol.ts"
import type { PreviewNarrateResult } from "./preview.ts"
import type { PreviewPayload } from "./preview-request.ts"
import type { ActiveContextView, NoteText, TimelineNode, TurnDetail } from "./projection.ts"
import type { Revision } from "./revision.ts"
import { LogicTrigger } from "./session-command.ts"
import { WindowBudget, WindowSetting } from "./budget.ts"
import type { Call } from "./session.ts"
import { AgentDelta } from "./agents/definition.ts"
import type { ResolvedAgent, InstructionProjection } from "./agents/index.ts"
import { type NamedAnchor, CheckpointMutation, type CheckpointStanding } from "./storage.ts"
import type { SortOutput } from "./workshop.ts"

export interface HostFacts {
  mcp?: boolean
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

/** What a stop did: withdrew the run (before its node was written, before any model call), halted it, or nothing
 *  (`null`: nothing ran, or the run it named is not the one running). */
export interface StopResult {
  stopped: "withdrawn" | "halted" | null
}

/** A story before its first turn as its views read it (frontend/project.ts `eligibleEmptyViews`): the guarded views
 *  whose `when` holds on the card's starting state, as a node's `applicableViews` hold on its turn. */
export interface EmptyStory {
  readonly applicableViews?: readonly string[]
  /** Where the card has views: its starting state and what its code derives from it, what a view mounted there reads
   *  as `state` and `derived`. */
  readonly state?: Schema.Json
  readonly derived?: Readonly<Record<string, Schema.Json>>
}

/** A story's log as a client reads it (`GET /nodes`): the revision it stands at, and the story before its first turn
 *  (`empty`), what a head of null shows. */
export interface TimelineSnapshot extends L.Snapshot<TimelineNode> {
  readonly revision: Revision
  readonly empty: EmptyStory
}

/** A pack written whole under its route's id; `default` marks it the install's default. */
export type PackPayload = Omit<Layer, "id"> & { readonly default?: boolean; readonly rev?: string }

export interface CompileResult {
  candidate: CardType
  diagnostics: readonly Diagnostic[]
}

export interface SortResult {
  candidate: CardType
  placements: typeof SortOutput.Type
}

/** What the library takes on disk; `oldLarge…`: the attachments a reclaim would take off their lines. */
export interface StorageStats {
  readonly dbBytes: number
  /** Of `dbBytes`, what a reclaim gives back. */
  readonly freeBytes: number
  readonly attachmentBytes: number
  readonly attachmentCount: number
  readonly mediaBytes: number
  readonly oldLargeAttachmentBytes: number
  readonly oldLargeAttachmentCount: number
}

export const StorageReclaimPayload = Schema.Struct({
  stripAttachmentsOlderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
})
export type StorageReclaimPayload = typeof StorageReclaimPayload.Type

export interface StorageReclaimResult {
  readonly strippedAttachments: number
  readonly reclaimedBytes: number
  readonly stats: StorageStats
}

export interface AttachmentRemovedResult {
  readonly ok: true
  readonly node: TimelineNode
  readonly revision: Revision
}

export interface ReviewResult {
  diagnostics: readonly { path: string; level: string; rule: string; message: string }[]
}

// ── Shared request payload schemas ───────────────────────────────────────────────────────────────────────────────────

const rev = Schema.optionalKey(Schema.String)
export const PersonaPayload = Schema.Struct({
  rev,
  name: PersonaName,
  text: Schema.String,
  default: Schema.optionalKey(Schema.Boolean),
})
/** The numbers are only finite here: `resolveAppearance` brings them into range. */
export const AppearancePayload = Schema.Struct({
  preset: Schema.Literals(PRESET_KEYS),
  fontProse: Schema.Literals(["sans", "serif"]),
  proseSize: Schema.Finite,
  proseLeading: Schema.Finite,
})
export const HatPayload = Hat.mapFields((f) => ({ ...Struct.omit(f, ["id"]), rev }))
export const ProviderPayload = Provider.mapFields((f) => ({ ...Struct.omit(f, ["id"]), rev }))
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
export const BindingsPayload = Schema.Struct({ names: Names })
/** A card's local tags and persona pick (`PUT /cards/:id/local`); the server decodes it itself. */
export const LocalMetadataPayload = Schema.Struct({
  tags: LocalSchema.fields.tags,
  persona: Schema.optionalKey(Schema.NullOr(StoredPersonaId)),
})
export const ForkPayload = Schema.Struct({ fallbackName: Schema.optionalKey(Schema.String) })
export const TogglePayload = Schema.Struct({
  kind: Schema.Literals(["entries", "products", "lexicon", "fiction"]),
  id: Schema.String,
  enabled: Schema.Boolean,
})
/** A session action on one story: open it. */
export const StoryUpdatePayload = strictStruct({ open: Schema.Literal(true) })
/** One story's own metadata; the story's row comes back alone. */
export const StoryPatchPayload = strictStruct({
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  starred: Schema.optionalKey(Schema.Boolean),
  persona: Schema.optionalKey(Schema.NullOr(StoredPersonaId)),
  pack: Schema.optionalKey(Schema.NullOr(StoredPackId)),
  follow: Schema.optionalKey(Schema.Literal(true)),
  /** The player's stage policy for the story, whole (a stage it leaves out follows the card); null clears it. */
  policy: Schema.optionalKey(Schema.NullOr(strictStruct(PipelinePolicy.fields))),
})
export const StoryIdsPayload = Schema.Struct({ ids: Schema.Array(StoryId) })
export const NewStoryPayload = Schema.Struct({ card: CardId })
export const NewCardPayload = Schema.Struct({ title: Schema.optionalKey(Schema.String) })
/** The card is the server's to judge (`card-invalid` with its diagnostics), so the contract only names its type. */
export const WholeCardPayload = Schema.Struct({ card: ok<CardType>(), rev: Schema.optionalKey(Schema.String) })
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
const withStory = { headers: StoryHeader }

// ── Endpoint groups ──────────────────────────────────────────────────────────────────────────────────────────────────

const HostGroup = HttpApiGroup.make("host").add(get("get", "/host", ok<HostFacts>()))

const StoriesGroup = HttpApiGroup.make("stories")
  .add(get("list", "/stories", ok<Listing>(), withStory))
  .add(post("create", "/stories", ok<Listing>(), { headers: StoryHeader, payload: NewStoryPayload }))
  .add(del("deleteMany", "/stories", ok<Listing>(), { headers: StoryHeader, payload: StoryIdsPayload }))
  .add(get("search", "/stories/search", ok<Hit[]>(), { query: { q: Schema.optionalKey(Schema.String) } }))
  .add(put("update", "/stories/:id", ok<Listing>(), { headers: StoryHeader, payload: StoryUpdatePayload }))
  .add(patch("patch", "/stories/:id", ok<{ story: StoryRow }>(), { payload: StoryPatchPayload }))
  .add(del("remove", "/stories/:id", ok<Listing>(), withStory))
  .add(del("removeAttachment", "/stories/:id/nodes/:node/attachments/:hash", ok<AttachmentRemovedResult>()))

const anchorName = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1))
const CheckpointsGroup = HttpApiGroup.make("checkpoints")
  .add(get("anchors", "/anchors/:kind/:id", ok<readonly NamedAnchor[]>()))
  .add(
    post("createAnchor", "/anchors/:kind/:id", ok<NamedAnchor>(), {
      payload: Schema.Struct({ name: anchorName, rev: Schema.String }),
    }),
  )
  .add(get("anchor", "/anchors/:kind/:id/:anchor", ok<{ anchor: NamedAnchor; value: unknown }>()))
  .add(
    patch("renameAnchor", "/anchors/:kind/:id/:anchor", ok<NamedAnchor>(), {
      payload: Schema.Struct({ name: anchorName }),
    }),
  )
  .add(del("deleteAnchor", "/anchors/:kind/:id/:anchor", ok<{ ok: true }>()))
  .add(
    post("restoreAnchor", "/anchors/:kind/:id/:anchor/restore", ok<CheckpointStatus>(), {
      payload: Schema.Struct({ rev: Schema.String }),
    }),
  )
  .add(get("get", "/checkpoints/:kind/:id", ok<CheckpointStatus>()))
  .add(post("mutate", "/checkpoints/:kind/:id", ok<CheckpointStatus>(), { payload: CheckpointMutation }))

const PersonasGroup = HttpApiGroup.make("personas")
  .add(get("list", "/personas", ok<readonly Persona[]>()))
  .add(put("put", "/personas/:id", ok<readonly Persona[]>(), { payload: PersonaPayload }))
  .add(del("remove", "/personas/:id", ok<readonly Persona[]>()))

const AppearanceGroup = HttpApiGroup.make("appearance")
  .add(get("get", "/appearance", ok<AppearancePrefs>()))
  .add(put("put", "/appearance", ok<AppearancePrefs>(), { payload: AppearancePayload }))

const HatsGroup = HttpApiGroup.make("hats")
  .add(get("list", "/hats", ok<readonly HatType[]>()))
  .add(put("put", "/hats/:id", ok<readonly HatType[]>(), { payload: HatPayload }))
  .add(del("remove", "/hats/:id", ok<readonly HatType[]>()))

const PacksGroup = HttpApiGroup.make("packs")
  .add(post("transfer", "/pack-transfers", ok<PackTransferResult>(), { payload: ok<typeof PackTransfer.Type>() }))
  .add(get("list", "/packs", ok<readonly Layer[]>()))
  .add(post("fork", "/packs/:id/fork", ok<Layer>(), { payload: ForkPayload }))
  .add(put("toggle", "/packs/:id/toggle", ok<{ ok: true; pack: Layer }>(), { payload: TogglePayload }))
  .add(put("put", "/packs/:id", ok<readonly Layer[]>(), { payload: ok<PackPayload>() }))
  .add(del("remove", "/packs/:id", ok<readonly Layer[]>()))

const SecretsGroup = HttpApiGroup.make("secrets")
  .add(get("list", "/secrets", ok<readonly SecretView[]>()))
  .add(post("add", "/secrets", ok<SecretView>(), { payload: SecretCreatePayload }))
  .add(get("value", "/secrets/:id/value", ok<{ value: string }>()))
  .add(put("set", "/secrets/:id", ok<readonly SecretView[]>(), { payload: SecretUpdatePayload }))
  .add(del("remove", "/secrets/:id", ok<readonly SecretView[]>()))

const ExternalMcpGroup = HttpApiGroup.make("externalMcp")
  .add(get("list", "/external-mcp", ok<readonly ExternalMcpServer[]>()))
  .add(put("put", "/external-mcp/:id", ok<ExternalMcpServer>(), { payload: strictStruct(ExternalMcpPayload.fields) }))
  .add(del("remove", "/external-mcp/:id", ok<readonly ExternalMcpServer[]>()))
  .add(post("refresh", "/external-mcp/:id/refresh", ok<ExternalMcpServer>()))

const ProvidersGroup = HttpApiGroup.make("providers")
  .add(get("list", "/providers", ok<readonly ProviderType[]>()))
  .add(put("put", "/providers/:id", ok<readonly ProviderType[]>(), { payload: ProviderPayload }))
  .add(del("remove", "/providers/:id", ok<readonly ProviderType[]>()))
  .add(get("models", "/providers/:id/models", ok<ListedModel[]>()))
  .add(post("test", "/providers/:id/test", ok<Probe[]>(), { payload: TestProviderPayload }))

/** A role's settings whole, as the player leaves them: a work or a switch left out is cleared. `rev`: the revision they
 *  were decided on (`ResolvedAgent.revision`). */
const AgentPayload = strictStruct({ delta: strictStruct(AgentDelta.fields), rev })
/** Many roles in one step: each held to the revision it was read at, all of them written or none. `summary`: the line
 *  each receipt carries; each says what it changed when there is none. */
const AgentsPayload = strictStruct({
  writes: Schema.Array(
    strictStruct({ id: Schema.String, delta: strictStruct(AgentDelta.fields), rev: Schema.String }),
  ).check(Schema.isMinLength(1)),
  summary: Schema.optionalKey(PlannedWrite.fields.summary),
})
export interface AgentWrite {
  readonly id: string
  readonly delta: AgentDelta
  readonly rev?: string
}
/** The roles as they stand after a write, and a receipt for each one it changed (undone at `POST /receipts/:id/undo`). */
export interface AgentsWritten {
  readonly agents: readonly ResolvedAgent[]
  readonly receipts: readonly MutationReceipt[]
}
const BudgetPayload = strictStruct({ budget: Schema.optionalKey(WindowSetting), rev })
const SettingsGroup = HttpApiGroup.make("settings")
  .add(get("modelNames", "/models/names", ok<NameTable>()))
  .add(post("pullModelNames", "/models/names", ok<NameTable>()))
  .add(get("proxy", "/network/proxy", ok<typeof ProxySetting.Type | null>()))
  .add(put("setProxy", "/network/proxy", ok<typeof ProxySetting.Type | null>(), { payload: ProxyPayload }))
  .add(get("decision", "/decision", ok<DecisionConfigType | null>()))
  .add(put("setDecision", "/decision", ok<DecisionConfigType | null>(), { payload: DecisionConfig }))
  .add(post("testDecision", "/decision/test", ok<DecisionProbe>()))
  .add(get("agents", "/agents", ok<readonly ResolvedAgent[]>()))
  .add(get("agent", "/agents/:id", ok<ResolvedAgent>()))
  .add(
    get("instructions", "/agents/:id/instructions", ok<InstructionProjection>(), {
      query: { work: Schema.optionalKey(Schema.String) },
    }),
  )
  .add(put("setAgent", "/agents/:id", ok<AgentsWritten>(), { payload: AgentPayload }))
  .add(post("setAgents", "/agents/batch", ok<AgentsWritten>(), { payload: AgentsPayload }))
  // the install's recent transcript budget as resolved (a story's window rides its view, library.ts `CardView.window`)
  .add(get("budget", "/budget", WindowBudget))
  .add(put("setBudget", "/budget", WindowBudget, { payload: BudgetPayload }))
  // what outside agents (MCP) may do, read at each of their calls (outside.ts)
  .add(get("outside", "/outside", ok<OutsideSettings>()))
  .add(put("setOutside", "/outside", ok<OutsideSettings>(), { payload: OutsideSettings }))
  .add(get("storage", "/storage", ok<StorageStats>()))
  .add(post("reclaimStorage", "/storage/reclaim", ok<StorageReclaimResult>(), { payload: StorageReclaimPayload }))

const CardsGroup = HttpApiGroup.make("cards")
  .add(get("list", "/cards", ok<readonly CardRow[]>()))
  .add(get("locals", "/locals", ok<Record<string, Local>>()))
  .add(post("create", "/cards/new", ok<CardInstallResult>(), { payload: NewCardPayload }))
  .add(post("link", "/cards/link", ok<CardInstallResult>(), { payload: LinkCardPayload }))
  .add(get("view", "/cards/:id", ok<CardView>()))
  .add(del("remove", "/cards/:id", ok<readonly CardRow[]>()))
  .add(get("whole", "/cards/:id/whole", ok<CardWholeResult>()))
  .add(put("saveWhole", "/cards/:id/whole", ok<CardSaveResult>(), { payload: WholeCardPayload }))
  .add(get("local", "/cards/:id/local", ok<Local>()))
  .add(put("setLocal", "/cards/:id/local", ok<Local>(), { payload: ok<typeof LocalMetadataPayload.Type>() }))
  .add(put("setLocalNames", "/cards/:id/local/names", ok<Local>(), { payload: BindingsPayload }))
  .add(put("toggle", "/cards/:id/toggle", ok<{ ok: true; card: CardRow }>(), { payload: TogglePayload }))

const DepotsGroup = HttpApiGroup.make("depots")
  .add(get("list", "/depots", ok<readonly DepotRow[]>()))
  .add(post("add", "/depots", ok<readonly DepotRow[]>(), { payload: DepotCreatePayload }))
  .add(get("view", "/depots/:id", ok<DepotView>()))
  .add(del("remove", "/depots/:id", ok<readonly DepotRow[]>()))
  .add(post("pull", "/depots/:id/pull", ok<CardInstallResult>(), { payload: PullCardPayload }))

const AuthorGroup = HttpApiGroup.make("author")
  .add(post("compile", "/author/compile", ok<CompileResult>(), { payload: CompilePayload }))
  .add(post("sort", "/author/sort", ok<SortResult>(), { payload: SortPayload }))
  .add(post("review", "/author/review", ok<ReviewResult>(), { payload: ReviewPayload }))
  .add(post("preview", "/preview", ok<PreviewNarrateResult>(), { payload: ok<PreviewPayload>() }))

/** A view's `previewAct` on its story: the move on the head's state or the one given, under the head's next seed or the
 *  one given (session-act.ts). */
const PreviewActPayload = Schema.Struct({
  action: LogicTrigger,
  state: Schema.optionalKey(Schema.Json),
  seed: Schema.optionalKey(Schema.Int),
})

const StoryGroup = HttpApiGroup.make("story")
  .add(get("card", "/card", ok<CardView>(), withStory))
  .add(get("context", "/context", ok<ActiveContextView>(), { headers: StoryHeader, query: { node: Schema.String } }))
  .add(get("nodes", "/nodes", ok<TimelineSnapshot>(), withStory))
  .add(get("nodeDetail", "/nodes/:id/detail", ok<TurnDetail>(), withStory))
  .add(get("nodeTrace", "/nodes/:id/trace", ok<readonly Call[]>(), withStory))
  .add(get("nodeNote", "/nodes/:id/note", ok<NoteText>(), { headers: StoryHeader, query: { key: Schema.String } }))
  .add(post("stop", "/stop", ok<StopResult>(), { headers: StoryHeader, query: { runId: Schema.optionalKey(RunId) } }))
  .add(post("previewAct", "/preview-act", ok<PreviewActResult>(), { headers: StoryHeader, payload: PreviewActPayload }))

/** Every catalog operation that answers in JSON, its own input and output (catalog/registry.ts); one that streams sits
 *  beside the contract (serve-capabilities.ts). No story, row or session is touched. */
type CapabilityEndpoint = {
  [K in AnsweredDoor]: HttpApiEndpoint.HttpApiEndpoint<
    K,
    "POST",
    `/capabilities/${K}`,
    never,
    never,
    Ops[K]["input"],
    never,
    Ops[K]["output"]
  >
}[AnsweredDoor]
const CapabilitiesGroup = HttpApiGroup.make("capabilities").add(
  ...(opsFor(catalog, { surface: "http" })
    .filter((d) => !d.streams)
    .map((d) => post(d.name, `/capabilities/${d.name}`, d.output, { payload: d.input })) as unknown as [
    CapabilityEndpoint,
    ...CapabilityEndpoint[],
  ]),
)

/** The catalog's writes for the player's own hands (#352 M3): receipts (`target` as `kind/id`) and
 *  undo, card drafts and the workshop's "open". */
const Conversation = { conversation: Schema.optionalKey(Schema.String) }
const WritesGroup = HttpApiGroup.make("writes")
  .add(
    get("receipts", "/receipts", ok<{ readonly receipts: readonly ReceiptView[] }>(), {
      query: { ...Conversation, target: Schema.optionalKey(Schema.String) },
    }),
  )
  .add(get("receipt", "/receipts/:id", ok<ReceiptView>()))
  .add(post("undoSegment", "/receipts/:id/undo-segment", ok<ReceiptView>()))
  .add(post("undo", "/receipts/:id/undo", ok<ReceiptView>()))
  .add(get("drafts", "/drafts", ok<{ readonly drafts: readonly CardDraft[] }>(), { query: Conversation }))
  .add(get("draft", "/drafts/:id", ok<DraftView>()))
  .add(post("openDraft", "/drafts/:id/open", ok<OpenedDraft>()))
  .add(del("discardDraft", "/drafts/:id", ok<{ readonly ok: true }>()))

export const TavernApi = HttpApi.make("tavern")
  .add(HostGroup)
  .add(StoriesGroup)
  .add(CheckpointsGroup)
  .add(PersonasGroup)
  .add(AppearanceGroup)
  .add(HatsGroup)
  .add(PacksGroup)
  .add(SecretsGroup)
  .add(ProvidersGroup)
  .add(ExternalMcpGroup)
  .add(SettingsGroup)
  .add(CardsGroup)
  .add(DepotsGroup)
  .add(AuthorGroup)
  .add(StoryGroup)
  .add(CapabilitiesGroup)
  .add(ChatsGroup)
  .add(WritesGroup)

// ── Type-only views of the contract ──────────────────────────────────────────────────────────────────────────────────

type Groups = (typeof TavernApi)["groups"]
type GroupByName<G extends keyof Groups> = Groups[G]
type TypeOf<S> = [S] extends [never] ? never : S extends Schema.Top ? S["Type"] : never

/** Request payload type of an endpoint by group and name (`cli-host.ts`, which sends through `HttpApiClient`). */
export type ApiPayload<G extends keyof Groups, E extends keyof GroupByName<G>["endpoints"]> = TypeOf<
  HttpApiEndpoint.Payload<GroupByName<G>["endpoints"][E]>
>

// The browser client (`packages/client/src/route.ts`) names an endpoint by `"<METHOD> <path>"` and reads these with
// `import type` only: its bundle carries no `TavernApi` and no schema (the client build's `typeOnlyIds` gate), so it
// sends values as they are, with no encoder; `route` above refuses a schema that would need one.

type AnyEndpoint = { [G in keyof Groups]: Groups[G]["endpoints"][keyof Groups[G]["endpoints"]] }[keyof Groups]
type RouteOf<E> = E extends { readonly method: infer M extends string; readonly path: infer P extends string }
  ? `${M} ${P}`
  : never
/** Every endpoint in `TavernApi` as `"<METHOD> <path>"`. */
export type ApiRoute = RouteOf<AnyEndpoint>
type At<R extends ApiRoute> = R extends `${infer M} ${infer P}`
  ? Extract<AnyEndpoint, { readonly method: M; readonly path: P }>
  : never
/** The path's `:name` segments. */
export type RouteParamName<R extends ApiRoute> = PathParamNames<R extends `${string} ${infer P}` ? P : never>
export type RouteSuccess<R extends ApiRoute> = TypeOf<HttpApiEndpoint.Success<At<R>>>
/** `never` when the route takes no body. */
export type RoutePayload<R extends ApiRoute> = TypeOf<HttpApiEndpoint.Payload<At<R>>>
/** `never` when the route takes no query. */
export type RouteQuery<R extends ApiRoute> = TypeOf<HttpApiEndpoint.Query<At<R>>>
/** The routes that read the open story from `x-tavern-story`. */
export type StoryRoute = {
  [R in ApiRoute]: NamesStory<TypeOf<HttpApiEndpoint.Headers<At<R>>>> extends true ? R : never
}[ApiRoute]
type NamesStory<H> = [H] extends [never] ? false : "x-tavern-story" extends keyof H ? true : false
