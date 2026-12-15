// Card lint (issue #27): what a card author's type checker says about a card. Pure: a card in, facts and fixes out; no
// I/O, no console. Decode keeps its invariants; lint reports what decodes but is wired wrong (topology: state paths,
// events, bands, layers, views, media) or written where code should do the work (prose: numbers and output formats in
// the text). Rules are the list at the bottom; there is no plugin system and no config.
import type { Card } from "./card.ts"
import { hasCardPersona, normalizeLore } from "./card.ts"
import { type Cond, holds, reads, STATE_HOLE, stateNamespaces } from "./cond.ts"
import { mediaAspectError, mediaBaseUrlError, mediaFileError, mediaFocusError } from "./media.ts"
import { HOLE, unfilled } from "./names.ts"
import { unlockPath, unlocks, whenPaths } from "./paths.ts"
import { isValidPattern, type Rule as PolishRule, scan } from "./polish.ts"
import {
  cardLogicSource,
  compileState,
  fieldMeta,
  normalizePointer,
  parseScopePath,
  pointerToTokens,
  tokensToPointer,
  type CompiledState,
  type ResolvedNode,
} from "./state.ts"
import { checkCondAgainstState, checkPatchAgainstState } from "./state-check.ts"
import { checkStorybook, storybookConds, storybookTexts } from "./storybook.ts"
import { catalogOfTheater, compileTheaterSchema, DEFAULT_THEATER_SCHEMA, type Theater } from "./theater.ts"
import { checkViewBindings, closest } from "./view-check.ts"
import { consumableSurface, type ConstValue, type TemplateNode } from "./view-shell.ts"
import { inspectView, type ViewProblem } from "./view-template.ts"

const dupes = (ids: readonly string[]) => [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))]
export const identifier = /^[\p{L}\p{N}_:.\-{}]+$/u

export interface Diagnostic {
  rule: string
  level: "error" | "warn"
  path: string // the place in the card: `lore.li.layers[0]`, `state.schema.properties.bond`, `fiction.pei-cool.text`
  message: string
  hint?: string
}
export interface LintOptions {
  readonly derivedKeys?: ReadonlySet<string> // what card.logic.derive returned on the initial state
}
type Rule = (card: Card, compiled: CompiledState, options: LintOptions) => Diagnostic[]

type Leaf = Exclude<Cond, { all: unknown } | { any: unknown } | { not: unknown }>
type PathLeaf = Extract<Cond, { path: string }>
const leaves = (c: Cond): Leaf[] =>
  "all" in c ? c.all.flatMap(leaves) : "any" in c ? c.any.flatMap(leaves) : "not" in c ? leaves(c.not) : [c]
