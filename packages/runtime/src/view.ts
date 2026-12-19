import type { Message } from "@effect-tavern/provider/src/call.ts"
import { zoneOf } from "@effect-tavern/provider/src/cache.ts"
import { Effect, type JsonPatch, type Schema } from "effect"
import { activeLore, drawn, type Card } from "./card.ts"
import { holds, lookup, type Cond } from "./cond.ts"
import { compileLookupWith, lookupDocument } from "./capabilities/lookup.ts"
import { transcriptOf } from "./capabilities/transcript.ts"
import { contextLookup, latest, resourcesAt } from "./context.ts"
import { openTurn } from "./context-engine/pre-turn.ts"
import { utf8Bytes } from "./context-engine/evidence.ts"
import {
  RECORD_STATE_SNAPSHOT_MAX_BYTES,
  shouldUseLookupCodeMode,
  shouldUseRecordCodeMode,
} from "./context-engine/shared.ts"
import { floorAt } from "./derived.ts"
import { head, staged, standingAt, type Hat, type HeadInput } from "./fragment.ts"
import { entryResourceId, ResourceId } from "./ids.ts"
import { resolveWithTrace, type Rows } from "./layer.ts"
import { makeLore, namedLore } from "./lore.ts"
import { expand, fill } from "./names.ts"
import { conditionChildren, unlockPath, unlocks, whenPaths } from "./paths.ts"
import { cond, labels } from "./phrase.ts"
import { guideOf, marked, mergeTargets, scan, selectTargets } from "./polish.ts"
import { prepareHat } from "./capabilities/prompt-parts.ts"
import { previewNarrate, staticGreetingTurn } from "./preview.ts"
import { prepareCard } from "./assembly.ts"
import type { RequestReading } from "./budget.ts"
import { inputTotal } from "./composition.ts"
import { recordAsk, requestDetailed, type Ask } from "./request.ts"
import type { Phase } from "./session.ts"
import { applyPatch, cardLogicSource, compileState, fieldMeta, type CompiledState } from "./state.ts"
import { compileCardLogic, type PureInvoker } from "./state-check.ts"
import { storybookConds } from "./storybook.ts"
import { tokens } from "./tokens.ts"
import type { OmittedItem } from "./trace.ts"

/** The stages whose document a card view prints: every phase but the off-stage "direct" route (motifs, dreams). */
export const viewStages = ["lookup", "narrate", "polish", "record"] as const satisfies readonly Phase[]
export type ViewStage = (typeof viewStages)[number]

