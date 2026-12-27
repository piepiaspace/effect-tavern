import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { zoneOf } from "@effect-tavern/provider/src/cache.ts"
import { Effect, type JsonPatch, type Schema } from "effect"
import { activeLore, drawn, type Card } from "./card.ts"
import { holds, lookup, type Cond } from "./cond.ts"
import { compileLookupWith, lookupDocument } from "./capabilities/lookup.ts"
import { type PolishInput, codeTargets, planPolish, polishDocument } from "./capabilities/polish.ts"
import { recordDocument } from "./capabilities/record.ts"
import { standingContextOf } from "./capabilities/prompt.ts"
import { storyInvocation } from "./story-agents.ts"
import { mergeKnotPolicies, resolvePolicy, type ExecutionMode, type StageExecution } from "./plan.ts"
import { transcriptOf } from "./capabilities/transcript.ts"
import { contextLookup, latest, resourcesAt } from "./context.ts"
import { openTurn } from "./context-engine/pre-turn.ts"
import { floorAt } from "./derived.ts"
import { head, standingAt, type Hat, type HeadInput } from "./fragment.ts"
import { entryResourceId, ResourceId } from "./ids.ts"
import { catalogsOf, resolveWithTrace, type Rows } from "./layer.ts"
import { makeLore, namedLore } from "./lore.ts"
import { expand, fill } from "./names.ts"
import { conditionChildren, unlockPath, unlocks, whenPaths } from "./paths.ts"
import { cond, labels } from "./phrase.ts"
import { previewNarrate } from "./preview.ts"
import { staticGreetingTurn } from "./preview-scene.ts"
import { prepareCard } from "./assembly.ts"
import type { Phase } from "./session.ts"
import { applyPatch, cardLogicSource, compileState, fieldMeta, type CompiledState } from "./state.ts"
import { compileCardLogic, type PureInvoker } from "./state-check.ts"
import { startKnots, settlePureDiverts, storybookConds } from "./storybook.ts"
import { tokens } from "./tokens.ts"
import type { OmittedItem } from "./trace.ts"

/** The stages whose document a card view prints: every phase but the off-stage "direct" route (motifs, dreams). */
export const viewStages = ["lookup", "narrate", "polish", "record"] as const satisfies readonly Phase[]
export type ViewStage = (typeof viewStages)[number]

export interface Options {
  stage?: ViewStage
  execution?: StageExecution
  /** A card view models a full story host unless explicitly told it has no Code Mode. */
  sandbox?: boolean
  greeting?: number
  state?: Record<string, string>
  events?: readonly string[]
  pin?: string
  note?: string
  input?: string
  prose?: string
  lore?: boolean
  hat?: Hat
  preparePure?: (source: string) => PureInvoker
}

export interface Section {
  name: string
  tokens: number
  text: string
}

export interface View {
  state: Schema.Json
  bands: string[]
  windows: string[]
  omitted: readonly OmittedItem[]
  holes: readonly string[]
  sections: Section[]
  doc: Message[]
  total: number
  text: string
}

const textOf = (m: Message) =>
  typeof m.content === "string" ? m.content : m.content.map((p) => ("text" in p ? p.text : "")).join("")
const indent = (t: string) => t.replace(/^/gm, "    ")

/** A `--state` value as the field it lands on reads it: a boolean, a number, or the text as written. */
const coerce = (compiled: CompiledState, at: Schema.Json, path: string, raw: string): Schema.Json => {
  const node = compiled.resolvePointer(path, at)
  if (node?.kind === "boolean") return raw === "true" ? true : raw === "false" ? false : raw
  return node?.kind === "integer" || node?.kind === "number" ? Number(raw) : raw
}

/** `--state /path=value` pairs as RFC 6902 JsonPatch operations coerced by CompiledState. */
export const overrides = (
  compiled: CompiledState,
  base: Schema.Json,
  state: Record<string, string> | undefined,
): JsonPatch.JsonPatch => {
  const ops: JsonPatch.JsonPatchOperation[] = []
  let cur = base
  for (const [path, raw] of Object.entries(state ?? {})) {
    const patch = compiled.setAtPointer(cur, path, coerce(compiled, cur, path, raw))
    cur = applyPatch(cur, patch)
    ops.push(...patch)
  }
  return ops
}

