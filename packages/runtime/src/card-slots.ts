// Canonical inventory of author-written text slots and conditions on a Card.
// Shared by card lint (`lint.ts`), layer hole scanning (`layer.ts`), Prompt Tree preview (`preview.ts`), and `view.ts`.
import type { Card } from "./card.ts"
import type { Cond } from "./cond.ts"
import { unlockPath, unlocks, whenPaths } from "./paths.ts"
import { storybookConds, storybookTexts } from "./storybook.ts"
import type { ConstValue } from "./view-shell.ts"

const constStrings = (path: string, v: ConstValue): [string, string][] =>
  typeof v === "string"
    ? [[path, v]]
    : typeof v === "object"
      ? Object.entries(v).flatMap(([k, x]) => constStrings(path + "." + k, x))
      : []

const promptStrings = (node: unknown, path: string): [string, string][] => {
  if (!node || typeof node !== "object") return []
  if (Array.isArray(node)) return node.flatMap((x, i) => promptStrings(x, `${path}[${i}]`))
  return Object.entries(node).flatMap(([k, v]): [string, string][] =>
    k === "x-prompt" && typeof v === "string" ? [[path + ".x-prompt", v]] : promptStrings(v, path + "." + k),
  )
}

/** An entry's text slots: its face (title, summary, judge), its text/layers, then its sections. */
export const loreTextSlots = (entries: Card["lore"]): [string, string][] =>
  entries.flatMap((e) => [
    ...(e.title !== undefined ? [[`lore.${e.id}.title`, e.title] as [string, string]] : []),
    ...(e.summary !== undefined ? [[`lore.${e.id}.summary`, e.summary] as [string, string]] : []),
    ...(e.judge !== undefined ? [[`lore.${e.id}.judge`, e.judge] as [string, string]] : []),
    ...(e.text !== undefined && (e.text.trim() || !e.sections?.length)
      ? [[`lore.${e.id}.text`, e.text] as [string, string]]
      : []),
    ...(e.layers ?? []).map((t, i): [string, string] => [`lore.${e.id}.layers[${i}]`, t]),
    ...(e.sections ?? []).flatMap((section): [string, string][] => {
      const path = "lore." + e.id + ".sections." + section.id
      return section.title === undefined
        ? [[path, section.text]]
        : [
            [path + ".title", section.title],
            [path, section.text],
          ]
    }),
  ])

/** Author-written prose slots on a card (used by prose lint rules like `field-in-prose` and `inline-theater`). */
export const cardProseSlots = (card: Omit<Card, "id">): [string, string][] => [
  ...(card.persona?.text ? [["persona.text", card.persona.text] as [string, string]] : []),
  ...card.fiction.flatMap((f): [string, string][] => (f.text ? [[`fiction.${f.id}.text`, f.text]] : [])),
  ...card.greetings.flatMap((g, i): [string, string][] => [
    ...(g.text ? [[`greetings[${i}].text`, g.text] as [string, string]] : []),
    ...(g.note ? [[`greetings[${i}].note`, g.note] as [string, string]] : []),
  ]),
  ...(card.passages ?? []).flatMap((g, i): [string, string][] => [
    ...(g.text ? [[`passages[${i}].text`, g.text] as [string, string]] : []),
    ...(g.note ? [[`passages[${i}].note`, g.note] as [string, string]] : []),
  ]),
  ...loreTextSlots(card.lore.filter((e) => e.enabled !== false)),
  ...(card.storybook?.knots ?? []).map((k): [string, string] => [`storybook.knots.${k.id}.brief`, k.brief]),
]

/** Every author-written text slot on a card where name or state holes can sit, with its canonical path. */
export const cardTextSlots = (
  card: Omit<Card, "id">,
  options: { readonly includePersona?: boolean } = {},
): [string, string][] => {
  const prose =
    options.includePersona === false
      ? cardProseSlots(card).filter(([path]) => path !== "persona.text")
      : cardProseSlots(card)
  return [
    ...prose,
    ...(card.views ?? []).flatMap((v) => constStrings("views." + v.id + ".consts", v.consts ?? {})),
    ...(card.theaters ?? []).flatMap((t): [string, string][] => [
      [`theaters.${t.id}.text`, t.text],
      ...(t.judge !== undefined ? [[`theaters.${t.id}.judge`, t.judge] as [string, string]] : []),
    ]),
    ...card.guard.map((g, i): [string, string] => [`guard[${i}]`, g]),
    ...storybookTexts(card.storybook).filter(([path]) => !path.endsWith(".brief")),
    ...(card.state ? promptStrings(card.state.schema, "state.schema") : []),
  ]
}

/** Every `Cond` over state/events/lore/derived/meta declared on a card, with its canonical path. */
export const cardConds = (card: Card): [string, Cond][] => [
  ...(card.passages ?? []).map((p, i): [string, Cond] => [`passages[${i}].when`, p.when]),
  ...whenPaths("fiction", card.fiction),
  ...(card.over ? [["over", card.over] as [string, Cond]] : []),
  ...card.lore.flatMap((e): [string, Cond][] => [
    ...unlocks(e).map((c, i): [string, Cond] => [unlockPath(e, i), c]),
    ...(e.offer ? [[`lore.${e.id}.offer`, e.offer] as [string, Cond]] : []),
  ]),
  ...whenPaths("theaters", card.theaters ?? []),
  ...(card.views ?? []).flatMap((v): [string, Cond][] => (v.when ? [["views." + v.id + ".when", v.when]] : [])),
  ...(card.catalogs ?? []).flatMap((c) =>
    c.items.flatMap((i): [string, Cond][] => (i.when ? [[`catalogs.${c.id}.items.${i.id}.when`, i.when]] : [])),
  ),
  ...storybookConds(card.storybook),
]
