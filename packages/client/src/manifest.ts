// The card page's derivations from the card's projection (runtime library.ts `CardView`): the chip row, and an opening's line in
// the list. Pure: no Solid, no DOM.
import type { ShownGreeting as Greeting } from "@effect-tavern/runtime/src/card.ts"
import { labels, patchOp } from "@effect-tavern/runtime/src/phrase.ts"
import { fieldLabel, normalizePointer } from "@effect-tavern/runtime/src/state.ts"
import { compiledOf } from "./card-state.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { t } from "./i18n.ts"
import { plain } from "./markdown.ts"
import { FLAGS, parse } from "./query.ts"
import { fold } from "./stories.ts"

/** A chip on the page's row: the harness's word for what the card is, with the
 *  list it stands for (a tap opens it, card.tsx). */
export interface Chip {
  label: string // a word of the chrome in the locale in force
  items?: readonly string[]
}
/** Mode, then each mechanism the card has (query.ts FLAGS, the shelf's `#` words), each with what it stands for: the
 *  visible fields' labels, the lore's size, the openings' count. The fiction's module labels are the author's, not a spec of play (§2): not drawn. */
export const chips = (c: CardView): Chip[] => {
  const items = {
    fields: compiledOf(c.state)
      .listFields()
      .filter((f) => !f.annotations.hidden)
      .map(fieldLabel),
    lore: [t("common.entries", { n: c.lore.entries }), t("card.loreLayers", { n: c.lore.layers })],
    openings: [t("card.openingsCount", { n: c.greetings.length })],
  }
  const has = (k: keyof typeof items) => (k === "fields" ? items.fields.length > 0 : c.facets[k])
  return [
    { label: t(c.facets.hasPlayerCharacter === false ? "card.modeAuthor" : "card.modeParticipant") },
    ...FLAGS.filter(([k]) => has(k)).map(([k, key]) => ({ label: t(key), items: items[k] })),
  ]
}
/** An opening's first line, for the list, under its marks. */
export const firstLine = (text: string): string => plain(text.trim().split(/\r?\n/)[0] ?? "")
type Op = NonNullable<Greeting["patches"]>[number]
const setsWord = (op: Op) => op.op !== "remove" && typeof op.value === "string"
/** The ops of an opening a player may see: none under a hidden field. */
const shownOps = (c: CardView, g: Greeting): Op[] => {
  const hidden = compiledOf(c.state)
    .listFields()
    .filter((f) => f.annotations.hidden)
    .map((f) => f.pointer)
  return (g.patches ?? []).filter((op) => {
    const p = normalizePointer(op.path)
    return !hidden.some((h) => p === h || p.startsWith(h + "/"))
  })
}
/** All visible state changes an opening makes at the start, words first (a route's name tells most). */
export const openingTags = (c: CardView, g: Greeting): string[] => {
  const ops = shownOps(c, g)
  const by = labels(compiledOf(c.state))
  return [...ops.filter(setsWord), ...ops.filter((op) => !setsWord(op))].map((op) => patchOp(op, by))
}
/** What an opening sets at the start, as one phrase: its first word set (a route's name tells most), else its first set. */
export const openingTag = (c: CardView, g: Greeting): string | undefined => {
  const sets = shownOps(c, g).filter((op) => op.op !== "remove")
  const op = sets.find(setsWord) ?? sets[0]
  return op && patchOp(op, labels(compiledOf(c.state)))
}
/** Whether an opening holds every term of `q`, by substring over its folded text and its state tags (`-` negates). */
export const admitsOpening = (c: CardView, g: Greeting, q: string): boolean => {
  const terms = parse(q)
  if (!terms.length) return true
  const hay = [g.text, ...openingTags(c, g)].map(fold)
  return terms.every((x) => hay.some((s) => s.includes(x.word)) !== x.not)
}