/** The lookup document the turn after the opening sends (the capability's own, lookup.ts `compileLookup` and
 *  `lookupDocument`, as the prompt compiler builds it): the static greeting as its history, a greeting's note before
 *  the player's, the pinned entry invoked, using the host’s execution mode. None when it asks no model. */
const lookupView = (
  card: Card,
  rows: Rows,
  o: Options,
  names: Parameters<typeof staticGreetingTurn>[1],
  pin: ResourceId | undefined,
  state: Schema.Json,
  events: readonly string[],
  execution: ExecutionMode,
  model: Model,
) => {
  const opening = o.greeting === undefined ? {} : staticGreetingTurn(card, names, o.greeting)
  const note = [opening.note, o.note].filter((x) => x?.trim()).join("\n\n")
  const compiled = compileLookupWith(
    {
      card,
      execution,
      rows,
      turns: opening.turn ? [transcriptOf(opening.turn)] : [],
      notes: [], // a story always has a notebook, so an agent is offered it
      state,
      events,
      input: { text: o.input ?? "", ...(note && { note }), ...(pin && { invoke: [pin] }) },
    },
    () => o.hat,
    o.preparePure,
  )
  const read = Effect.runSync(Effect.result(compiled))
  if (read._tag === "Failure") throw new Error(read.failure.message)
  const { invocation } = storyInvocation({ hat: () => o.hat }, "lookup", model, {
    execution,
    sandbox: o.sandbox ?? true,
  })
  const document = lookupDocument(read.success, invocation.capabilities.has("sandbox"))
  return document?.(model, invocation)
}

/** The narrate request the turn after this opening sends, as a preview makes it (preview.ts `previewNarrate`, the
 *  turn's own assembly): the greeting as its history, the state as set, the pinned entry invoked, the hat worn; no
 *  ceiling, no connection but a prefill-taking one. */
const narrateView = (card: Card, rows: Rows, o: Options, patches: JsonPatch.JsonPatch) =>
  previewNarrate({
    facet: "card",
    execution: o.execution,
    card: o.preparePure ? prepareCard(card, 0, undefined, { preparePure: o.preparePure }) : card,
    rows,
    greetingIndex: o.greeting ?? null,
    set: { patches, events: o.events ?? [] },
    input: {
      text: o.input ?? "",
      ...(o.note !== undefined && { note: o.note }),
      ...(o.pin !== undefined && { invoke: [ResourceId.make(o.pin.includes(":") ? o.pin : `card:${o.pin}`)] }),
    },
    connection: { format: "openai-compatible", prefill: true, reasoningBack: false },
    ...(o.hat && { hat: o.hat }),
  })

