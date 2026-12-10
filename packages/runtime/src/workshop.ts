import { Schema, Struct } from "effect"
import { loreLayers, type Card } from "./card.ts"
import { Cond } from "./cond.ts"
import { ProductId } from "./ids.ts"
import { identifier } from "./lint.ts"
import { JsonPatchSchema, StateSpec } from "./state.ts"
import { Theater } from "./theater.ts"
import { residency } from "./view-shell.ts"

/** The model sees wiring and empty prose slots; authored values are only sent through an explicit selection. */
export const mechanical = (card: Card) => {
  const fragment = ({ text: _t, label: _l, ...wiring }: Card["fiction"][number]) => wiring
  return {
    id: card.id,
    heading: card.heading,
    hasPlayerCharacter: card.hasPlayerCharacter,
    director: typeof card.director === "object" ? { codeMode: card.director.codeMode } : card.director,
    fiction: card.fiction.map(fragment),
    greetings: card.greetings.map((g) => ({
      ...(g.patches && { patches: g.patches }),
      ...(g.events && { events: g.events }),
    })),
    ...(card.passages && { passages: card.passages.map(({ text: _text, note: _note, ...p }) => p) }),
    ...(card.state && { state: card.state }),
    ...(card.over && { over: card.over }),
    lore: card.lore.map(
      ({ text: _text, layers, title: _title, summary: _summary, judge: _judge, sections, ...wiring }) => ({
        ...wiring,
        ...(layers ? { layers: layers.map(() => "") } : { text: "" }),
        sections: sections?.map(({ id }) => ({ id })),
      }),
    ),
    theaters: card.theaters?.map(({ text: _t, label: _l, judge: _j, ...wiring }) => wiring),
    catalogs: card.catalogs?.map(({ id, kind, items }) => ({
      id,
      ...(kind !== undefined && { kind }),
      items: items.map(({ id, when }) => ({ id, when })),
    })),
    ...(card.media && {
      media: {
        ...card.media,
        ...(card.media.portraits && {
          portraits: card.media.portraits.map(({ label: _l, ...wiring }) => wiring),
        }),
      },
    }),
    ...(card.views?.length && {
      views: card.views.map((v) => ({
        id: v.id,
        consumes: v.consumes ?? [],
        residency: residency(v),
        ...(v.when && { when: v.when }),
        ...(v.media?.length && { media: v.media.map(({ id, catalog }) => ({ id, catalog })) }),
      })),
    }),
  }
}

const optional = Schema.optionalKey
const Token = Schema.String.check(Schema.isPattern(identifier))

const Theaters = Theater.mapFields((f) => ({
  ...Struct.omit(f, ["text", "label", "judge"]),
  id: Token,
  when: optional(Cond),
}))

const Binding = Schema.Union([
  Schema.Struct({
    to: Schema.String.check(Schema.isPattern(/^fiction\..+\.when$|^lore\..+\.(?:unlock(?:\[\d+\])?|offer)$/)),
    when: Cond,
  }),
  Schema.Struct({
    to: Schema.String.check(Schema.isPattern(/^greetings\[\d+\]\.patches$/)),
    patches: JsonPatchSchema,
  }),
])

export const CompileOutput = Schema.Struct({
  state: optional(StateSpec),
  over: optional(Cond),
  bindings: Schema.Array(Binding),
  slots: optional(
    Schema.Array(
      Schema.String.check(Schema.isPattern(/^(?:fiction\..+|lore\..+\.(?:layers\[\d+\]|text)|greetings\[\d+\])$/)),
    ),
  ),
  theaters: optional(Schema.Array(Theaters)),
})

export const SortOutput = Schema.Array(
  Schema.Struct({
    paragraphs: Schema.Array(Schema.Int),
    to: Schema.String.check(Schema.isPattern(/^(?:fiction\..+|greetings\[\d+\]|lore\..+\.(?:layers\[\d+\]|text))$/)),
  }),
)

export const ReviewOutput = Schema.Array(
  Schema.Struct({
    rule: Schema.Literal("review:consistency"),
    level: Schema.Literal("warn"),
    path: Schema.String,
    message: Schema.String,
    hint: optional(Schema.String),
  }),
)

export type CompileOutput = typeof CompileOutput.Type
export type SortOutput = typeof SortOutput.Type

