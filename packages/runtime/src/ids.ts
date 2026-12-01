import { Schema } from "effect"

const storedId = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed())

export const StoryId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("StoryId"))
export type StoryId = typeof StoryId.Type

export const NodeId = Schema.Natural.pipe(Schema.brand("NodeId"))
export type NodeId = typeof NodeId.Type

export const CardId = storedId.pipe(Schema.brand("CardId"))
export type CardId = typeof CardId.Type

export const PackId = storedId.pipe(Schema.brand("PackId"))
export type PackId = typeof PackId.Type

export const PersonaId = storedId.pipe(Schema.brand("PersonaId"))
export type PersonaId = typeof PersonaId.Type

export const HatId = storedId.pipe(Schema.brand("HatId"))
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
  Schema.isPattern(/^(?:(?:card|pack):[^#]+(?:#[^#]+)?|memory:[^/]+\/[\s\S]*)$/),
).pipe(Schema.brand("ResourceId"))
export type ResourceId = typeof ResourceId.Type

export const entryResourceId = (source: "card" | "pack", entry: string, section?: string): ResourceId =>
  ResourceId.make(`${source}:${entry}${section === undefined ? "" : "#" + section}`)
export const memoryResourceId = (product: ProductId, key: string): ResourceId =>
  ResourceId.make(`memory:${product}/${encodeURIComponent(key)}`)

export function parseResourceId(id: ResourceId) {
  const colon = id.indexOf(":")
  const body = id.slice(colon + 1)
  if (id.startsWith("memory:")) {
    const slash = body.indexOf("/")
    return {
      source: "memory" as const,
      product: ProductId.make(body.slice(0, slash)),
      encodedKey: body.slice(slash + 1),
    }
  }
  const hash = body.indexOf("#")
  const entry = hash < 0 ? body : body.slice(0, hash)
  const section = hash < 0 ? undefined : body.slice(hash + 1)
  if (id.startsWith("card:")) return { source: "card" as const, entry, section }
  const slash = entry.indexOf("/")
  return {
    source: "pack" as const,
    entry,
    section,
    pack: slash < 0 ? entry : entry.slice(0, slash),
    item: slash < 0 ? entry : entry.slice(slash + 1),
  }
}

export { ProviderId, SecretId, ModelId } from "@effect-tavern/provider/src/ids.ts"
