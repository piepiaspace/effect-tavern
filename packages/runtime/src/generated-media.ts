// The pictures and sounds a record names: what an outside tool made in a chat, by its hash and kind and never by where it
// is served; and what a turn shows of the card's own catalogs.
import { Schema } from "effect"

/** An object an outside tool made, as the host keeps it: its bytes' hash and what they are. A record names this and
 *  never where it is served, which is the host's (`mediaUrl`). */
export const MediaAsset = Schema.Struct({
  hash: Schema.String,
  ext: Schema.String,
  mime: Schema.String,
  kind: Schema.Literals(["image", "audio"]),
})
export type MediaAsset = typeof MediaAsset.Type
/** Where a host serves a stored object. Derived each time it is shown, never written down. */
export const mediaUrl = (hash: string, ext: string): string => `/__media/${hash}.${ext}`

/** A picture a theater picked from a catalog of the card's. */
export interface CatalogIllustration {
  readonly theaterId: string
  readonly catalog: string
  readonly id: string
  readonly afterParagraph: number
}
/** What a turn shows and plays of the card's catalogs. */
export interface NodeMedia {
  illustrations?: readonly CatalogIllustration[]
  portraits?: readonly { id: string; catalog: string; item: string }[]
  bgm?: { catalog: string; id: string }
}