const place = (card: Card, to: string, text: string): Card => {
  const f = /^fiction\.(.+)$/.exec(to)
  if (f) {
    const id = f[1]
    if (!identifier.test(id)) throw new Error("invalid identifier " + id)
    if (card.fiction.some((x) => x.id === id)) throw new Error("occupied slot " + to)
    return { ...card, fiction: [...card.fiction, { id, text }] }
  }
  const g = /^greetings\[(\d+)\]$/.exec(to)
  if (g && Number(g[1]) === card.greetings.length) return { ...card, greetings: [...card.greetings, { text }] }
  const single = /^lore\.(.+)\.text$/.exec(to)
  if (single && identifier.test(single[1]) && !card.lore.some((e) => e.id === single[1]))
    return { ...card, lore: [...card.lore, { id: single[1], text }] }
  const l = /^lore\.(.+)\.layers\[(\d+)\]$/.exec(to)
  if (l) {
    const id = l[1]
    const index = Number(l[2])
    if (!identifier.test(id)) throw new Error(`invalid identifier ${id}`)
    const old = card.lore.find((e) => e.id === id)
    if (index !== (old ? loreLayers(old).length : 0)) throw new Error(`layers must append: ${to}`)
    const { text: _single, ...entry } = old ?? { id }
    const next = { ...entry, layers: [...(old ? loreLayers(old) : []), text] }
    return { ...card, lore: old ? card.lore.map((e) => (e === old ? next : e)) : [...card.lore, next] }
  }
  throw new Error(`invalid destination ${to}`)
}

export const applySort = (card: Card, source: readonly string[], placements: SortOutput): Card => {
  const seen = new Set<number>()
  let result = card
  for (const p of placements) {
    if (!p.paragraphs.length) throw new Error("empty placement")
    for (const i of p.paragraphs) {
      if (i < 0 || i >= source.length || seen.has(i)) throw new Error(`invalid or repeated paragraph ${i}`)
      seen.add(i)
    }
    result = place(
      result,
      p.to,
      [...p.paragraphs]
        .sort((a, b) => a - b)
        .map((i) => source[i])
        .join("\n\n"),
    )
  }
  return result
}

const merge = <T>(old: readonly T[], next: readonly T[], key: (v: T) => string): T[] => {
  const seen = new Set<string>()
  const out = [...old]
  for (const item of next) {
    const id = key(item)
    if (seen.has(id)) throw new Error(`duplicate output ${id}`)
    seen.add(id)
    const i = out.findIndex((x) => key(x) === id)
    if (i < 0) out.push(item)
    else out[i] = { ...out[i], ...item }
  }
  return out
}

export const applyCompile = (card: Card, output: CompileOutput): Card => {
  let result = card
  for (const slot of output.slots ?? []) result = place(result, slot, "")
  result = {
    ...result,
    ...(output.state && { state: output.state }),
    ...(output.over && { over: output.over }),
    ...(output.theaters && {
      theaters: merge(
        card.theaters ?? [],
        output.theaters.map((t) => {
          const prev = card.theaters?.find((x) => x.id === t.id)
          return {
            ...t,
            id: ProductId.make(t.id),
            text: prev?.text ?? "",
            ...(prev?.label !== undefined && { label: prev.label }),
            ...(prev?.judge !== undefined && { judge: prev.judge }),
          }
        }),
        (x) => x.id,
      ),
    }),
  }
  for (const b of output.bindings) {
    let found = false
    result = {
      ...result,
      fiction: result.fiction.map((f) => {
        if (b.to !== `fiction.${f.id}.when` || !("when" in b)) return f
        found = true
        return { ...f, when: b.when }
      }),
      greetings: result.greetings.map((g, i) => {
        if (b.to !== `greetings[${i}].patches` || !("patches" in b)) return g
        found = true
        return { ...g, patches: b.patches }
      }),
      lore: result.lore.map((e) => {
        if (!("when" in b)) return e
        if (b.to === `lore.${e.id}.offer`) {
          found = true
          return { ...e, offer: b.when }
        }
        if (b.to === `lore.${e.id}.unlock`) {
          if (Array.isArray(e.unlock)) throw new Error(`use an indexed unlock binding: ${b.to}`)
          found = true
          return { ...e, unlock: b.when }
        }
        const i = loreLayers(e).findIndex((_, idx) => b.to === `lore.${e.id}.unlock[${idx}]`)
        if (i < 0) return e
        found = true
        const unlock = Array.isArray(e.unlock)
          ? [...e.unlock]
          : loreLayers(e).map((_, idx): Cond =>
              idx === 0 ? ((e.unlock as Cond | undefined) ?? { all: [] }) : { any: [] },
            )
        while (unlock.length < loreLayers(e).length) unlock.push({ any: [] })
        unlock[i] = b.when
        return { ...e, unlock }
      }),
    }
    if (!found) throw new Error(`invalid binding ${b.to}`)
  }
  return result
}
