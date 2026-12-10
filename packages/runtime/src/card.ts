import { loreLayers, staticLore, unlocked, closed, readoutOptions } from "./card-display.ts"
export {
  cuts,
  drawn,
  loreLayers,
  staticLore,
  personaLabel,
  readoutOptions,
  readoutTexts,
  type Drawn,
} from "./card-display.ts"
import { CardId, EntityId } from "./ids.ts"
// Card mechanics settle opening effects, readout answers and manual adjustments along a branch.
import { Rejected } from "./rejected.ts"
import { entryFields, fixedPosition, checkAssetIds, checkContextPolicies, judgeMisplaced } from "./lore.ts"
import { Schema } from "effect"
import { fieldMeta } from "./field-meta.ts"
import { Cond, holds, expandState, type State as Paths } from "./cond.ts"
import { Fragment } from "./fragment.ts"
import { expand, Name, Names } from "./names.ts"
import { Media } from "./media.ts"
import { Entry } from "./polish.ts"
import { ViewShell } from "./view-shell.ts"
import { Catalog, Product } from "./product.ts"

const Num = Schema.Number
const Scalar = Schema.Union([Num, Schema.Boolean, Schema.String])
// `enum`: a discrete state (a route, a mode) that nothing derives from a number; `options` is its closed set and the
// gate on every `set`. Strings exist only inside an enum: free text is never state.
// Display declarations: what a client needs to draw a field that settlement never
// reads. `label` is the shown name (the path when absent); `group` names the Status section it sits in (the harness's
// defaults are Body / People / World / Belongings, the client knows their icons; any other name is a plain section).
export const FieldBand = Schema.Struct({ id: Schema.String, min: Schema.Finite, label: Schema.String })
export const Field = Schema.Struct({
  path: Schema.String,
  label: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.String),
  type: Schema.Literals(["int", "number", "boolean", "enum"]),
  min: Schema.optionalKey(Num),
  max: Schema.optionalKey(Num),
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  bands: Schema.optionalKey(Schema.Array(FieldBand)),
  initial: Scalar,
  hidden: Schema.optionalKey(Schema.Boolean), // never shown (the status table and the card page skip it): an ending switch the player should not see coming. Settlement reads it like any field
  start: Schema.optionalKey(Schema.Boolean), // the player may set it when a story opens (a greet's opening); `hidden` fields never
  view: Schema.optionalKey(Schema.Literals(["gauge", "scale"])), // how a two-bounded int is drawn when `drawn` would guess wrong: a stock with bands on it is still a gauge
})
const row = Schema.Record(Schema.String, Schema.Unknown)
export const WorldEffect = Schema.Union([
  Schema.Struct({ world: Schema.String, replace: Schema.Unknown }),
  Schema.Struct({ world: Schema.String, patch: row, entityId: Schema.optionalKey(EntityId) }),
  Schema.Struct({ world: Schema.String, entityId: EntityId, put: row }),
  Schema.Struct({ world: Schema.String, entityId: EntityId, remove: Schema.Literal(true) }),
])
export type WorldEffect = typeof WorldEffect.Type
type WriteWorld = (e: WorldEffect) => void
export const Effect_ = Schema.Union([
  WorldEffect,
  Schema.Struct({ path: Schema.String, set: Scalar }),
  Schema.Struct({ path: Schema.String, add: Schema.Union([Num, Schema.Struct({ path: Schema.String })]) }),
  Schema.Struct({ event: Schema.String }), // `{path}` interpolates the post-effect state; feeds narrator and ledger
])
// A readout is a question asked AFTER the prose (record stage): the model answers, code applies the effects of the
// answer. A choice stores its option id, a boolean stores true/false, and a score stores its level.
const readoutHead = {
  id: Schema.String,
  text: Schema.String, // the question
  when: Schema.optionalKey(Cond), // asked only when it holds (on the post-settlement state)
}
export const ChoiceReadout = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literal("choice")), // the default
  ...readoutHead,
  options: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String, do: Schema.Array(Effect_) })),
})
export const BooleanReadout = Schema.Struct({
  kind: Schema.Literal("boolean"),
  ...readoutHead,
  yes: Schema.optionalKey(Schema.Array(Effect_)),
  no: Schema.optionalKey(Schema.Array(Effect_)),
})
/** Ordered anchors, answered by level index; `into` writes the level to a number field as `offset + level * step`. */
export const ScoreReadout = Schema.Struct({
  kind: Schema.Literal("score"),
  ...readoutHead,
  levels: Schema.Array(Schema.String).check(Schema.isMinLength(2)),
  into: Schema.optionalKey(
    Schema.Struct({
      path: Schema.String,
      mode: Schema.Literals(["set", "add"]),
      step: Schema.optionalKey(Schema.Finite), // 1 when absent
      offset: Schema.optionalKey(Schema.Finite), // 0 when absent
    }),
  ),
})
export const Readout = Schema.Union([ChoiceReadout, BooleanReadout, ScoreReadout])
export type Readout = typeof Readout.Type
const aggregate = {
  id: Schema.String,
  label: Schema.optionalKey(Schema.String),
  table: Schema.String,
  where: Schema.optionalKey(Cond),
}
export const DerivedDef = Schema.Union([
  Schema.Struct({ ...aggregate, op: Schema.Literals(["any", "count"]) }),
  Schema.Struct({ ...aggregate, op: Schema.Literal("sum"), column: Schema.String }),
])
export type DerivedDef = typeof DerivedDef.Type
export const Rules = Schema.Struct({
  fields: Schema.Array(Field),
  derived: Schema.optionalKey(Schema.Array(DerivedDef)),
  readouts: Schema.optionalKey(Schema.Array(Readout)),
  over: Schema.optionalKey(Cond), // code-decided ending; `end` stays the model's
})
export type Rules = typeof Rules.Type
export type Field = typeof Field.Type
export type State = Record<string, number | boolean | string>
export type Answers = Record<string, string> // readout id → its answer (`readoutOptions` id), as recorded on the node
export type Effect_ = typeof Effect_.Type
export const decodeRules = Schema.decodeUnknownSync(Rules)

