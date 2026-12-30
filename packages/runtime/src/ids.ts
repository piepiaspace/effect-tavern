import { ModelId, ProviderId } from "@effect-tavern/provider/src/ids.ts"
import { Schema } from "effect"

const storedId = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed())

export const StoryId = /* @__PURE__ */ (() => Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("StoryId")))()
export type StoryId = typeof StoryId.Type

export const NodeId = /* @__PURE__ */ (() => Schema.Natural.pipe(Schema.brand("NodeId")))()
export type NodeId = typeof NodeId.Type

/** One run on a conversation (run-gate.ts): minted by its gate when the run starts, opaque, unique across restarts,
 *  never stored. A stop, a cut or an answer that names it reaches that run alone. */
export const RunId = /* @__PURE__ */ (() => Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("RunId")))()
export type RunId = typeof RunId.Type

export const CardId = storedId.pipe(Schema.brand("CardId"))
export type CardId = typeof CardId.Type

export const StoredPackId = Schema.String.pipe(Schema.brand("PackId"))
export const PackId = StoredPackId.check(Schema.isMinLength(1), Schema.isTrimmed())
export type PackId = typeof PackId.Type

export const StoredPersonaId = Schema.String.pipe(Schema.brand("PersonaId"))
export const PersonaId = StoredPersonaId.check(Schema.isMinLength(1), Schema.isTrimmed())
export type PersonaId = typeof PersonaId.Type

export const StoredHatId = Schema.String.pipe(Schema.brand("HatId"))
export const HatId = StoredHatId.check(Schema.isMinLength(1), Schema.isTrimmed())
export type HatId = typeof HatId.Type

export const DepotId = storedId.pipe(Schema.brand("DepotId"))
export type DepotId = typeof DepotId.Type

export const EntityId = storedId.pipe(Schema.brand("EntityId"))
export type EntityId = typeof EntityId.Type

export const ProductId = storedId.pipe(Schema.brand("ProductId"))
export type ProductId = typeof ProductId.Type

export const ObjectId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(Schema.brand("ObjectId"))
export type ObjectId = typeof ObjectId.Type

export const ResourceId = Schema.String.check(
  Schema.isPattern(/^(?:card:[^#]+(?:#[^#]+)?|pack:(?:[^/]+\/)?[^/#]+(?:#[^#]+)?)$/),
).pipe(Schema.brand("ResourceId"))
export type ResourceId = typeof ResourceId.Type
export const isResourceId = Schema.is(ResourceId)

export const entryResourceId = (source: "card" | "pack", entry: string, section?: string): ResourceId =>
  ResourceId.make(`${source}:${entry}${section === undefined ? "" : "#" + section}`)

export function parseResourceId(id: ResourceId) {
  const colon = id.indexOf(":")
  const body = id.slice(colon + 1)
  const slash = id.startsWith("pack:") ? body.indexOf("/") : -1
  const hash = body.indexOf("#", slash + 1)
  const entry = hash < 0 ? body : body.slice(0, hash)
  const section = hash < 0 ? undefined : body.slice(hash + 1)
  if (id.startsWith("card:")) return { source: "card" as const, entry, section }
  return {
    source: "pack" as const,
    entry,
    section,
    pack: slash < 0 ? entry : entry.slice(0, slash),
    item: slash < 0 ? entry : entry.slice(slash + 1),
  }
}

/** A model as a setting names it: the connection and the model it lists, one value and never a half of it. */
export const Pair = /* @__PURE__ */ (() => Schema.Struct({ provider: ProviderId, model: ModelId }))()
export type Pair = typeof Pair.Type

export { ProviderId, SecretId, ModelId } from "@effect-tavern/provider/src/ids.ts"
export { ExternalMcpId } from "./external-mcp-id.ts"
