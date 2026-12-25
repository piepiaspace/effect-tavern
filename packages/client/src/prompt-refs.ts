// What `@` can name in an Agent's line (#369): the shelf's cards, the drafts it wrote, the templates, packs, connections and
// personas, and the manual's pages; first of all, what the player has in view. A name goes into the line as plain words,
// and apart from it a `PromptRef` goes with the line, by which the Agent finds the object.
import type { PromptRef, PromptRefKind } from "@effect-tavern/runtime/src/prompt-input.ts"
import { registry } from "./atom.ts"
import { held } from "./chat-state.ts"
import type { Key } from "./i18n.ts"
import { cards, cardTitle, hats, packs, personas, providers, stories } from "./library.ts"
import { req } from "./route.ts"
import { activeOf, tabs } from "./tab-state.ts"

export const KIND_NAMES: Readonly<Record<PromptRefKind, Key>> = {
  card: "composer.kindCard",
  draft: "composer.kindDraft",
  hat: "composer.kindHat",
  pack: "composer.kindPack",
  provider: "composer.kindProvider",
  persona: "composer.kindPersona",
  doc: "composer.kindDoc",
}
/** The card-writing guide the server ships, by its page id. */
export const CARD_GUIDE = "skill/card-author"

export const refKey = (r: Pick<PromptRef, "kind" | "id">): string => `${r.kind}:${r.id}`
export const withRef = (refs: readonly PromptRef[], ref: PromptRef): readonly PromptRef[] =>
  refs.some((r) => refKey(r) === refKey(ref)) ? refs : [...refs, ref]
export const withoutRef = (refs: readonly PromptRef[], ref: PromptRef): readonly PromptRef[] =>
  refs.filter((r) => refKey(r) !== refKey(ref))
/** How a named object reads in the line. */
export const inLine = (ref: PromptRef): string => `「${ref.label}」`

/** The card in view: the active tab's, the one whose failed turn this conversation is about, else the one another open
 *  tab is on, the newest first. */
export const cardInView = (): string | null => {
  const strip = registry.get(tabs)
  const own = activeOf(strip).card
  if (own !== null) return own
  const about = registry.get(held)?.grant?.conversationId
  const story = about === undefined ? undefined : registry.get(stories)?.stories.find((s) => s.id === about)
  return story?.card ?? strip.list.findLast((t) => t.card !== null)?.card ?? null
}

const KEEP_MS = 30_000
let fetched: { readonly at: number; readonly refs: Promise<readonly PromptRef[]> } | undefined
/** What the page does not hold already. A list that does not answer is left out: the rest can still be named. */
const elsewhere = (): Promise<readonly PromptRef[]> => {
  if (fetched && Date.now() - fetched.at < KEEP_MS) return fetched.refs
  const drafts = req("GET /drafts").then(
    (r) => r.drafts.map((d): PromptRef => ({ kind: "draft", id: d.id, label: d.title ?? d.summary })),
    () => [],
  )
  const docs = req("POST /capabilities/docs.list", { payload: {} }).then(
    (r) => r.pages.map((p): PromptRef => ({ kind: "doc", id: p.id, label: p.title })),
    () => [],
  )
  const refs = Promise.all([drafts, docs]).then((lists) => lists.flat())
  fetched = { at: Date.now(), refs }
  return refs
}

const here = (): readonly PromptRef[] => [
  ...registry.get(cards).map((c): PromptRef => ({ kind: "card", id: c.id, label: cardTitle(c) ?? c.id })),
  ...registry.get(hats).map((h): PromptRef => ({ kind: "hat", id: h.id, label: h.name })),
  ...registry.get(packs).map((p): PromptRef => ({ kind: "pack", id: p.id, label: p.name })),
  ...registry.get(providers).map((p): PromptRef => ({ kind: "provider", id: p.id, label: p.name })),
  ...registry.get(personas).map((p): PromptRef => ({ kind: "persona", id: p.id, label: p.name })),
]
const ORDER = Object.keys(KIND_NAMES) as PromptRefKind[]
/** Rows a kind shows before a query narrows it, and after. */
const [UNASKED, ASKED] = [4, 12]

/** `all` as `query` narrows it: what is in view first, then kind by kind, a name that starts with the query before one
 *  that only holds it. */
export const matching = (all: readonly PromptRef[], query: string, first: string | null): readonly PromptRef[] => {
  const q = query.trim().toLowerCase()
  const rank = (r: PromptRef) => {
    const at = r.label.toLowerCase().indexOf(q)
    return at === 0 ? 0 : at > 0 ? 1 : r.id.toLowerCase().includes(q) ? 2 : 3
  }
  const hits = all.map((ref) => ({ ref, rank: rank(ref) })).filter((h) => h.rank < 3)
  const viewed = hits.find(({ ref }) => ref.kind === "card" && ref.id === first)?.ref
  const rest = ORDER.flatMap((kind) =>
    hits
      .filter(({ ref }) => ref.kind === kind && ref !== viewed)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, q ? ASKED : UNASKED)
      .map(({ ref }) => ref),
  )
  return viewed ? [viewed, ...rest] : rest
}
export const findRefs = async (query: string): Promise<readonly PromptRef[]> =>
  matching([...here(), ...(await elsewhere())], query, cardInView())