export const view = (card: Card, rows: Rows, o: Options = {}): View => {
  const stage = o.stage ?? "narrate"
  const logic = card.logic && o.preparePure ? compileCardLogic(cardLogicSource(card.logic), o.preparePure) : undefined
  const compiled = compileState(card.state)
  const g = o.greeting === undefined ? undefined : card.greetings[o.greeting]
  if (o.greeting !== undefined && !g) throw new Error(`greeting ${o.greeting}: the card has ${card.greetings.length}`)
  const trace = resolveWithTrace(card, rows)
  const R = trace.resolved
  const openedState = g?.patches?.length ? applyPatch(compiled.initial, g.patches) : compiled.initial
  const overridePatch = overrides(compiled, openedState, o.state)
  const s = overridePatch.length ? applyPatch(openedState, overridePatch) : openedState

  const scope = (st: Schema.Json) => ({
    state: st,
    derived: logic?.hasDerive ? logic.derive(st) : {},
    meta: fieldMeta(compiled, st),
  })
  const context = scope(s)
  const events = [...(g?.events ?? []), ...(o.events ?? [])]
  const fiction = fill(card.fiction, R.names)
  const layers = [...R.frame, ...R.tail]
  const by = labels(compiled)

  const frag = (zone: string, f: HeadInput) => {
    const on = head([f], { state: context })
    const name = `[${zone}] ${f.id}${f.label ? ` ${f.label}` : ""}${f.when ? ` when ${cond(f.when, by)}` : ""}${"from" in f ? ` (from ${String(f.from)})` : ""}`
    if (!f.text && !f.persona?.name && !f.persona?.text) return { tokens: 0, text: `${name}  (slot, empty)` }
    if (!on.length) return { tokens: 0, text: `${name}  (off)` }
    const body = [on[0].persona?.name?.trim(), on[0].text].filter(Boolean).join("\n")
    const t = tokens(body)
    return { tokens: t, text: `${name}  ~${t}\n${indent(body)}` }
  }
  const standing = standingAt(R.standing, context)
  const frags = [
    ...(stage === "narrate" ? layers : R.frame.filter((f) => (f.role ?? "system") === "system")).map((f) =>
      frag(f.at === "tail" ? "tail" : "frame", f),
    ),
    ...standing.map((m) => ({
      tokens: tokens(m.text),
      text: `[frame] ${m.label ?? m.source?.resourceId}  ~${tokens(m.text)}\n${indent(m.text)}`,
    })),
    ...(stage === "narrate" ? fiction.map((f) => frag("fiction", f)) : []),
  ]

  // ───────── lore ─────────
  const snapshots = [scope(compiled.initial), scope(openedState), context]
  const own = namedLore(activeLore(card), R.names)
  const floors = new Map(own.map((e) => [e.id, Math.max(...snapshots.map((snap) => floorAt(e.unlock, snap)))]))
  const L = makeLore<Record<string, unknown>, readonly string[]>(
    own.map((e) => ({
      ...e,
      unlock: () => floors.get(e.id)!,
      offer: (x: Record<string, unknown>, ev: readonly string[]) => holds(e.offer, x, ev),
    })),
  )
  const gated = {
    ...context,
    lore: Object.fromEntries(Array.from(floors, ([id, floor]) => [id, { since: Infinity, shown: 0, floor }])),
  }
  const resources = resourcesAt({ lore: L, state: gated, seen: [], packs: R.entries })
  const pin = o.pin === undefined ? undefined : ResourceId.make(o.pin.includes(":") ? o.pin : `card:${o.pin}`)
  // what the pinned entry opens, as a turn opens what the player invokes (pre-turn.ts `openTurn`)
  const opened = openTurn(resources, [], { text: "", ...(pin && { invoke: [pin] }) })
  if ("invalid" in opened) throw new Error(`pin ${o.pin}: entry is not available to the player`)
  const frozen = latest(opened.deliveries)
  const readable = new Set(
    contextLookup(resources, frozen)
      .readable()
      .map((r) => r.resourceId),
  )

  const before = opened.looked
  const counters = L.counters([before])
  const offerState = {
    ...gated,
    lore: Object.fromEntries(Array.from(floors, ([id, floor]) => [id, { ...counters[id], floor }])),
  }
  const offered = L.offers(offerState, before, events)
  const windows = new Map(offered.map((d) => [d.id, d.layer]))
  const listed = own.map((e) => {
    const depth = L.current(
      L.entries.find((x) => x.id === e.id)!,
      gated,
      [],
    )
    const w = windows.get(e.id)
    return {
      settled: depth === e.layers.length && !w && e.activation !== "always",
      text: `${e.id}  layer ${depth}/${e.layers.length}${e.sections?.length ? `  ${e.sections.length} sections` : ""}${readable.has(entryResourceId("card", e.id)) ? "  in the index" : ""}${w ? `  offers layer ${w} this turn` : ""}\n    ${e.summary ?? e.title ?? ""}${(e.sections ?? []).map((x) => `\n    #${x.id} ${x.title ?? ""}`).join("")}`,
    }
  })
  const settled = o.lore ? 0 : listed.filter((r) => r.settled).length
  const lore = [
    ...listed.filter((r) => o.lore || !r.settled).map((r) => r.text),
    ...(settled ? [`(${settled} more fully unlocked, no window; --lore lists them)`] : []),
    ...R.entries.map((e) => {
      const h = [e.title?.trim(), e.summary?.trim()].filter(Boolean).join(" — ")
      const secs = (e.sections ?? [])
        .map((x) => `\n    #${x.id}${x.title?.trim() ? ` ${x.title.trim()}` : ""}`)
        .join("")
      return `${e.id}  (${e.from})${e.sections?.length ? `  ${e.sections.length} sections` : ""}${readable.has(entryResourceId("pack", e.id)) ? "  in the index" : ""}\n    ${h}${secs}`
    }),
  ]

  const explain = (path: string, c: Cond, ev: readonly string[] = [], state = gated): string[] => [
    `${path}: ${holds(c, state, ev)} — ${cond(c, by)}${"path" in c ? ` (current ${c.path}=${String(lookup(state, c.path))})` : ""}`,
    ...conditionChildren(path, c).flatMap(([p, child]) => explain(p, child, ev, state)),
  ]
  const whens = (zone: string, entries: readonly { id: string; when?: Cond }[]) =>
    whenPaths(zone, entries).flatMap(([path, c]) => explain(path, c))
  const gates = [
    ...whens("frame", R.frame),
    ...whens("tail", R.tail),
    ...whens("fiction", fiction),
    ...whens("theaters", R.theaters),
    ...(card.over ? explain("over", card.over) : []),
    ...storybookConds(card.storybook).flatMap(([path, c]) => explain(path, c, events, gated)),
  ]
  const constant = (c: Cond) => ("all" in c && !c.all.length) || ("any" in c && !c.any.length)
  const loreGates = activeLore(card).flatMap((e) => [
    ...unlocks(e).flatMap((c, i) => (constant(c) ? [] : explain(unlockPath(e, i), c))),
    ...(constant(e.offer) ? [] : explain(`lore.${e.id}.offer`, e.offer, events, offerState)),
  ])

  const book = card.storybook
  const active = book ? settlePureDiverts(book, startKnots(book), gated, events) : []
  const knot = mergeKnotPolicies(book?.knots.filter((k) => active.includes(k.id)) ?? []).policy
  const execution =
    resolvePolicy({ card: card.pipeline, knot, execution: o.execution }).stages[stage] === "agent" ? "agent" : "direct"
  const model: Model = {
    format: "openai-compatible",
    model: "",
    prefill: true,
    ...(o.hat && { hat: o.hat.id }),
  }
  const narrated = stage === "narrate" ? narrateView(card, rows, o, overridePatch) : undefined
  const document = (): Message[] => {
    if (narrated) return [...narrated.messages]
    if (stage === "lookup") {
      const looked = lookupView(card, rows, o, R.names, pin, s, events, execution, model)
      return looked ? [...("messages" in looked ? looked.messages : looked)] : []
    }
    const prose = o.prose ?? ""
    const standingContext = standingContextOf(R, gated)
    const hatOf = () => o.hat
    const { invocation } = storyInvocation({ hat: hatOf }, stage, model, { execution, sandbox: o.sandbox ?? true })
    if (stage === "polish") {
      const input: PolishInput = {
        execution,
        standingContext,
        prose,
        minLength: 0,
        lexicon: R.lexicon,
        ...(R.polish && { polish: R.polish }),
      }
      const plan = planPolish(input, false)
      const targets = codeTargets(input, plan)
      return targets.length ? [...polishDocument(input, plan, targets, hatOf)(model, invocation).messages] : []
    }
    if (compiled.isEmpty) return []
    return [
      ...recordDocument(
        {
          execution,
          standingContext,
          stateSpec: compiled,
          priorState: s,
          catalogs: catalogsOf(card, rows),
          context: gated,
          turns: [],
          notes: [],
          scene: {
            kind: "prose",
            prose,
            playerLine: o.input ?? "",
            ...(o.note && { playerNote: expand(o.note, R.names) }),
          },
        },
        hatOf,
        invocation.capabilities.has("sandbox"),
        invocation.capabilities,
      )(model, invocation).messages,
    ]
  }
  const doc = document()
  const tool = narrated?.connection.tool
  const wrapped = narrated?.wrap?.sections.length
  const total = tokens([...doc.map(textOf), tool?.description ?? "", tool?.param ?? ""].join("\n"))

  const readsLore = stage === "narrate" || stage === "lookup"
  const omittedLines = [
    ...trace.omitted.map(
      (item) =>
        `${item.category} ${item.id} (${item.source.from})  ${item.reason}${item.detail ? ` — ${item.detail}` : ""}`,
    ),
    ...R.holes.map((hole) => `hole {{${hole}}}  unfilled_hole`),
  ]
  const sections: Section[] = [
    {
      name: `head (${stage})`,
      tokens: frags.reduce((n, f) => n + f.tokens, 0),
      text: frags.map((f) => f.text).join("\n"),
    },
    ...(stage === "polish" && !doc.length && o.prose
      ? [{ name: "draft (no targets)", tokens: tokens(o.prose), text: o.prose }]
      : []),
    ...(readsLore ? [{ name: "lore", tokens: 0, text: lore.join("\n") }] : []),
    ...(omittedLines.length ? [{ name: "omitted", tokens: 0, text: omittedLines.join("\n") }] : []),
    ...(!compiled.isEmpty
      ? [{ name: "state schema", tokens: tokens(compiled.tsSignature), text: compiled.tsSignature }]
      : []),
    { name: "gates", tokens: 0, text: [...gates, ...(readsLore ? loreGates : [])].join("\n") },
  ]
  const text = [
    `${card.id} at ${JSON.stringify(s)}${g ? `, after greeting ${o.greeting}` : ""}`,
    ...sections.map((x) => `\n── ${x.name}${x.tokens ? `  ~${x.tokens} tokens` : ""} ──\n${x.text || "(none)"}`),
    doc.length
      ? `\n── ${stage} document: ${doc.length} messages, ~${total} tokens ──`
      : `\n── ${stage} document: none, the turn asks no model${stage === "lookup" ? " (nothing it may recall)" : ""} ──`,
    ...doc.map(
      (m, i) =>
        // no connection here: the zone a message closes, which each call compiles for its vendor (provider cache.ts)
        `[${i}] ${m.role}${zoneOf(m) ? ` [cache: ${zoneOf(m)}]` : ""}\n${textOf(m)}`,
    ),
    ...(tool
      ? [
          `\n── delivery tool ${tool.name}${wrapped ? `, wrapping ${wrapped} messages (prefix cache off)` : ""} ──`,
          `description:\n${tool.description}`,
          `text parameter: ${tool.param}`,
        ]
      : []),
  ].join("\n")
  return {
    state: s,
    bands: card.fiction.filter((f) => f.when && head([f], { state: context }).length).map((f) => f.id),
    windows: [...windows].map(([id, layer]) => `${id}→${layer}`),
    omitted: trace.omitted,
    holes: R.holes,
    sections,
    doc,
    total,
    text,
  }
}

export const fields = (card: Card): string[] => {
  const compiled = compileState(card.state)
  return compiled
    .listFields()
    .filter((f) => !f.annotations.hidden)
    .map((f) => {
      const d = drawn(
        f,
        card.fiction.map((x) => x.when),
      )
      const how =
        d.as === "steps"
          ? `steps ${f.enumValues!.map(String).join(" | ")}`
          : d.as === "value"
            ? "value"
            : `${d.as} ${f.min}..${f.max}${d.cuts.length ? `  cuts ${d.cuts.join(" ")}` : ""}`
      return `field ${f.pointer}  ${how}`
    })
}

export const openings = (
  card: Card,
  rows: Rows,
  options?: { readonly preparePure?: (source: string) => PureInvoker },
): string[] =>
  card.greetings.map((_, i) => {
    const v = view(card, rows, { greeting: i, ...options })
    const list = (xs: string[]) => (xs.length ? xs.join(", ") : "-")
    return `greeting ${i}  ${JSON.stringify(v.state)}  bands: ${list(v.bands)}  windows: ${list(v.windows)}`
  })