export const makeCard = (r: Rules) => {
  for (const f of r.fields)
    if (/^(fields|world|lore|meta|derived)(\.|$)/.test(f.path)) throw new Error(`${f.path}: reserved state namespace`)
  const fields = new Map(r.fields.map((f) => [f.path, f]))
  const initial: State = Object.fromEntries(r.fields.map((f) => [f.path, f.initial]))
  const fieldSchema = (f: typeof Field.Type) => {
    if (f.type === "boolean") return Schema.Boolean
    if (f.type === "enum") {
      if (!f.options?.length) throw new Error(`${f.path}: enum needs options`)
      return Schema.Literals([...f.options])
    }
    const base = f.type === "int" ? Schema.Int : Num
    const lo = f.min === undefined ? undefined : Schema.isGreaterThanOrEqualTo(f.min)
    const hi = f.max === undefined ? undefined : Schema.isLessThanOrEqualTo(f.max)
    return lo && hi ? base.check(lo, hi) : lo ? base.check(lo) : hi ? base.check(hi) : base
  }
  // a readout writes only fields that exist, with values they can hold; a score writes a number
  for (const q of r.readouts ?? []) {
    if (q.kind === "score" && q.into && !["int", "number"].includes(fields.get(q.into.path)?.type ?? ""))
      throw new Error(`rules.readouts.${q.id}.into: ${q.into.path} is not an int or number field`)
    for (const o of readoutOptions(q))
      for (const e of o.do) {
        if (!("path" in e)) continue
        const f = fields.get(e.path)
        const at = `rules.readouts.${q.id}.${o.at}`
        if (!f) throw new Error(`${at}: ${e.path} is not a field`)
        if ("set" in e ? !Schema.is(fieldSchema(f))(e.set) : f.type !== "int" && f.type !== "number")
          throw new Error(`${at}: ${e.path} cannot take ${"set" in e ? JSON.stringify(e.set) : "add"}`)
        if ("add" in e && typeof e.add === "object" && !["int", "number"].includes(fields.get(e.add.path)?.type ?? ""))
          throw new Error(`${at}: ${e.add.path} is not a number field`)
      }
  }
  const stateSchema = Schema.Struct(Object.fromEntries(r.fields.map((f) => [f.path, fieldSchema(f)])))
  const validate = Schema.decodeUnknownSync(stateSchema)
  const num = (s: State, path: string) => {
    const v = s[path]
    if (typeof v !== "number") throw new Rejected({ message: `${path} is not a number` })
    return v
  }
  const fieldContext = (context: Paths, fields: State) => ({ ...context, fields, meta: fieldMeta(r.fields, fields) })
  const apply = (s: State, effects: readonly (typeof Effect_.Type)[], write?: WriteWorld) => {
    if (!effects.length) return { s, events: [] }
    const out = { ...s }
    const events: string[] = []
    for (const e of effects) {
      if ("world" in e) {
        if (!write) throw new Error("world effect requires a world state")
        write(e)
        continue
      }
      if ("path" in e && !fields.has(e.path)) throw new Rejected({ message: `${e.path}: not a field` }) // state is a closed vocabulary
      if ("set" in e) out[e.path] = e.set
      else if ("add" in e) {
        const f = fields.get(e.path)
        const v = num(out, e.path) + (typeof e.add === "number" ? e.add : num(out, e.add.path))
        out[e.path] = Math.min(f?.max ?? Infinity, Math.max(f?.min ?? -Infinity, v)) // bounds clamp (§4.2)
      } else events.push(e.event.replace(/\{([^}]+)\}/g, (_, p) => String(out[p])))
    }
    return { s: validate(out), events }
  }
  // Readouts: asked on the post-settlement state; the enum of answers per question is the gate. Nothing asked → no
  // schema. With `names`, the wording expanded; a hole nothing fills stays as written (names.ts).
  const asked = (s: State, names?: Names, context: Paths = s): Readout[] =>
    (r.readouts ?? [])
      .filter((q) => !q.when || holds(q.when, fieldContext(context, s)))
      .map((q) => {
        if (!names) return q
        const named = (t: string) => expand(t, names)
        if (q.kind === "boolean") return { ...q, text: named(q.text) }
        if (q.kind === "score") return { ...q, text: named(q.text), levels: q.levels.map(named) }
        return { ...q, text: named(q.text), options: q.options.map((o) => ({ ...o, text: named(o.text) })) }
      })
  /** The asked readouts as a model reads them: the question and each answer's text, names and state expanded. */
  const shown = (s: State, names?: Names, context: Paths = s) =>
    asked(s, names, context).map((q) => {
      const x = (t: string) => expandState(t, fieldContext(context, s))
      return {
        id: q.id,
        kind: q.kind ?? ("choice" as const),
        text: x(q.text),
        options: readoutOptions(q).map((o) => ({ id: o.id, text: x(o.text) })),
      }
    })
  const readoutSchema = (s: State, names?: Names, context: Paths = s) => {
    const qs = asked(s, names, context)
    return qs.length
      ? Schema.Struct(Object.fromEntries(qs.map((q) => [q.id, Schema.Literals(readoutOptions(q).map((o) => o.id))])))
      : undefined
  }
  const questions = (s: State, names?: Names, context: Paths = s) =>
    shown(s, names, context).map(
      (q) => `${q.id}: ${q.text} [${q.options.map((o) => `${o.id}: ${o.text}`).join(" | ")}]`,
    )
  const settleReadouts = (s: State, a: Answers, write?: WriteWorld) => {
    let out = { s, events: [] as string[] }
    for (const id of Object.keys(a))
      if (!r.readouts?.some((q) => q.id === id)) throw new Error(id + ": unknown readout")
    for (const q of r.readouts ?? []) {
      const qid = q.id
      if (!Object.hasOwn(a, qid)) continue
      const oid = a[qid]
      const o = readoutOptions(q).find((x) => x.id === oid)
      if (!o) throw new Error(`${qid}=${oid}: not a readout option`)
      const res = apply(out.s, o.do, write)
      out = { s: res.s, events: [...out.events, ...res.events] }
    }
    return out
  }
  return {
    rules: r,
    initial,
    validate,
    apply,
    asked,
    shown,
    readoutSchema,
    questions,
    settleReadouts,
    over: (s: State, context: Paths = s) => (r.over ? holds(r.over, fieldContext(context, s)) : false),
  }
}
export type Rpg = ReturnType<typeof makeCard>

