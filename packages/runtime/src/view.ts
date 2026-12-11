import type { Message } from "@effect-tavern/provider"
import type { JsonPatch, Schema } from "effect"
import { activeLore, drawn, type Card } from "./card.ts"
import { holds, lookup, type Cond } from "./cond.ts"
import { catalogBlock, contextLookup, freeze, latest, resourcesAt, turnDeliveries } from "./context.ts"
import { utf8Bytes } from "./context-engine/evidence.ts"
import {
  RECORD_STATE_SNAPSHOT_MAX_BYTES,
  shouldUseDirectCodeMode,
  shouldUseRecordCodeMode,
} from "./context-engine/shared.ts"
import { floorAt } from "./derived.ts"
import { head, staged, standingAt, type Hat, type HeadInput } from "./fragment.ts"
import { entryResourceId } from "./ids.ts"
import { resolveWithTrace, type Rows } from "./layer.ts"
import { makeLore, namedLore } from "./lore.ts"
import { withLoreOffers } from "./lore-delivery.ts"
import { expand, fill, lines } from "./names.ts"
import { conditionChildren, unlockPath, unlocks, whenPaths } from "./paths.ts"
import { cond, labels } from "./phrase.ts"
import { guideOf, marked, mergeTargets, scan, selectTargets } from "./polish.ts"
import { prepareHat } from "./preview.ts"
import { directAsk, lookupAsk, recordAsk, requestDetailed, turnDirection, type Ask } from "./request.ts"
import type { Phase } from "./session.ts"
import { applyPatch, cardLogicSource, compileState, fieldLabel, getAtPointer, type CompiledState } from "./state.ts"
import { compileCardLogic, type PureInvoker } from "./state-check.ts"
import { tokens } from "./tokens.ts"
import type { OmittedItem } from "./trace.ts"

export interface Options {
  stage?: Phase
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

/** `--state /path=value` pairs as RFC 6902 JsonPatch operations coerced by CompiledState. */
export const overrides = (
  compiled: CompiledState,
  base: Schema.Json,
  state: Record<string, string> | undefined,
): JsonPatch.JsonPatch => {
  const ops: JsonPatch.JsonPatchOperation[] = []
  let cur = base
  for (const [path, raw] of Object.entries(state ?? {})) {
    const node = compiled.resolvePointer(path)
    const coerced: Schema.Json =
      node?.kind === "boolean"
        ? raw === "true"
          ? true
          : raw === "false"
            ? false
            : raw
        : node?.kind === "integer" || node?.kind === "number"
          ? Number(raw)
          : raw
    const patch = compiled.setAtPointer(cur, path, coerced)
    cur = applyPatch(cur, patch)
    ops.push(...patch)
  }
  return ops
}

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

