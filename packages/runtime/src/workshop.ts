import { ProductId } from "./ids.ts"
// Model outputs contain wiring only; pure application consumes decoded values.
import { Schema, Struct } from "effect"
import {
  Action,
  BooleanReadout,
  type Card,
  ChoiceReadout,
  Field,
  loreLayers,
  type Readout,
  ScoreReadout,
} from "./card.ts"
import type { Cond } from "./cond.ts"
import { identifier } from "./lint.ts"
import { Col, Product, type RecordShape, type Shape as ProductShape } from "./product.ts"
import { residency } from "./view-shell.ts"

const stripShapeLabels = (s: ProductShape): ProductShape => {
  if (s.kind === "table") return { ...s, columns: s.columns.map(({ label: _l, ...c }) => c) }
  if (s.kind === "record") {
    return {
      kind: "record",
      keys: s.keys.map((k) => {
        const { label: _l, ...rest } = k
        return "shape" in rest
          ? { ...rest, shape: stripShapeLabels(rest.shape) as Exclude<ProductShape, { kind: "text" }> }
          : rest
      }),
    }
  }
  return s
}

const preserveShapeLabels = (prev: ProductShape | undefined, next: ProductShape): ProductShape => {
  if (!prev || prev.kind !== next.kind) return next
  if (next.kind === "table" && prev.kind === "table") {
    return {
      ...next,
      columns: next.columns.map((c) => {
        const label = prev.columns.find((x) => x.key === c.key)?.label
        return label !== undefined ? { ...c, label } : c
      }),
    }
  }
  if (next.kind === "record" && prev.kind === "record") {
    return {
      kind: "record",
      keys: next.keys.map((k) => {
        const old = prev.keys.find((x) => x.key === k.key)
        const labeled = old?.label !== undefined ? { ...k, label: old.label } : k
        if ("shape" in labeled && old && "shape" in old) {
          return {
            ...labeled,
            shape: preserveShapeLabels(old.shape, labeled.shape) as Exclude<ProductShape, { kind: "text" }>,
          }
        }
        return labeled
      }),
    }
  }
  return next
}