export interface Options {
  stage?: ViewStage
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
  /** narrate: the request's reading as its one preparation made it (budget.ts `RequestReading`). */
  reading?: RequestReading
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
 *  the player's, the pinned entry invoked, as Code Mode, a tavern having a sandbox. None when it asks no model. */
const lookupView = (
  card: Card,
  rows: Rows,
  o: Options,
  names: Parameters<typeof staticGreetingTurn>[1],
  pin: ResourceId | undefined,
  state: Schema.Json,
  events: readonly string[],
) => {
  const opening = o.greeting === undefined ? {} : staticGreetingTurn(card, names, o.greeting)
  const note = [opening.note, o.note].filter((x) => x?.trim()).join("\n\n")
  const compiled = compileLookupWith(
    {
      card,
      rows,
      turns: opening.turn ? [transcriptOf(opening.turn)] : [],
      state,
      events,
      input: { text: o.input ?? "", ...(note && { note }), ...(pin && { invoke: [pin] }) },
    },
    () => undefined,
    o.preparePure,
  )
  const read = Effect.runSync(Effect.result(compiled))
  if (read._tag === "Failure") throw new Error(read.failure.message)
  const document = lookupDocument(read.success, shouldUseLookupCodeMode({ model: {}, hasSandbox: true }))
  return document?.({ format: "openai-compatible", model: "", prefill: true })
}

/** The narrate request the turn after this opening sends, as a preview makes it (preview.ts `previewNarrate`, the
 *  turn's own preparation, capabilities/narrate-request.ts): the greeting as its history, the state as set, the pinned
 *  entry invoked, the hat worn; no budget, no connection but a prefill-taking one. */
const narrateView = (card: Card, rows: Rows, o: Options, fields: Record<string, Schema.Json>) =>
  previewNarrate({
    facet: "card",
    card: o.preparePure ? prepareCard(card, 0, undefined, { preparePure: o.preparePure }) : card,
    rows,
    greetingIndex: o.greeting ?? null,
    fields,
    events: o.events ?? [],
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
  const at = staged(R, context)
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

  const inputText = o.input ?? ""
  const proseText = o.prose ?? ""
  const polishTargets =
    stage === "polish" && proseText ? selectTargets(mergeTargets(proseText, scan(proseText, R.lexicon, 0))) : []
  const recordCode = shouldUseRecordCodeMode({
    compiledState: compiled,
    compiledLogic: logic,
    model: {},
    hasSandbox: true,
  })
  const fullStateJson = compiled.isEmpty ? undefined : JSON.stringify(s)
  const recordStateInline =
    fullStateJson === undefined
      ? undefined
      : !recordCode || utf8Bytes(fullStateJson) <= RECORD_STATE_SNAPSHOT_MAX_BYTES
        ? fullStateJson
        : undefined
  const ask: Ask | undefined =
    stage === "lookup" || stage === "narrate"
      ? undefined
      : stage === "polish"
        ? {
            stage,
            guide: guideOf(polishTargets),
            prose: polishTargets.length ? marked(proseText, polishTargets) : proseText,
          }
        : stage === "record"
          ? recordAsk({
              state: recordStateInline,
              schema: compiled.isEmpty ? undefined : expand(compiled.tsSignature, R.names),
              prose: proseText,
              codeMode: recordCode,
            })
          : undefined
  const worn = o.hat && prepareHat(o.hat, R.names)
  const detailed =
    ask &&
    requestDetailed(
      {
        frame: at.frame,
        hasPlayerCharacter: card.hasPlayerCharacter,
        tail: at.tail,
        input: { text: inputText, ...(o.note !== undefined ? { note: expand(o.note, R.names) } : {}) },
      },
      ask,
      worn ? { hat: worn.hat, hatSources: worn.sources } : {},
    )
  // narrate's and lookup's documents are the ones the turn after this opening sends, through the turn's own paths;
  // lookup's none when that turn asks no model (nothing it may recall)
  const fields = Object.fromEntries(Object.entries(o.state ?? {}).map(([p, raw]) => [p, coerce(compiled, s, p, raw)]))
  const narrated = stage === "narrate" ? narrateView(card, rows, o, fields) : undefined
  const doc = narrated
    ? [...narrated.messages]
    : detailed
      ? detailed.messages
      : (lookupView(card, rows, o, R.names, pin, s, events) ?? [])
  const tool = narrated ? narrated.connection.tool : detailed?.tool
  const wrapped = narrated ? narrated.wrap?.sections.length : detailed?.wrap?.sections.length
  const total = narrated
    ? inputTotal(narrated.reading.input)
    : tokens([...doc.map(textOf), tool?.description ?? "", tool?.param ?? ""].join("\n"))
  const parts = narrated && narrated.reading.input
  const cut = narrated?.reading.window.cut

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
      ? `\n── ${stage} document: ${doc.length} messages, ~${total} tokens${parts ? ` (head ${parts.head}, history ${parts.history}, turn ${parts.turn}, tail ${parts.tail}, tool ${parts.tool})` : ""} ──${cut ? `\nrecent transcript ~${cut.tokens} tokens${cut.outside ? `, ${cut.outside} earlier turns not sent` : ""}` : ""}`
      : `\n── ${stage} document: none, the turn asks no model (nothing it may recall) ──`,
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
    ...(narrated && { reading: narrated.reading }),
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

export const openings = (card: Card, rows: Rows): string[] =>
  card.greetings.map((_, i) => {
    const v = view(card, rows, { greeting: i })
    const list = (xs: string[]) => (xs.length ? xs.join(", ") : "-")
    return `greeting ${i}  ${JSON.stringify(v.state)}  bands: ${list(v.bands)}  windows: ${list(v.windows)}`
  })