const pathLeaves = (c: Cond) => leaves(c).filter((l): l is PathLeaf => "path" in l)
const eventsOf = (c: Cond) => leaves(c).flatMap((l) => ("event" in l ? [l.event] : []))
/** Every Cond over state in the card, with its place. */
const conds = (card: Card): [string, Cond][] => [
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
const openings = (card: Card) => [
  ...card.greetings.map((g, i) => ({ ...g, path: `greetings[${i}]` })),
  ...(card.passages ?? []).map((g, i) => ({ ...g, path: `passages[${i}]` })),
]

// ───────── what a Cond path names ─────────
// A path reads one of four places (cond.ts): the state tree, a lore entry's counters, a derived value, or a field's
// metadata (`meta.<field>.<key>`). A field's place in the card is its node in the state schema.
type Var =
  | { ns: "state"; pointer: string }
  | { ns: "meta"; pointer: string; key: string }
  | { ns: "lore" | "derived"; key: string }
const varOf = (path: string): Var => {
  const [head, ...rest] = pointerToTokens(path)
  if (head === "meta") return { ns: "meta", pointer: tokensToPointer(rest.slice(0, -1)), key: rest.at(-1) ?? "" }
  if (head === "lore" || head === "derived") return { ns: head, key: rest.join(".") }
  return { ns: "state", pointer: parseScopePath(path).pointer }
}
const varKey = (v: Var) => ("pointer" in v ? "s:" + v.pointer : v.ns + ":" + v.key)
const dotted = (pointer: string) => pointerToTokens(pointer).join(".")
/** A field's place in the card: its node in the state schema. */
const schemaPath = (pointer: string) =>
  "state.schema" +
  pointerToTokens(pointer)
    .map((t) => (/^\d+$|^-$/.test(t) ? ".items" : ".properties." + t))
    .join("")
const put = (doc: unknown, pointer: string, value: unknown): Record<string, unknown> => {
  const root = structuredClone(doc && typeof doc === "object" ? doc : {}) as Record<string, unknown>
  const tokens = pointerToTokens(pointer)
  let cur = root
  for (const t of tokens.slice(0, -1)) {
    if (!cur[t] || typeof cur[t] !== "object") cur[t] = {}
    cur = cur[t] as Record<string, unknown>
  }
  if (tokens.length) cur[tokens.at(-1)!] = value
  return root
}

// ───────── values a field can take, piecewise ─────────
// Every Cond leaf is a threshold, so the truth of any Cond over one numeric field is constant between thresholds: the
// thresholds themselves (closed points) and one sample per open gap between them decide it everywhere in min..max.
interface Piece {
  lo: number
  hi: number
  closed: boolean // a point [lo, lo] when true, the open interval (lo, hi) otherwise
  at: number // the sample the Conds are evaluated at
}
interface Numeric {
  int: boolean
  min?: number
  max?: number
}
const numeric = (node: ResolvedNode | undefined): Numeric => ({
  int: node?.kind === "integer",
  ...(node?.min !== undefined && { min: node.min }),
  ...(node?.max !== undefined && { max: node.max }),
})
const pieces = (f: Numeric, cuts: readonly number[]): Piece[] => {
  const lo = f.min ?? -Infinity
  const hi = f.max ?? Infinity
  const pts = [...new Set([lo, hi, ...cuts].flatMap((x) => (f.int ? [Math.floor(x), Math.ceil(x)] : [x])))]
    .filter((x) => Number.isFinite(x) && x >= lo && x <= hi)
    .sort((a, b) => a - b)
  if (!pts.length) return [{ lo, hi, closed: false, at: 0 }]
  const out: Piece[] = []
  const gap = (a: number, b: number) => {
    const at = !Number.isFinite(a) ? b - 1 : !Number.isFinite(b) ? a + 1 : f.int ? a + 1 : (a + b) / 2
    if (!f.int || at < b) out.push({ lo: a, hi: b, closed: false, at })
  }
  if (lo === -Infinity) gap(lo, pts[0])
  pts.forEach((x, i) => {
    if (i) gap(pts[i - 1], x)
    out.push({ lo: x, hi: x, closed: true, at: x })
  })
  if (hi === Infinity) gap(pts.at(-1)!, hi)
  return out
}
const show = (x: number) => (x === Infinity ? "∞" : x === -Infinity ? "-∞" : String(x))
/** A run of pieces as an interval: `9..12` for an integer field, `[0.5, 1)` for a number. */
const span = (int: boolean, run: readonly Piece[]) => {
  const a = run[0]
  const b = run.at(-1)!
  if (int) {
    const lo = a.closed || !Number.isFinite(a.lo) ? a.lo : a.lo + 1
    const hi = b.closed || !Number.isFinite(b.hi) ? b.hi : b.hi - 1
    return lo === hi ? show(lo) : `${show(lo)}..${show(hi)}`
  }
  return `${a.closed ? "[" : "("}${show(a.lo)}, ${show(b.hi)}${b.closed ? "]" : ")"}`
}
const safely = (c: Cond, s: Record<string, unknown>, events: readonly string[] = []) => {
  try {
    return holds(c, s, events)
  } catch {
    return false // a type mismatch (lt on a boolean) holds nowhere
  }
}
const cutsOf = (l: PathLeaf, v: Var, node: ResolvedNode | undefined): number[] => {
  if ("band" in l || (v.ns === "meta" && v.key.startsWith("band")))
    return node?.annotations.bands?.map((b) => b.min) ?? []
  const n = "value" in l ? l.value : l.is
  if (typeof n !== "number") return []
  return v.ns === "meta" && v.key === "ratio" && node?.min !== undefined && node.max !== undefined
    ? [node.min + n * (node.max - node.min)]
    : [n]
}
/** The scope holds() reads: the initial state with each sampled variable set, and the metadata over it. */
const scopeOf = (compiled: CompiledState, values: ReadonlyMap<string, readonly [Var, unknown]>) => {
  let state: unknown = compiled.initial
  const buckets: Record<"lore" | "derived", Record<string, unknown>> = { lore: {}, derived: {} }
  for (const [v, x] of values.values()) {
    if ("pointer" in v) state = put(state, v.pointer, x)
    else buckets[v.ns] = { ...put(buckets[v.ns], tokensToPointer(v.key.split(".")), x), [v.key]: x }
  }
  return { state, meta: fieldMeta(compiled, state), ...buckets }
}
/** Whether some state inside the fields' bounds, and some set of this turn's events, satisfies `c`. Exhaustive over the
 *  pieces of each variable it reads; a band or metadata leaf samples the field it stands on. ponytail: a cartesian
 *  product, fine for the handful of fields one Cond reads. */
const satisfiable = (c: Cond, compiled: CompiledState): boolean => {
  const sample = (v: Var): Var => (v.ns === "meta" ? { ns: "state", pointer: v.pointer } : v)
  const ls = pathLeaves(c).map((l) => ({ l, v: varOf(l.path) }))
  const vars = new Map(ls.map(({ v }) => [varKey(v), sample(v)]))
  const values = (v: Var): unknown[] => {
    const own = ls.filter(({ v: w }) => varKey(w) === varKey(v))
    const node = "pointer" in v ? compiled.resolvePointer(v.pointer) : undefined
    const cuts = own.flatMap(({ l, v: w }) => cutsOf(l, w, node))
    if (v.ns === "lore") return pieces({ int: true, min: 0 }, cuts).map((p) => p.at)
    if (node?.kind === "boolean") return [true, false]
    if (node?.enumValues?.length) return [...node.enumValues]
    if (node && node.kind !== "integer" && node.kind !== "number")
      return [...own.flatMap(({ l, v: w }) => ("is" in l && w.ns === "state" ? [l.is] : [])), "\u0000"]
    return pieces(numeric(node), cuts).map((p) => p.at)
  }
  const states = [...vars].reduce<Map<string, readonly [Var, unknown]>[]>(
    (acc, [k, v]) => acc.flatMap((s) => values(v).map((x) => new Map(s).set(k, [v, x] as const))),
    [new Map()],
  )
  const evs = [...new Set(eventsOf(c))]
  const subsets = evs.reduce<string[][]>((acc, e) => acc.flatMap((x) => [x, [...x, e]]), [[]])
  return states.some((s) => {
    const scope = scopeOf(compiled, s)
    return subsets.some((es) => safely(c, scope, es))
  })
}
const NEVER = (c: Cond) => "any" in c && c.any.length === 0 // `{ any: [] }`: the card's way of saying "not in play"

// ───────── prose: the lexicon matcher (polish.ts) over the card's own text ─────────
/** An entry's text: its face (title, summary, judge), its layers, then its sections. */
const loreTexts = (entries: Card["lore"]): [string, string][] =>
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
const texts = (card: Card): [string, string][] => [
  ...(card.persona?.text ? [["persona.text", card.persona.text] as [string, string]] : []),
  ...card.fiction.flatMap((f): [string, string][] => (f.text ? [[`fiction.${f.id}.text`, f.text]] : [])),
  ...loreTexts(card.lore.filter((e) => e.enabled !== false)),
  ...openings(card).flatMap((g): [string, string][] => [
    ...(g.text ? [[`${g.path}.text`, g.text] as [string, string]] : []),
    ...(g.note ? [[`${g.path}.note`, g.note] as [string, string]] : []),
  ]),
]
const prose = (
  card: Card,
  rule: string,
  lexicon: readonly PolishRule[],
  message: string,
  hint: string | ((hits: readonly string[]) => string),
): Diagnostic[] =>
  texts(card).flatMap(([path, t]) =>
    scan(t, lexicon, 0).map((x) => ({
      rule,
      level: "error" as const,
      path,
      message: `${message}: 「${t.slice(x.start, x.end)}」 (${x.hits.join("、")})`,
      hint: typeof hint === "function" ? hint(x.hits) : hint,
    })),
  )
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const DIGITS = "0123456789".split("")
const COMPARE = ["大于", "小于", "高于", "低于", "超过", "不足", "达到", "不到", ">=", "<=", "≥", "≤", ">", "<"]
const DIGIT_ALT = `(${DIGITS.join("|")})`
const DIGIT_OR_COMPARE_ALT = `(${[...DIGITS, ...COMPARE].map(escapeRe).join("|")})`
/** The lexicon `field-in-prose` scans the card's prose with: each field (its dot path) next to a digit or a comparison
 *  (2 patterns per field, #320). */
export const fieldLexicon = (paths: readonly string[]): PolishRule[] =>
  paths.flatMap((p) => [
    { pattern: `${escapeRe(p)}.{0,18}?${DIGIT_OR_COMPARE_ALT}` },
    { pattern: `${DIGIT_ALT}.{0,18}?${escapeRe(p)}` },
  ])
const STATUS = "state is a field the client draws, a view, or the card's `heading`"
const MENU = "options are a composer theater (surface: composer), asked after the prose"
const TAIL = "what comes after the prose each turn is a theater, never an ask in the text"
const INLINE: readonly { pattern: string; hint: string }[] = [
  { pattern: "状态栏", hint: STATUS },
  { pattern: "状态面板", hint: STATUS },
  { pattern: "status bar", hint: STATUS },
  { pattern: "选项.{0,18}?菜单", hint: MENU },
  { pattern: "列出.{0,18}?选项", hint: MENU },
  { pattern: "给出.{0,18}?选项", hint: MENU },
  { pattern: "提供.{0,18}?选项", hint: MENU },
  { pattern: "回复.{0,18}?末尾", hint: TAIL },
  { pattern: "回复.{0,18}?结尾", hint: TAIL },
  { pattern: "每轮.{0,18}?末尾", hint: TAIL },
  { pattern: "end of each reply", hint: TAIL },
  { pattern: "end of every reply", hint: TAIL },
  { pattern: "end of each response", hint: TAIL },
]

/** The card's text a hole can sit in: the prose, its theaters' asks, its guard lines, its view constants. */
const constStrings = (path: string, v: ConstValue): [string, string][] =>
  typeof v === "string"
    ? [[path, v]]
    : typeof v === "object"
      ? Object.entries(v).flatMap(([k, x]) => constStrings(path + "." + k, x))
      : []
const theaterTexts = (card: Card): [string, string | undefined][] =>
  (card.theaters ?? []).flatMap((t): [string, string | undefined][] => [
    [`theaters.${t.id}.text`, t.text],
    [`theaters.${t.id}.judge`, t.judge],
  ])
const promptStrings = (node: unknown, path: string): [string, string][] => {
  if (!node || typeof node !== "object") return []
  if (Array.isArray(node)) return node.flatMap((x, i) => promptStrings(x, `${path}[${i}]`))
  return Object.entries(node).flatMap(([k, v]): [string, string][] =>
    k === "x-prompt" && typeof v === "string" ? [[path + ".x-prompt", v]] : promptStrings(v, path + "." + k),
  )
}
const named = (card: Card): [string, string][] => [
  ...texts(card),
  ...(card.views ?? []).flatMap((v) => constStrings("views." + v.id + ".consts", v.consts ?? {})),
  ...theaterTexts(card).filter((x): x is [string, string] => x[1] !== undefined),
  ...card.guard.map((g, i): [string, string] => [`guard[${i}]`, g]),
  ...storybookTexts(card.storybook),
  ...(card.state ? promptStrings(card.state.schema, "state.schema") : []),
]
// ───────── JSON Schema fragments: catalogs and media shapes ─────────
/** The `x-catalog` names a JSON Schema carries, each with its place. */
const catalogRefs = (node: unknown, path: string): [string, string][] => {
  if (!node || typeof node !== "object") return []
  if (Array.isArray(node)) return node.flatMap((x, i) => catalogRefs(x, `${path}[${i}]`))
  return Object.entries(node).flatMap(([k, v]): [string, string][] =>
    k === "x-catalog" && typeof v === "string" ? [[path + ".x-catalog", v]] : catalogRefs(v, path + "." + k),
  )
}
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
const catalogString = (s: unknown) => obj(s)?.type === "string" && typeof obj(s)?.["x-catalog"] === "string"
/** media.ts reads an illustration theater as rows of `{ afterParagraph, id }`, the id an item of the catalog. */
const illustrationShapeOk = (t: Theater) => {
  const s = obj(t.schema)
  const p = obj(obj(s?.items)?.properties)
  return (
    s?.type === "array" &&
    !!p &&
    Object.keys(p).length === 2 &&
    obj(p.afterParagraph)?.type === "integer" &&
    catalogString(p.id)
  )
}
/** A track: one catalog id, as text, as `{ id }`, or as a list of at most one of them (media.ts takes the first). */
const bgmShapeOk = (t: Theater) => {
  const track = (s: Record<string, unknown> | undefined) => {
    const p = obj(s?.properties)
    return catalogString(s) || (s?.type === "object" && !!p && Object.keys(p).length === 1 && catalogString(p.id))
  }
  const s = obj(t.schema ?? DEFAULT_THEATER_SCHEMA)
  return track(s) || (s?.type === "array" && s.maxItems === 1 && track(obj(s.items)))
}

// ───────── the rules ─────────

const rules: Rule[] = [
  (card) =>
    card.persona && !hasCardPersona(card)
      ? [
          {
            rule: "empty-persona",
            level: "error",
            path: "persona",
            message: "give the player character a name or a profile",
          },
        ]
      : [],
  (card) =>
    card.names && Object.hasOwn(card.names, "user")
      ? [
          {
            rule: "reserved-name",
            level: "error",
            path: "names.user",
            message: "move the player character's name to persona.name",
          },
        ]
      : [],
  // `state`, `lore`, `derived` and `meta` are the namespaces a Cond reads (cond.ts): a field so named is never reached.
  (card) =>
    Object.keys(obj(card.state?.schema.properties) ?? {})
      .filter((k) => (stateNamespaces as readonly string[]).includes(k))
      .map((k) => ({
        rule: "reserved-path",
        level: "error" as const,
        path: schemaPath("/" + k),
        message: `${k} is a reserved state namespace`,
        hint: "rename the field",
      })),
  (_, compiled) => {
    const out: Diagnostic[] = []
    for (const f of compiled.listFields()) {
      const bands = f.annotations.bands
      if (!bands) continue
      const bad = (message: string) =>
        out.push({ rule: "bad-band", level: "error", path: schemaPath(f.pointer) + ".x-bands", message })
      if (f.kind !== "integer" && f.kind !== "number") bad("bands need a numeric field")
      for (const [i, b] of bands.entries()) {
        if (!identifier.test(b.id) || bands.some((x, j) => x.id === b.id && j < i))
          bad("invalid or duplicate band id " + b.id)
        if (
          (i === 0 && f.min !== undefined && b.min !== f.min) ||
          (f.kind === "integer" && !Number.isInteger(b.min)) ||
          b.min > (f.max ?? Infinity)
        )
          bad("invalid lower bound for " + b.id)
      }
    }
    return out
  },
  (card) => {
    const out: Diagnostic[] = []
    // half of a surrogate pair alone is no character: a file cannot carry it (YAML writes it as U+FFFD) (#254). In a
    // /u pattern \p{Cs} matches only an unpaired surrogate. A key is text too: the author names the keys of `names`,
    // the state's properties and initial values, a view's constants.
    const broken = (s: string, path: string, what: string) => {
      if (/\p{Cs}/u.test(s))
        out.push({
          rule: "broken-text",
          level: "error",
          path,
          message: `${what} holds half of a character (a lone UTF-16 surrogate), which no card file can carry`,
          hint: "Retype or paste the text again around the broken character.",
        })
    }
    // a pointer (a patch's or a Cond's path) is a token per segment
    const token = (key: string, v: string) =>
      key === "path" ? pointerToTokens(v).every((t) => identifier.test(t)) : identifier.test(v)
    const visit = (v: unknown, path: string, key = "", data = false) => {
      if (typeof v === "string") broken(v, path, "text")
      if (!data && typeof v === "string" && ["id", "path", "event", "events"].includes(key) && !token(key, v))
        out.push({
          rule: "bad-identifier",
          level: "warn",
          path,
          message: "identifier must be a token without whitespace",
        })
      if (Array.isArray(v)) v.forEach((x, i) => visit(x, `${path}[${i}]`, key, data))
      else if (v && typeof v === "object")
        Object.entries(v).forEach(([k, x]) => {
          const at = path ? `${path}.${k}` : k
          broken(k, at, "the key")
          // the state tree, a theater's schema, a view's constants and a patch's value are data, not the card's ids
          const payload =
            /^state$|^views\[\d+\]\.consts$|^theaters\[\d+\]\.schema$/.test(at) || (k === "value" && "op" in v)
          visit(x, at, k, data || payload)
        })
    }
    visit(card, "")
    return out
  },
  (card, compiled) => {
    const texts: [string, string | undefined][] = [
      ...compiled
        .listFields()
        .flatMap((f) =>
          (f.annotations.bands ?? []).map((b, i): [string, string] => [
            schemaPath(f.pointer) + ".x-bands[" + i + "].label",
            b.label,
          ]),
        ),
      ...card.fiction.map((f): [string, string] => [`fiction.${f.id}.text`, f.text ?? ""]),
      ...openings(card).flatMap((g): [string, string | undefined][] => [
        [`${g.path}.text`, g.text],
        [`${g.path}.note`, g.note],
      ]),
      ...card.guard.map((t, i): [string, string] => [`guard[${i}]`, t]),
      ...loreTexts(card.lore),
      ...theaterTexts(card),
      ...(card.catalogs ?? []).flatMap((c) =>
        c.items.map((i): [string, string | undefined] => [`catalogs.${c.id}.items.${i.id}.label`, i.label]),
      ),
      ...(card.media?.portraits ?? []).map((p, i): [string, string | undefined] => [
        `media.portraits[${i}].label`,
        p.label,
      ]),
    ]
    return texts
      .filter(([, t]) => t !== undefined && !t.trim())
      .map(([path]) => ({
        rule: "empty-text",
        level: "error",
        path,
        message: "author text is empty",
        hint: "The author writes this slot; the workshop never fills it.",
      }))
  },
  // a greeting is shown text, a note the narrator opens from, or both: with neither there is no node 0
  (card) =>
    openings(card).flatMap((g): Diagnostic[] =>
      !g.text?.trim() && !g.note?.trim() // session.ts `begin` reads them the same way
        ? [
            {
              rule: "empty-greeting",
              level: "error",
              path: g.path,
              message: "greeting has neither text nor note",
              hint: "Write the opening prose as `text`, or direct the narrator's opening with `note`.",
            },
          ]
        : [],
    ),
  // An opening's patches land on the state and must keep it valid (state-check.ts).
  (card, compiled) =>
    openings(card).flatMap((g) =>
      g.patches?.length ? checkPatchAgainstState(g.patches, compiled, g.path + ".patches") : [],
    ),
  // An id a node or a reader names an item by: two under one id are one.
  (card) =>
    (
      [
        ["fiction", card.fiction],
        ["lore", card.lore],
        ["theaters", card.theaters ?? []],
      ] as const
    ).flatMap(([zone, items]) =>
      dupes(items.map((x) => x.id)).map((id) => ({
        rule: "duplicate-id",
        level: "error" as const,
        path: `${zone}.${id}`,
        message: `${id} is declared twice`,
      })),
    ),
  // A hole with no default: it goes out as the literal `{{key}}` (names.ts) until a pack or the player names it, so a
  // typo (`{{chr}}`) reaches the model as written. A warn, since leaving one to the player may be the card's design. The
  // effective persona supplies `user`.
  (card) =>
    named(card).flatMap(([path, t]) =>
      unfilled(t.replace(STATE_HOLE, ""), { user: "", ...card.names }).map((k) => ({
        rule: "unfilled-name",
        level: "warn" as const,
        path,
        message: `{{${k}}} has no default in the card's names`,
        hint: "give it in `names`; a pack or the player can still override it",
      })),
    ),
  // The ecosystem's scripted macros are not holes: nothing expands them, so the model would read them as written.
  (card) =>
    named(card).flatMap(([path, t]) =>
      Array.from(
        t
          .replace(HOLE, "")
          .replace(STATE_HOLE, "")
          .matchAll(/\{\{.*?\}\}/gs),
        ([m]) => ({
          rule: "unsupported-macro",
          level: "error" as const,
          path,
          message: `${m} is not a name: only a plain {{key}} is filled`,
          hint: "write the text out; state is card.state, and what is computed is card.logic",
        }),
      ),
    ),
  // State interpolation holes (`{{/path}}`, `{{state.*}}`, `{{derived.*}}`, `{{meta.*}}`, `{{lore.*}}`) must name
  // paths that exist in the card's state, derived output, or lore.
  (card, compiled, options) => {
    const out: Diagnostic[] = []
    const entries = new Set(card.lore.map((e) => e.id))
    for (const [at, t] of named(card)) {
      for (const [, raw] of t.matchAll(STATE_HOLE)) {
        const v = varOf(raw)
        if (v.ns === "lore") {
          const dot = v.key.lastIndexOf(".")
          const id = dot < 0 ? v.key : v.key.slice(0, dot)
          if (!entries.has(id))
            out.push({
              rule: "state-path",
              level: "error",
              path: at,
              message: `{{${raw}}}: unknown lore entry "${id}"`,
            })
        } else if (v.ns === "meta") {
          if (!compiled.resolvePointer(v.pointer))
            out.push({
              rule: "state-path",
              level: "error",
              path: at,
              message: `{{${raw}}}: unknown state path "${v.pointer}"`,
            })
        } else if (v.ns === "derived") {
          const key = v.key.split(".")[0] ?? ""
          if (options?.derivedKeys && key && !options.derivedKeys.has(key))
            out.push({
              rule: "state-path",
              level: "warn",
              path: at,
              message: `{{${raw}}}: derived key "${key}" was not present in card.logic.derive(initial)`,
            })
        } else if (v.ns === "state" && !compiled.resolvePointer(v.pointer)) {
          out.push({
            rule: "state-path",
            level: "error",
            path: at,
            message: `{{${raw}}}: unknown state path "${v.pointer}"`,
          })
        }
      }
    }
    return out
  },
  // A path the schema does not have holds nowhere, and decode never sees it: every Cond and the heading are checked
  // against the compiled state (state-check.ts); a lore counter names a declared entry, metadata a declared field.
  (card, compiled, options) => {
    const out: Diagnostic[] = []
    const entries = new Set(card.lore.map((e) => e.id))
    for (const [at, c] of conds(card)) {
      const state: PathLeaf[] = []
      for (const l of pathLeaves(c)) {
        const v = varOf(l.path)
        const miss = (message: string, hint: string) =>
          out.push({ rule: "state-path", level: "error", path: at, message: `${l.path}: ${message}`, hint })
        if (v.ns === "lore") {
          const dot = v.key.lastIndexOf(".")
          if (!entries.has(v.key.slice(0, dot)) || !["since", "shown", "floor"].includes(v.key.slice(dot + 1)))
            miss(
              "not a counter of a declared lore entry",
              "read lore.<id>.since, .shown or .floor of an entry the card has",
            )
        } else if (v.ns === "meta") {
          const node = compiled.resolvePointer(v.pointer)
          const keys = !node
            ? []
            : [
                "label",
                ...(node.min !== undefined ? ["min"] : []),
                ...(node.max !== undefined ? ["max"] : []),
                ...(node.min !== undefined && node.max !== undefined ? ["ratio"] : []),
                ...(node.annotations.bands ? ["band", "bandLabel"] : []),
              ]
          if (!keys.includes(v.key))
            miss(
              node
                ? `${dotted(v.pointer)} has no metadata ${v.key}`
                : `${dotted(v.pointer)} is not a field of card.state`,
              node ? `its metadata: ${keys.join(", ")}` : "fix the spelling, or declare the field",
            )
        } else state.push(l)
      }
      if (state.length) out.push(...checkCondAgainstState({ all: state }, compiled, at, options))
    }
    if (card.heading) {
      const node = compiled.resolvePointer(card.heading)
      if (!node)
        out.push({
          rule: "state-path",
          level: "error",
          path: "heading",
          message: `heading "${card.heading}" is not a field of card.state`,
        })
      else if (!["string", "integer", "number", "enum"].includes(node.kind))
        out.push({
          rule: "state-type",
          level: "error",
          path: "heading",
          message: `heading "${card.heading}" must point to a string, number, or enum (got ${node.kind})`,
        })
    }
    return out
  },
  // An opening's event reaches the narrator and the ledger; nothing else reads it unless a Cond does. The record's
  // events are judged in play (the fields' x-prompt), so a Cond on an event has nothing in the card to match against.
  (card) => {
    const listened = new Set(conds(card).flatMap(([, c]) => eventsOf(c)))
    return openings(card).flatMap((g) =>
      (g.events ?? []).flatMap((e, i): Diagnostic[] =>
        listened.has(e)
          ? []
          : [
              {
                rule: "orphan-event",
                level: "warn",
                path: `${g.path}.events[${i}]`,
                message: `emits event "${e}", which no condition reads`,
                hint: "read it in a lore offer or a fiction `when`, or drop it if the ledger line is not needed",
              },
            ],
      ),
    )
  },
  // A hidden field the player never sees and nothing reads is a switch wired to nothing.
  (card, compiled) => {
    const read = [
      ...conds(card).flatMap(([, c]) =>
        reads(c).flatMap((r) => {
          const v = varOf(r)
          return "pointer" in v ? [v.pointer] : []
        }),
      ),
      ...(card.heading ? [normalizePointer(card.heading)] : []),
    ]
    const logic = card.logic ? cardLogicSource(card.logic) : ""
    return compiled
      .listFields()
      .filter(
        (f) =>
          f.annotations.hidden &&
          !read.some((p) => p === f.pointer || p.startsWith(f.pointer + "/")) &&
          !logic.includes(pointerToTokens(f.pointer).at(-1)!),
      )
      .map((f) => ({
        rule: "dead-field",
        level: "warn" as const,
        path: schemaPath(f.pointer),
        message: `${dotted(f.pointer)} is hidden and nothing reads it (no when, unlock, offer, heading or logic)`,
        hint: "read it in a condition, or drop the field",
      }))
  },
  // Fiction variants on one numeric field are read as alternatives: exactly one should hold everywhere in min..max.
  (card, compiled) =>
    compiled
      .listFields()
      .filter((f) => f.kind === "integer" || f.kind === "number")
      .flatMap((f) => {
        const own = (path: string) => {
          const v = varOf(path)
          return "pointer" in v && v.pointer === f.pointer
        }
        const bands = card.fiction.filter(
          (x) => x.when && !eventsOf(x.when).length && reads(x.when).length && reads(x.when).every(own),
        )
        if (bands.length < 2) return [] // one conditional fragment is an addition, not a set of alternatives
        const cuts = bands.flatMap((x) => pathLeaves(x.when!).flatMap((l) => cutsOf(l, varOf(l.path), f)))
        const at = (x: number) =>
          scopeOf(compiled, new Map([["s:" + f.pointer, [{ ns: "state", pointer: f.pointer }, x]]]))
        const ps = pieces(numeric(f), cuts).map((p) => ({
          p,
          on: bands.filter((x) => safely(x.when!, at(p.at))).map((x) => x.id),
        }))
        const kindOf = (on: readonly string[]) => (on.length === 0 ? "gap" : on.length > 1 ? "overlap" : undefined)
        const out: Diagnostic[] = []
        for (let i = 0; i < ps.length;) {
          const kind = kindOf(ps[i].on)
          let j = i + 1
          while (j < ps.length && kindOf(ps[j].on) === kind) j++
          if (kind) {
            const run = ps.slice(i, j)
            const where = span(
              f.kind === "integer",
              run.map((x) => x.p),
            )
            const ids = [...new Set(run.flatMap((x) => x.on))]
            out.push({
              rule: "band-gap",
              level: "warn",
              path: schemaPath(f.pointer),
              message:
                kind === "gap"
                  ? `no fiction variant on ${dotted(f.pointer)} holds at ${where} (variants: ${bands.map((x) => x.id).join(", ")})`
                  : `fiction variants ${ids.join(", ")} all hold at ${where}`,
              hint: "make the variants' `when` meet edge to edge (lt 8 / gte 8)",
            })
          }
          i = j
        }
        return out
      }),
  // A layer no state reaches: an unlock no state inside the bounds satisfies (with the layers before it, since the floor
  // is the leading layers that hold at one state), or layers past every unlock behind an offer that never holds.
  (card, compiled) =>
    card.lore.map(normalizeLore).flatMap((e): Diagnostic[] => {
      const cs = unlocks(e)
      if (cs[0] && NEVER(cs[0])) return [] // deliberately out of play
      let floor = 0
      while (floor < cs.length && satisfiable({ all: cs.slice(0, floor + 1) }, compiled)) floor++
      const out: Diagnostic[] = []
      if (floor < cs.length)
        out.push({
          rule: "unreachable-layer",
          level: "warn",
          path: unlockPath(e, floor),
          message:
            floor === 0
              ? `no state within the fields' bounds satisfies layer 1's unlock: ${e.id} is never in play`
              : `no state within the fields' bounds satisfies layer ${floor + 1}'s unlock together with the layers before it`,
          hint: floor === 0 ? "write `{ any: [] }` if that is meant" : "move the threshold inside the field's bounds",
        })
      if (floor > 0 && e.layers.length > floor && !satisfiable(e.offer, compiled))
        out.push({
          rule: "unreachable-layer",
          level: "warn",
          path: `lore.${e.id}.layers[${floor}]`,
          message: `layers ${floor + 1}..${e.layers.length} lie past every reachable unlock and the offer never holds`,
          hint: "add an unlock per layer, or an offer that can open",
        })
      return out
    }),
  // The narrator never sees a number: a field next to a digit or a comparison in the text is a band written as prose.
  (card, compiled) =>
    prose(
      card,
      "field-in-prose",
      fieldLexicon(compiled.listFields().map((f) => dotted(f.pointer))),
      "a field next to a number or a comparison",
      "the narrator never sees numbers: put the text in a fiction variant with `when`",
    ),
  // A theater's declaration: its schema compiles, and a judge gates only an automatic theater.
  (card) =>
    (card.theaters ?? []).flatMap((t): Diagnostic[] => {
      const out: Diagnostic[] = []
      const bad = (message: string) =>
        out.push({ rule: "bad-theater", level: "error", path: `theaters.${t.id}`, message })
      if (t.judge !== undefined && t.trigger === "demand") bad("judge applies only to automatic theaters")
      try {
        compileTheaterSchema(t)
      } catch (cause) {
        bad(`schema: ${cause instanceof Error ? cause.message : String(cause)}`)
      }
      return out
    }),
  // An x-catalog is resolved by id when the model picks; a name no catalog has fails the settlement.
  (card) =>
    [
      ...catalogRefs(card.state?.schema, "state.schema"),
      ...(card.theaters ?? []).flatMap((t) => catalogRefs(t.schema, `theaters.${t.id}.schema`)),
    ]
      .filter(([, c]) => !card.catalogs?.some((x) => x.id === c))
      .map(([path, c]) => ({
        rule: "unknown-catalog",
        level: "error" as const,
        path,
        message: `${c} is not a catalog of this card`,
        hint: "declare it in catalogs, or fix the spelling",
      })),
  // A catalog and an item are named by id (a node stores only the item's): two under one id are one.
  (card) => {
    const cs = card.catalogs ?? []
    return [
      ...dupes(cs.map((c) => c.id)).map((id) => `catalogs.${id}`),
      ...cs.flatMap((c) => dupes(c.items.map((i) => i.id)).map((id) => `catalogs.${c.id}.items.${id}`)),
    ].map((path) => ({
      rule: "duplicate-catalog-item",
      level: "error" as const,
      path,
      message: `${path.split(".").at(-1)} is declared twice`,
      hint: "give each catalog, and each item in one, its own id",
    }))
  },
  (card) => {
    const out: Diagnostic[] = []
    for (const catalog of card.catalogs ?? []) {
      for (const item of catalog.items) {
        const path = ["catalogs", catalog.id, "items", item.id].join(".")
        const focus = item.focus && mediaFocusError(item.focus)
        if (focus) out.push({ rule: "media-focus", level: "error", path, message: focus })
        const aspect = item.aspect !== undefined && mediaAspectError(item.aspect)
        if (aspect) out.push({ rule: "media-aspect", level: "error", path, message: aspect })
      }
    }
    return out
  },
  // Views, the closed media bindings (`Card.media`), `Catalog.kind` consistency, and production HTTPS asset paths on
  // bound catalogs.
  (card, compiled, options) => {
    if (!card.media && !card.views?.length) return []
    const media = card.media ?? {}
    const out: Diagnostic[] = []
    const theaters = new Map((card.theaters ?? []).map((t) => [t.id as string, t]))
    const catalogs = new Map((card.catalogs ?? []).map((c) => [c.id, c]))
    const consumers: { catalog: string; expected: "image" | "audio"; path: string }[] = []

    const consumed = new Set<string>()
    const viewIds = (card.views ?? []).map((v) => v.id)
    for (const view of card.views ?? []) {
      const path = "views." + view.id
      const bad = (message: string, at = path, hint?: string, level: Diagnostic["level"] = "error") =>
        out.push({ rule: "bad-view", level, path: at, message, ...(hint && { hint }) })
      if (dupes(viewIds).includes(view.id)) bad(`${view.id} is declared twice`, path, "give each view its own id")
      for (const slot of dupes((view.media ?? []).map((s) => s.id)))
        bad(`media slot ${slot} is declared twice`, `${path}.media`, "give each slot of a view its own id")
      for (const [i, cid] of (view.consumes ?? []).entries()) {
        const at = `${path}.consumes[${i}]`
        if (!cid.trim()) {
          bad("consumes holds an empty theater id", at)
          continue
        }
        if (consumed.has(cid)) {
          if (view.consumes!.indexOf(cid) !== i) bad(`${cid} is listed twice in consumes`, at)
          else bad(`duplicate consumed theater across views: ${cid}`, at, "a theater is drawn by one view only")
          continue
        }
        consumed.add(cid)
        const t = theaters.get(cid)
        if (!consumableSurface(t, media.illustrations)) {
          const near = closest(cid, theaters.keys())
          bad(
            !t
              ? `${cid} is not a theater of this card${near ? `: did you mean ${near}?` : ""}`
              : `${cid} is bound in media.illustrations, which draws it as pictures in the prose; a view cannot consume it too`,
            at,
          )
        }
      }
      for (const [i, slot] of (view.media ?? []).entries()) {
        if (!catalogs.has(slot.catalog))
          bad(
            `${slot.catalog} is not a catalog of this card`,
            `${path}.media[${i}].catalog`,
            "declare it in catalogs, or fix the spelling",
          )
        else consumers.push({ catalog: slot.catalog, expected: "image", path })
      }
      const inspected = inspectView(view)
      const bound = checkViewBindings(inspected, view, card, compiled, options?.derivedKeys)
      // A view that consumes a composer theater takes its chips away: without a data-fill button nothing is chosen.
      const fills = (nodes: TemplateNode[]): boolean =>
        nodes.some((n) => typeof n !== "string" && ("data-fill" in n.attrs || fills(n.children)))
      const offered = (view.consumes ?? []).filter((cid) => theaters.get(cid)?.surface === "composer")
      if (offered.length && !fills(inspected.tree))
        bad(
          `${offered.join(", ")} ${offered.length > 1 ? "are" : "is"} offered above the input box (surface: composer), and this view takes ${offered.length > 1 ? "their" : "its"} place without a data-fill button: the options are drawn but cannot be chosen`,
          `${path}.html`,
          `draw each as a button that fills the composer: <button data-fill="opt" data-text="opt"></button> inside data-each="${(view.consumes ?? []).length === 1 ? "value" : `theater.${offered[0]}`}" data-as="opt"`,
          "warn",
        )
      for (const catalog of bound.imageCatalogs) consumers.push({ catalog, expected: "image", path })
      const order = (p: ViewProblem) => [p.block === "css" ? 1 : 0, p.line ?? 0, p.column ?? 0]
      const byPlace = (a: ViewProblem, b: ViewProblem) => {
        const [x, y] = [order(a), order(b)]
        return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
      }
      for (const p of [...inspected.problems, ...bound.problems].sort(byPlace))
        bad(p.message, p.block ? `${path}.${p.block}${p.line ? `:${p.line}:${p.column}` : ""}` : path, p.hint, p.level)
    }

    const bindTheater = (
      id: string,
      path: string,
      expected: "image" | "audio",
      ok: (t: Theater) => boolean,
      shape: string,
    ) => {
      const t = theaters.get(id)
      if (!t) {
        out.push({ rule: "unknown-theater", level: "error", path, message: `${id} is not a theater of this card` })
        return
      }
      const catId = catalogOfTheater(t)
      if (catId !== undefined) consumers.push({ catalog: catId, expected, path })
      if (!ok(t)) out.push({ rule: "bad-media-theater", level: "error", path, message: `${id}: ${shape}` })
    }
    const seenIllust = new Set<string>()
    for (const [i, b] of (media.illustrations ?? []).entries()) {
      const path = `media.illustrations[${i}].theater`
      if (seenIllust.has(b.theater)) {
        out.push({
          rule: "duplicate-media-binding",
          level: "error",
          path,
          message: `${b.theater} is bound twice in media.illustrations`,
        })
        continue
      }
      seenIllust.add(b.theater)
      bindTheater(
        b.theater,
        path,
        "image",
        illustrationShapeOk,
        "media.illustrations requires a theater whose schema is an array of { afterParagraph: integer, id: string with x-catalog }",
      )
    }
    if (media.bgm)
      bindTheater(
        media.bgm.theater,
        "media.bgm.theater",
        "audio",
        bgmShapeOk,
        "media.bgm requires a theater whose schema is a string with x-catalog, or an object with only such an id",
      )

    const seenSlots = new Set<string>()
    for (const [i, slot] of (media.portraits ?? []).entries()) {
      const slotId = slot.id ?? slot.catalog
      if (slot.id !== undefined && !slot.id.trim()) {
        out.push({
          rule: "bad-media-slot",
          level: "error",
          path: `media.portraits[${i}].id`,
          message: "portrait slot id must not be empty",
        })
      } else if (seenSlots.has(slotId)) {
        out.push({
          rule: "duplicate-media-slot",
          level: "error",
          path: slot.id !== undefined ? `media.portraits[${i}].id` : `media.portraits[${i}].catalog`,
          message: `portrait slot ${slotId} is declared twice`,
        })
      } else {
        seenSlots.add(slotId)
      }
      const catPath = `media.portraits[${i}].catalog`
      if (!catalogs.has(slot.catalog)) {
        out.push({
          rule: "unknown-catalog",
          level: "error",
          path: catPath,
          message: `${slot.catalog} is not a catalog of this card`,
          hint: "declare it in catalogs, or fix the spelling",
        })
      } else {
        consumers.push({ catalog: slot.catalog, expected: "image", path: catPath })
      }
    }

    const seenGallery = new Set<string>()
    for (const [i, catId] of (media.gallery ?? []).entries()) {
      const path = `media.gallery[${i}]`
      if (seenGallery.has(catId)) {
        out.push({
          rule: "duplicate-media-binding",
          level: "error",
          path,
          message: `${catId} is listed twice in media.gallery`,
        })
      } else {
        seenGallery.add(catId)
      }
      if (!catalogs.has(catId)) {
        out.push({
          rule: "unknown-catalog",
          level: "error",
          path,
          message: `${catId} is not a catalog of this card`,
          hint: "declare it in catalogs, or fix the spelling",
        })
      } else {
        consumers.push({ catalog: catId, expected: "image", path })
      }
    }

    const boundCatalogIds = new Set(consumers.map((u) => u.catalog))
    for (const cat of card.catalogs ?? []) {
      if (!boundCatalogIds.has(cat.id)) continue
      const uses = consumers.filter((u) => u.catalog === cat.id)
      if (cat.kind !== undefined) {
        for (const u of uses) {
          if (u.expected !== cat.kind)
            out.push({
              rule: "media-kind-mismatch",
              level: "error",
              path: u.path,
              message: `catalog ${cat.id} has kind "${cat.kind}", expected "${u.expected}"`,
            })
        }
      } else if (uses.some((u) => u.expected === "image") && uses.some((u) => u.expected === "audio")) {
        out.push({
          rule: "media-kind-mismatch",
          level: "error",
          path: `catalogs.${cat.id}`,
          message: `catalog ${cat.id} cannot be bound to both image and audio consumers`,
        })
      }

      if (cat.baseUrl === undefined) {
        out.push({
          rule: "bad-media-url",
          level: "error",
          path: `catalogs.${cat.id}`,
          message: `media catalog ${cat.id} requires an https:// baseUrl`,
        })
      } else {
        const why = mediaBaseUrlError(cat.baseUrl)
        if (why) out.push({ rule: "bad-media-url", level: "error", path: `catalogs.${cat.id}.baseUrl`, message: why })
      }

      if (!cat.items.length) {
        out.push({
          rule: "bad-media-variant",
          level: "error",
          path: `catalogs.${cat.id}.items`,
          message: `media catalog ${cat.id} requires at least one item`,
        })
      }
      for (const item of cat.items) {
        if (!item.variants?.length) {
          out.push({
            rule: "bad-media-variant",
            level: "error",
            path:
              item.variants === undefined
                ? `catalogs.${cat.id}.items.${item.id}`
                : `catalogs.${cat.id}.items.${item.id}.variants`,
            message: `media catalog item ${cat.id}.${item.id} requires at least one variant file`,
          })
        } else {
          for (const [j, file] of item.variants.entries()) {
            const why = mediaFileError(file)
            if (why)
              out.push({
                rule: "bad-media-variant",
                level: "error",
                path: `catalogs.${cat.id}.items.${item.id}.variants[${j}]`,
                message: why,
              })
          }
        }
      }
    }
    return out
  },
  // A section is read as `card:<entry>#<section>`: `#` is the joint, so neither id may hold one; ids are unique within
  // their entry, and an entry holds at most 8 (lookup lists them all; more is another entity).
  (card) =>
    card.lore.flatMap((e) => {
      const ids = (e.sections ?? []).map((x) => x.id)
      const bad = (path: string, message: string, hint: string): Diagnostic => ({
        rule: "bad-section",
        level: "error",
        path,
        message,
        hint,
      })
      return [
        ...(e.at === "tail" && !normalizeLore({ ...e, enabled: true }).position
          ? [
              bad(
                "lore." + e.id + ".at",
                "tail requires an unsectioned static always entry",
                "remove at or use a single unconditional always entry",
              ),
            ]
          : []),
        ...(e.id.includes("#") ? [bad(`lore.${e.id}`, "an entry id holds no #", "rename the entry")] : []),
        ...ids
          .filter((id, i) => !id || id.includes("#") || ids.indexOf(id) !== i)
          .map((id) =>
            bad(
              `lore.${e.id}.sections.${id}`,
              !id ? "a section id is empty" : id.includes("#") ? "a section id holds no #" : `${id} is declared twice`,
              "give each section of an entry its own id without #",
            ),
          ),
        ...(ids.length > 8
          ? [
              bad(
                `lore.${e.id}.sections`,
                `${ids.length} sections (ceiling 8)`,
                "split the entry: this many is another entity",
              ),
            ]
          : []),
      ]
    }),
  // Output formats asked in the text are theaters, views and `heading`.
  (card) =>
    prose(
      card,
      "inline-theater",
      INLINE.map(({ pattern }) => ({ pattern })),
      "asks for an output format in the text",
      (hits) => INLINE.find((entry) => hits.some((h) => new RegExp(entry.pattern).test(h)))?.hint ?? TAIL,
    ),
  // Lexicon entries must hold syntactically valid JS regular expressions.
  (card) =>
    (card.lexicon ?? []).flatMap((entry, i) =>
      isValidPattern(entry.pattern)
        ? []
        : [
            {
              rule: "lexicon-pattern",
              level: "error" as const,
              path: `lexicon[${i}].pattern`,
              message: `invalid regular expression: ${entry.pattern}`,
            },
          ],
    ),
  // External Storybook topology: start/end anchors, unique ids, valid targets, reachability, no dead ends.
  (card) => (card.storybook ? checkStorybook(card.storybook) : []),
]

export const lint = (card: Card, options: LintOptions = {}): Diagnostic[] => {
  let compiled: CompiledState
  try {
    compiled = compileState(card.state)
  } catch (cause) {
    return [
      {
        rule: "state-schema",
        level: "error",
        path: "state",
        message: cause instanceof Error ? cause.message : String(cause),
      },
    ]
  }
  return rules.flatMap((r) => r(card, compiled, options))
}