  const metaOf = (st: Schema.Json) => {
    const out: Record<string, { label: string; band?: string; bandLabel?: string }> = {}
    for (const f of compiled.listFields()) {
      if (!f.annotations.bands?.length) continue
      const band = compiled.bandOf(f.pointer, getAtPointer(st, f.pointer))
      out[f.pointer] = {
        label: fieldLabel(f),
        ...(band ? { band: band.id, bandLabel: band.label } : {}),
      }
    }
    return out
  }
  const scope = (st: Schema.Json) => ({
    state: st,
    derived: logic?.hasDerive ? logic.derive(st) : {},
    meta: metaOf(st),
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
  const pin = o.pin?.includes(":") ? o.pin : o.pin ? `card:${o.pin}` : undefined
  const pinned = resources.find((r) => r.resourceId === pin)
  if (pin && !pinned?.access.player) throw new Error(`pin ${o.pin}: entry is not available to the player`)
  const initial = turnDeliveries(resources, pinned ? [pinned] : [])
  const frozen = latest(initial.map((r) => freeze(r)))
  const lookupContext = contextLookup(resources, frozen)
  const readable = new Set(lookupContext.readable().map((r) => r.resourceId))

  const before = initial.flatMap((r) => r.disclosures)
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

  const sent = latest(withLoreOffers(frozen, [], L.entries, offered))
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
  ]
  const constant = (c: Cond) => ("all" in c && !c.all.length) || ("any" in c && !c.any.length)
  const loreGates = activeLore(card).flatMap((e) => [
    ...unlocks(e).flatMap((c, i) => (constant(c) ? [] : explain(unlockPath(e, i), c))),
    ...(constant(e.offer) ? [] : explain(`lore.${e.id}.offer`, e.offer, events, offerState)),
  ])

  const visibleStateText = compiled.isEmpty ? undefined : JSON.stringify(compiled.visibleState(s))
  const inputText = o.input ?? ""
  const proseText = o.prose ?? ""
  const polishTargets =
    stage === "polish" && proseText ? selectTargets(mergeTargets(proseText, scan(proseText, R.lexicon, 0))) : []
  const lookupCatalog = lookupContext.catalog(expand(inputText || o.note || "", R.names))
  const directCode = shouldUseDirectCodeMode({
    card,
    needDirect: stage === "direct" || Boolean(card.director),
    catalog: lookupCatalog,
    hasReadableSections: lookupContext.hasReadableSections(),
    model: {},
    hasSandbox: true,
  })
  const recordCode = shouldUseRecordCodeMode({
    compiledState: compiled,
    compiledLogic: logic,
    card,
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
  const ask: Ask =
    stage === "direct"
      ? directAsk({
          codeMode: directCode,
          history: proseText ? [{ input: inputText, prose: proseText }] : [],
          playbook: typeof card.director === "object" ? expand(card.director.playbook, R.names) : undefined,
          rules: lines(card.guard, R.names),
          state: compiled.visibleState(s),
          derived: logic?.hasDerive ? logic.derive(s) : {},
          recalled: sent.map((d) => d.text),
        })
      : stage === "lookup"
        ? lookupAsk({
            context: frozen.map(lookupContext.told),
            state: visibleStateText,
            ...(card.director && {
              history: g?.text ? [{ input: "", prose: expand(g.text, R.names) }] : undefined,
              playbook: typeof card.director === "object" ? expand(card.director.playbook, R.names) : undefined,
              rules: lines(card.guard, R.names),
              hasDirector: true,
            }),
            codeMode: directCode,
            catalog: catalogBlock(lookupCatalog),
          })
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
                direction: turnDirection(undefined, o.note && expand(o.note, R.names)),
                prose: proseText,
                codeMode: recordCode,
              })
            : {
                stage,
                fiction: head(fiction, { state: context }),
                history: [],
                summarized: false,
                told: sent,
                state: visibleStateText,
                direction: turnDirection(undefined, o.note && expand(o.note, R.names)),
              }
  const worn = o.hat && prepareHat(o.hat, R.names)
  const detailed = requestDetailed(
    {
      frame: at.frame,
      hasPlayerCharacter: card.hasPlayerCharacter,
      tail: at.tail,
      input: { text: inputText, ...(o.note !== undefined ? { note: o.note } : {}) },
    },
    ask,
    worn ? { hat: worn.hat, hatSources: worn.sources } : {},
  )
  const doc = detailed.messages
  const tool = detailed.tool
  const total = tokens([...doc.map(textOf), tool?.description ?? "", tool?.param ?? ""].join("\n"))

  const readsLore = "context" in ask || "told" in ask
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
    `\n── ${stage} document: ${doc.length} messages, ~${total} tokens ──`,
    ...doc.map(
      (m, i) =>
        `[${i}] ${m.role}${m.providerOptions?.anthropic?.cacheControl ? " [cache breakpoint]" : ""}\n${textOf(m)}`,
    ),
    ...(tool
      ? [
          `\n── delivery tool ${tool.name}${detailed.wrap ? `, wrapping ${detailed.wrap.sections.length} messages (prefix cache off)` : ""} ──`,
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

export const openings = (card: Card, rows: Rows): string[] =>
  card.greetings.map((_, i) => {
    const v = view(card, rows, { greeting: i })
    const list = (xs: string[]) => (xs.length ? xs.join(", ") : "-")
    return `greeting ${i}  ${JSON.stringify(v.state)}  bands: ${list(v.bands)}  windows: ${list(v.windows)}`
  })