// ───────── The whole card ─────────
// Lore gates as data. `unlock` is the lock: one Cond per layer (a single Cond is layer 1's), the floor being the leading
// layers whose Cond holds; a layer any state on the path unlocked stays unlocked, so the lock is a predicate over what
// has happened, never a filter on the instant (a filter is what `offer` is for). `offer` is the moment: a Cond over
// state + this turn's events, opening the next layer to the narrator for this turn only.
export const LoreEntry = Schema.Struct({
  ...entryFields,
  text: Schema.optionalKey(Schema.String),
  layers: Schema.optionalKey(Schema.Array(Schema.String)),
  unlock: Schema.optionalKey(Schema.Union([Cond, Schema.Array(Cond)])),
  offer: Schema.optionalKey(Cond),
}).check(
  Schema.makeFilter(
    (e) =>
      ((e.text !== undefined) !== (e.layers !== undefined) && e.layers?.length !== 0) ||
      "provide text or one or more layers, exclusively",
  ),
  Schema.makeFilter((e) => !judgeMisplaced(e) || "judge needs a model-readable on_demand entry"),
)
export const normalizeLore = (e: LoreEntry) => ({
  ...e,
  layers: loreLayers(e),
  unlock: e.unlock ?? unlocked,
  offer: e.offer ?? closed,
  position: staticLore(e) ? fixedPosition(e) : undefined,
})
export const activeLore = (card: Card) => card.lore.filter((e) => e.enabled !== false).map(normalizeLore)
// A greeting is node 0 with no player input. `do` is its opening: the effects that make this opening differ from the
// card's initial state (an IF line's route, a later date, a tenser town). Fiction variants read the result through
// `when`; its events reach the first turn's gate. Two ecosystem cards needed exactly this and had no place for it.
// `note` makes it a dynamic opening: node 0 is a narrated turn run from the note (direction to the narrator, this turn
// only) on the state `do` leaves; `text` beside a note is only what a client shows for it. At least one of the two (lint).
export const Greeting = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  do: Schema.optionalKey(Schema.Array(Effect_)),
})
export type Greeting = typeof Greeting.Type
export const Passage = Schema.Struct({
  ...Greeting.fields,
  when: Cond,
  digest: Schema.optionalKey(Schema.Array(Schema.String)),
  end: Schema.optionalKey(Schema.Boolean),
})
export type Passage = typeof Passage.Type
/** A greeting as a client draws it: its shown line (the note's first line when it has no text); the note itself stays
 *  on the server like every other direction to the narrator. */
