// The card page's derivations from the card's projection (runtime library.ts `CardView`): the chip row, and an opening's preview
// and search. Pure: no Solid, no DOM.
import type { ShownGreeting as Greeting } from "@effect-tavern/runtime/src/card.ts"
import { fieldLabel } from "@effect-tavern/runtime/src/state.ts"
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
/** The start of an opening's prose for its card, under its marks: its first paragraphs run together, enough of them to
 *  fill the card's two lines at its widest. */
export const lead = (text: string): string => {
  let [end, seen] = [0, 0]
  for (const line of text.split("\n")) {
    end += line.length + 1
    if ((seen += line.trim().length) >= 200) break
  }
  return plain(text.slice(0, end)).replace(/\s+/g, " ").trim()
}
/** Whether an opening holds every term of `q`, by substring over its folded title and text (`-` negates). */
export const admitsOpening = (g: Greeting, q: string): boolean => {
  const hay = [g.title ?? "", g.text].map(fold)
  return parse(q).every((x) => hay.some((s) => s.includes(x.word)) !== x.not)
}