/** The model sees wiring and empty prose slots; authored values are only sent through an explicit selection. */
export const mechanical = (card: Card) => {
  const fragment = ({ text: _t, label: _l, ...wiring }: Card["fiction"][number]) => wiring
  return {
    id: card.id,
    heading: card.heading,
    hasPlayerCharacter: card.hasPlayerCharacter,
    director: card.director,
    fiction: card.fiction.map(fragment),
    greetings: card.greetings.map((g) => ({ do: g.do })),
    ...(card.passages && { passages: card.passages.map(({ text: _text, note: _note, ...p }) => p) }),
    rules: {
      ...card.rules,
      fields: card.rules.fields.map(({ label: _l, group: _g, bands, ...wiring }) => ({
        ...wiring,
        ...(bands && { bands: bands.map(({ id, min }) => ({ id, min })) }),
      })),
      ...(card.rules.derived && { derived: card.rules.derived.map(({ label: _label, ...d }) => d) }),
      actions: card.rules.actions.map(({ text: _t, roll, ...wiring }) => ({
        ...wiring,
        roll: roll && typeof roll === "object" && "judge" in roll ? { judged: true } : roll,
      })),
      readouts: card.rules.readouts?.map(({ text: _t, ...q }) =>
        q.kind === "boolean"
          ? q
          : q.kind === "score"
            ? { ...q, levels: q.levels.length }
            : { ...q, options: q.options.map(({ text: _t, ...wiring }) => wiring) },
      ),
    },
    lore: card.lore.map(
      ({ text: _text, layers, title: _title, summary: _summary, judge: _judge, sections, ...wiring }) => ({
        ...wiring,
        ...(layers ? { layers: layers.map(() => "") } : { text: "" }),
        sections: sections?.map(({ id }) => ({ id })),
      }),
    ),
    products: card.products?.map(({ text: _t, label: _l, initial: _i, judge: _j, shape, ...wiring }) => ({
      ...wiring,
      shape: stripShapeLabels(shape),
    })),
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
    // What each view reads, so an edit that renames or drops a product sees the view it would leave empty. The markup
    // and the label are the author's and stay home; applying a candidate carries `views` through untouched.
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
const Scalar = Schema.Union([Token, Schema.Number, Schema.Boolean])
const Sub = Schema.suspend((): Schema.Codec<Cond> => Condition)
const Condition: Schema.Codec<Cond> = Schema.Union([
  Schema.Struct({ path: Token, is: Scalar }),
  Schema.Struct({ path: Token, op: Schema.Literals(["lt", "lte", "gt", "gte"]), value: Schema.Number }),
  Schema.Struct({ path: Token, band: Schema.Union([Token, Schema.Array(Token)]) }),
  Schema.Struct({ all: Schema.Array(Sub) }),
  Schema.Struct({ any: Schema.Array(Sub) }),
  Schema.Struct({ not: Sub }),
  Schema.Struct({ event: Token }),
])
const Effects = Schema.Array(
  Schema.Union([
    Schema.Struct({ path: Token, set: Scalar }),
    Schema.Struct({ path: Token, add: Schema.Union([Schema.Number, Schema.Struct({ path: Token })]) }),
    Schema.Struct({ event: Token }),
  ]),
)
const Fields = Field.mapFields((f) => ({
  ...Struct.omit(f, ["label", "group", "bands"]),
  path: Token,
  initial: Scalar,
  options: optional(Schema.Array(Token)),
}))
const Actions = Action.mapFields((f) => ({
  ...Struct.omit(f, ["text"]),
  id: Token,
  when: optional(Condition),
  roll: optional(
    Schema.Union([Schema.Number, Schema.Struct({ path: Token }), Schema.Struct({ judged: Schema.Literal(true) })]),
  ),
  hit: optional(Effects),
  miss: optional(Effects),
  do: optional(Effects),
}))
// a score's levels are prose: the model names how many, the author writes them
const Readouts = Schema.Union([
  ChoiceReadout.mapFields((f) => ({
    ...Struct.omit(f, ["text"]),
    id: Token,
    when: optional(Condition),
    options: Schema.Array(Schema.Struct({ id: Token, do: Effects })),
  })),
  BooleanReadout.mapFields((f) => ({
    ...Struct.omit(f, ["text"]),
    id: Token,
    when: optional(Condition),
    yes: optional(Effects),
    no: optional(Effects),
  })),
  ScoreReadout.mapFields((f) => ({
    ...Struct.omit(f, ["text"]),
    id: Token,
    when: optional(Condition),
    levels: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
    into: optional(
      Schema.Struct({
        path: Token,
        mode: Schema.Literals(["set", "add"]),
        step: optional(Schema.Finite),
        offset: optional(Schema.Finite),
      }),
    ),
  })),
])
const Column = Schema.Struct({
  key: Token,
  type: Col.fields.type,
  options: optional(Schema.Array(Token)),
  catalog: optional(Token),
})
const List = Schema.Struct({ kind: Schema.Literal("list"), max: optional(Schema.Int) })
const Table = Schema.Struct({
  kind: Schema.Literal("table"),
  max: optional(Schema.Int),
  columns: Schema.Array(Column),
  filter: optional(Condition),
})
const Record: Schema.Codec<RecordShape> = Schema.Struct({
  kind: Schema.Literal("record"),
  keys: Schema.Array(
    Schema.Union([
      Column,
      Schema.Struct({ key: Token, shape: Schema.Union([List, Table, Schema.suspend(() => Record)]) }),
    ]),
  ),
})
const Shape = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), max: optional(Schema.Int) }),
  List,
  Table,
  Record,
])
// initial can contain arbitrary authored prose; it stays author-owned alongside text and label.
const Products = Product.mapFields((f) => ({
  ...Struct.omit(f, ["text", "label", "initial", "judge"]),
  id: Token,
  shape: Shape,
  fold: optional(Schema.Union([Schema.Literals(["latest", "append"]), Schema.Struct({ key: Token })])),
  when: optional(Condition),
  recall: optional(Schema.Union([Schema.Literal(true), Token])),
}))
const Binding = Schema.Union([
  Schema.Struct({
    to: Schema.String.check(Schema.isPattern(/^fiction\..+\.when$|^lore\..+\.(?:unlock(?:\[\d+\])?|offer)$/)),
    when: Condition,
  }),
  Schema.Struct({ to: Schema.String.check(Schema.isPattern(/^greetings\[\d+\]\.do$/)), do: Effects }),
])
export const CompileOutput = Schema.Struct({
  fields: optional(Schema.Array(Fields)),
  actions: optional(Schema.Array(Actions)),
  readouts: optional(Schema.Array(Readouts)),
  over: optional(Condition),
  bindings: Schema.Array(Binding),
  // Explicitly requested unwritten slots. No prose can travel through these declarations.
  slots: optional(
    Schema.Array(
      Schema.String.check(Schema.isPattern(/^(?:fiction\..+|lore\..+\.(?:layers\[\d+\]|text)|greetings\[\d+\])$/)),
    ),
  ),
  products: optional(Schema.Array(Products)),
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
// Only the four destination families below can receive text. Existing entries are never replaced.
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
    const id = l[1],
      index = Number(l[2])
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
/** `merge` for items that replace their namesake whole, in place; new ones after. */
const replace = <T extends { id: string }>(old: readonly T[], next: readonly T[]): T[] => {
  merge([], next, (x) => x.id) // duplicates throw
  return [
    ...old.map((x) => next.find((y) => y.id === x.id) ?? x),
    ...next.filter((y) => !old.some((x) => x.id === y.id)),
  ]
}
export const applyCompile = (card: Card, output: CompileOutput): Card => {
  let result = card
  for (const slot of output.slots ?? []) result = place(result, slot, "")
  const actions = (output.actions ?? []).map((a) => {
    const old = card.rules.actions.find((x) => x.id === a.id)
    const roll =
      a.roll && typeof a.roll === "object" && "judged" in a.roll
        ? { judge: old?.roll && typeof old.roll === "object" && "judge" in old.roll ? old.roll.judge : "" }
        : a.roll
    if (
      old?.roll &&
      typeof old.roll === "object" &&
      "judge" in old.roll &&
      roll !== undefined &&
      !(typeof roll === "object" && "judge" in roll)
    )
      throw new Error("cannot remove authored judge")
    return { ...a, ...(roll !== undefined && { roll }), text: old?.text ?? "" } as Card["rules"]["actions"][number]
  })
  // a readout is replaced whole: its form may change (choice → score); the author's text stays by id or level index
  const readouts = (output.readouts ?? []).map((q): Readout => {
    const was = card.rules.readouts?.find((x) => x.id === q.id)
    const text = was?.text ?? ""
    const same = was && (was.kind ?? "choice") === (q.kind ?? "choice") ? was : undefined // its other keys kept
    if (q.kind === "boolean") return { ...(same as typeof q | undefined), ...q, text }
    if (q.kind === "score")
      return {
        ...(same as Extract<Readout, { kind: "score" }> | undefined),
        ...q,
        text,
        levels: Array.from({ length: q.levels }, (_, i) => (same?.kind === "score" && same.levels[i]) || ""),
      }
    const old = same ? (same as Extract<Readout, { options: unknown }>).options : []
    return {
      ...(same as Extract<Readout, { options: unknown }> | undefined),
      ...q,
      text,
      options: merge(
        old,
        q.options.map((o) => ({ ...o, text: old.find((x) => x.id === o.id)?.text ?? "" })),
        (x) => x.id,
      ),
    }
  })
  result = {
    ...result,
    rules: {
      ...card.rules,
      fields: merge(card.rules.fields, output.fields ?? [], (x) => x.path),
      actions: merge(card.rules.actions, actions, (x) => x.id),
      ...(output.readouts && { readouts: replace(card.rules.readouts ?? [], readouts) }),
      ...(output.over && { over: output.over }),
    },
    ...(output.products && {
      products: merge(
        card.products ?? [],
        output.products.map((p) => {
          const prev = card.products?.find((x) => x.id === p.id)
          return {
            ...p,
            id: ProductId.make(p.id),
            text: prev?.text ?? "",
            shape: preserveShapeLabels(prev?.shape, p.shape),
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
        if (b.to !== `greetings[${i}].do` || !("do" in b)) return g
        found = true
        return { ...g, do: b.do }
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
        const i = loreLayers(e).findIndex((_, i) => b.to === `lore.${e.id}.unlock[${i}]`)
        if (i < 0) return e
        found = true
        const unlock = Array.isArray(e.unlock)
          ? [...e.unlock]
          : loreLayers(e).map((_, i): Cond => (i === 0 ? ((e.unlock as Cond | undefined) ?? { all: [] }) : { any: [] }))
        while (unlock.length < loreLayers(e).length) unlock.push({ any: [] })
        unlock[i] = b.when
        return { ...e, unlock }
      }),
    }
    if (!found) throw new Error(`invalid binding ${b.to}`)
  }
  return result
}