export const shownGreeting = ({ note, ...g }: Greeting) => ({ ...g, text: g.text ?? note?.split("\n")[0] ?? "" })
export type ShownGreeting = ReturnType<typeof shownGreeting>
export const CardPersona = Schema.Struct({ name: Schema.optionalKey(Name), text: Schema.optionalKey(Schema.String) })
export type CardPersona = typeof CardPersona.Type
export const hasCardPersona = (card: { persona?: CardPersona }) =>
  Boolean(card.persona?.name?.trim() || card.persona?.text?.trim())

export const DirectorSpec = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    playbook: Schema.String,
    deviationJudge: Schema.optionalKey(Schema.String),
    codeMode: Schema.optionalKey(Schema.Boolean),
  }),
])
export type DirectorSpec = typeof DirectorSpec.Type

export const Card = Schema.Struct({
  id: CardId,
  title: Schema.optionalKey(Schema.String), // shown in the client's header; the id when absent. Never reaches the model
  summary: Schema.optionalKey(Schema.String), // one line on what this card is, for the card page and a gallery. Never reaches the model
  heading: Schema.optionalKey(Schema.String), // what titles a turn: a field path or `<product>.<key>` (a text key of a record product), read off the node; no declaration, no turn titles
  creator: Schema.optionalKey(Schema.String), // who wrote it, in their own words: the card is theirs. Never reaches the model
  version: Schema.optionalKey(Schema.String), // the author's; a changed card under a running log is the client's call to notice
  source: Schema.optionalKey(Schema.String), // what the author made it from: a URL, a file, "hand". How it reached this install is the shelf row's `origin`
  persona: Schema.optionalKey(CardPersona),
  hasPlayerCharacter: Schema.optionalKey(Schema.Boolean),
  fiction: Schema.Array(Fragment), // a character, a cast or a world; variants carry `when`
  greetings: Schema.Array(Greeting),
  passages: Schema.optionalKey(Schema.Array(Passage)),
  rules: Rules,
  lore: Schema.Array(LoreEntry),
  guard: Schema.Array(Schema.String), // offstage constraints for the director and paragraph review
  director: Schema.optionalKey(DirectorSpec),
  views: Schema.optionalKey(Schema.Array(ViewShell)),
  catalogs: Schema.optionalKey(Schema.Array(Catalog)), // attachments by id: an enum column's `catalog` names one
  products: Schema.optionalKey(Schema.Array(Product)),
  media: Schema.optionalKey(Media), // closed media bindings over catalogs and record products
  lexicon: Schema.optionalKey(Schema.Array(Entry)), // slop patterns the polish stage scans for, after the player's own
  names: Schema.optionalKey(Names), // the author's defaults for the `{{key}}` holes in its text (GLOSSARY Names)
})
export type Card = typeof Card.Type
export type LoreEntry = typeof LoreEntry.Type
const decodeCardSchema = Schema.decodeUnknownSync(Card)
export const decodeCard = (value: unknown): Card => {
  if (value && typeof value === "object" && "lore" in value) checkContextPolicies(value.lore)
  const card = decodeCardSchema(value)
  for (const field of ["fiction", "lore", "lexicon", "products"] as const) checkAssetIds(field, card[field])
  return card
}
