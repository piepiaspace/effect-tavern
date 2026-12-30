// The pictures and sounds outside tools make: what a record keeps of one (its hash and kind, never where it is served),
// what a turn holds of its companions' (pipeline/stages/media.ts), and how a reader is shown them beside the card's own.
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

/** What a media companion made for a turn (pipeline/stages/media.ts). `agent` is the role that made it: whom to ask for
 *  it again. */
type Made = Pick<MediaAsset, "hash" | "ext" | "mime"> & { readonly agent: string; readonly label?: string }
interface Placed<Slot> {
  readonly illustrations?: readonly (Slot & Made & { readonly afterParagraph: number; readonly aspect?: string })[]
  readonly audio?: readonly (Slot & Made)[]
}
/** What a run made, before the node gives it a place. */
export type MadeMedia = Placed<unknown>
/** As the node keeps it. `itemId` is the place itself, the harness's own: an item made again keeps it whatever the new
 *  bytes are, and two places that hold the same bytes (one `hash`) are two items. */
export type GeneratedMedia = Placed<{ readonly itemId: string }>
/** Every stored object a node's own media names. */
export const generatedHashes = (made: GeneratedMedia | undefined): readonly string[] =>
  made ? [...(made.illustrations ?? []), ...(made.audio ?? [])].map((m) => m.hash) : []

/** A picture a theater picked from a catalog of the card's. */
export interface CatalogIllustration {
  readonly theaterId: string
  readonly catalog: string
  readonly id: string
  readonly afterParagraph: number
}
/** One a media companion made, served from the host's store. */
export interface GeneratedAudio {
  readonly itemId: string
  readonly agent: string
  readonly hash: string
  readonly url: string
  readonly label?: string
}
export interface GeneratedIllustration extends GeneratedAudio {
  readonly afterParagraph: number
  readonly aspect?: string
}
export type NodeIllustration = CatalogIllustration | GeneratedIllustration
export const isGenerated = (ill: NodeIllustration): ill is GeneratedIllustration => "itemId" in ill

/** What a turn shows and plays: its catalog picks and what its companions made, each in one list. */
export interface NodeMedia {
  illustrations?: readonly NodeIllustration[]
  audio?: readonly GeneratedAudio[]
  portraits?: readonly { id: string; catalog: string; item: string }[]
  bgm?: { catalog: string; id: string }
}

/** A node's media as a reader is shown it: what the card's catalogs give it, then what its companions made. */
export const withGenerated = (base: NodeMedia | undefined, made: GeneratedMedia | undefined): NodeMedia | undefined => {
  if (!made?.illustrations?.length && !made?.audio?.length) return base
  const shown = <T extends Made & { readonly itemId: string }>({ mime: _mime, ext, ...m }: T) => ({
    ...m,
    url: mediaUrl(m.hash, ext),
  })
  const illustrations = [...(base?.illustrations ?? []), ...(made.illustrations ?? []).map(shown)]
  return {
    ...base,
    ...(illustrations.length && { illustrations }),
    ...(made.audio?.length && { audio: made.audio.map(shown) }),
  }
}
