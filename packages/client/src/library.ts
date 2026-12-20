// The install as the server last answered it, one atom per read, each replaced whole by the answer to the next read or
// write (wire.ts): the stories and which one is open, every card on the shelf, the personas, each card's local row,
// the card libraries, and the player's settings (the model providers, the key vault as hints, which model runs each
// stage, the decision model, the hats, the writing packs).
import type { DecisionConfig } from "@effect-tavern/provider/src/decision.ts"
import type { NameTable } from "@effect-tavern/provider/src/names.ts"
import type { Provider, SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import type { CardRow as ShelfCard, DepotRow, Persona, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"
import * as Atom from "./atom.ts"

/** The library (GET /stories, /personas, /cards/<id>/local): every card's stories and which is open (a story is one root's tree),
 *  the player's personas, and each card's local row (new-story pack and persona preferences, tags, names). Read at open. */
/** `current` is none on an empty library: the client is on the first card's page, no story yet. */
export const stories = Atom.make<{ current: StoryId | null; stories: readonly StoryRow[] } | null>(null).pipe(
  Atom.keepAlive,
)
/** Something runs on the story: its turn, its motifs, or the keeping of its notes. */
export const isRunning = (s: StoryRow): boolean =>
  s.busy !== null || s.preparing !== undefined || s.keeping !== undefined
const background = (kind: "preparing" | "keeping") =>
  Atom.make((get) => {
    const listing = get(stories)
    return listing?.stories.find((s) => s.id === listing.current)?.[kind]
  })
/** The open story's background work, by the node it stands on: motifs, and the branch's notes. */
export const preparing = background("preparing")
export const keeping = background("keeping")
export const personas = Atom.make<readonly Persona[]>([]).pipe(Atom.keepAlive)
export const locals = Atom.make<Readonly<Record<string, Local>>>({}).pipe(Atom.keepAlive)
/** The player's settings (GET /providers, /secrets, /routing, /hats, /packs): the model providers, the key vault as hints,
 *  which (provider, model) runs each stage, the hats (提示词模板 in the UI), and the writing packs. */
export const providers = Atom.make<readonly Provider[]>([]).pipe(Atom.keepAlive)
/** Every card of the install (GET /cards, server shelf.ts): the sidebar's shelf (side.tsx, searched by query.ts), and
 *  what a persona's picks are named by. A row says how its card got here (`origin`); a new install has none. */
export const cards = Atom.make<readonly ShelfCard[]>([]).pipe(Atom.keepAlive)
/** A card's name: its row's title, or its id when the shelf no longer has it. */
export const cardTitle = (c: Pick<ShelfCard, "title"> | string | null | undefined): string =>
  !c ? "" : typeof c === "string" ? c : c.title
/** The card libraries the install knows (GET /depots, server depot.ts): places cards can be taken from, none until the
 *  player adds one. What a library holds is read when it is opened (wire.ts `viewDepot`), never kept. */
export const depots = Atom.make<readonly DepotRow[]>([]).pipe(Atom.keepAlive)
export const secrets = Atom.make<readonly SecretView[]>([]).pipe(Atom.keepAlive)
/** The model-name table (GET /models/names), read through provider names.ts `identify`: a model id's name, owner, family. Empty `version` before read. */
export const nameTable = Atom.make<NameTable>({ version: "", names: {} }).pipe(Atom.keepAlive)
export const routing = Atom.make<Routing>({}).pipe(Atom.keepAlive)
/** What a request is routed by, one value that moves whenever either part does: the routing row (each stage's model
 *  and hat, the recent transcript's ceiling) and the providers (each model's format and what it takes). */
export const routed = Atom.make((get) => ({ routing: get(routing), providers: get(providers) }))
export const defaultProxy = Atom.make<string | false | null>(null).pipe(Atom.keepAlive)
/** The decision model's connection (GET /decision; provider decision.ts): a second kind of model with its own address
 *  and key, never among the stage models. null until one is saved. */
export const decision = Atom.make<DecisionConfig | null>(null).pipe(Atom.keepAlive)
export const hats = Atom.make<readonly Hat[]>([]).pipe(Atom.keepAlive)
/** A writing pack as GET /packs lists it: `default` on the install's default pack (below every card, unless mounted). */
export type Pack = Layer & { readonly default?: boolean }
export const packs = Atom.make<readonly Pack[]>([]).pipe(Atom.keepAlive)
