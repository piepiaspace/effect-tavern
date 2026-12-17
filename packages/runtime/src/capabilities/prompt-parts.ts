// The parts of a compiled prompt: condition explanations, trace sources, and a hat prepared for the names it fills.
import { signedOnly, wire, type CacheMode, type Message, type Model } from "@effect-tavern/provider/src/call.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { Schema } from "effect"
import { assemble, prepareCard } from "../assembly.ts"
import { activeLore, Card } from "../card.ts"
import { holds, lookup, type Cond, type State as Paths } from "../cond.ts"
import type { DeliverySnapshot } from "../context.ts"
import {
  evaluateHead,
  Hat,
  hatToolName,
  staged,
  type HatEntry,
  type HatNarrateSlot,
  type HeadInput,
  type Msg,
  type Slotted,
} from "../fragment.ts"
import { type CardId, parseResourceId, ResourceId } from "../ids.ts"
import type { Input } from "../journal.ts"
import { Layer, Local, type ResolvedTrace } from "../layer.ts"
import { expand, fill, keepHoles, Names } from "../names.ts"
import { conditionChildren } from "../paths.ts"
import { cond, labels } from "../phrase.ts"
import { request, requestDetailed, type Ask, type Common, type HatSource } from "../request.ts"
import { compileState } from "../state.ts"
import { KnotId, type ProjectedStorybookKnot } from "../storybook.ts"
import type {
  ConditionDetail,
  DeliveryToolTrace,
  MessageTrace,
  OmittedItem,
  SourceRef,
  WireErrorInfo,
  WrapTrace,
} from "../trace.ts"

export const evaluateCondition = (
  c: Cond,
  state: Paths,
  by: (path: string) => string,
  events: readonly string[] = [],
): { expr: string; passed: boolean; details: ConditionDetail[] } => {
  const details: ConditionDetail[] = []
  const markSkipped = (path: string, node: Cond) => {
    const expr = cond(node, by)
    if ("path" in node) {
      details.push({ path: node.path, label: by(node.path), expr, passed: false, actual: undefined, skipped: true })
      return
    }
    if ("event" in node) {
      details.push({ path, label: node.event, expr, passed: false, actual: undefined, skipped: true })
      return
    }
    const children = conditionChildren(path, node)
    if (!children.length) {
      details.push({ path, label: expr, expr, passed: false, actual: undefined, skipped: true })
      return
    }
    for (const [childPath, child] of children) markSkipped(childPath, child)
  }
  const evalNode = (path: string, node: Cond): boolean => {
    const expr = cond(node, by)
    if ("path" in node) {
      const passed = holds(node, state, events)
      details.push({
        path: node.path,
        label: by(node.path),
        expr,
        passed,
        actual: lookup(state, node.path),
      })
      return passed
    }
    if ("event" in node) {
      const passed = events.includes(node.event)
      details.push({
        path,
        label: node.event,
        expr,
        passed,
        actual: passed,
      })
      return passed
    }
    if ("not" in node) {
      return !evalNode(`${path}.not`, node.not)
    }
    if ("all" in node) {
      if (!node.all.length) {
        details.push({ path, label: expr, expr, passed: true, actual: true })
        return true
      }
      let ok = true
      for (let i = 0; i < node.all.length; i++) {
        const childPath = `${path}.all[${i}]`
        if (!ok) {
          markSkipped(childPath, node.all[i])
          continue
        }
        if (!evalNode(childPath, node.all[i])) ok = false
      }
      return ok
    }
    // "any" in node
    if (!node.any.length) {
      details.push({ path, label: expr, expr, passed: false, actual: false })
      return false
    }
    let ok = false
    for (let i = 0; i < node.any.length; i++) {
      const childPath = `${path}.any[${i}]`
      if (ok) {
        markSkipped(childPath, node.any[i])
        continue
      }
      if (evalNode(childPath, node.any[i])) ok = true
    }
    return ok
  }
  const passed = evalNode("when", c)
  return { expr: cond(c, by), passed, details }
}

/** A source without its raw template: what a call log keeps (the body lives in `msgs`). */
export const traceSource = (source: SourceRef): SourceRef => {
  if (source.rawText === undefined) return source
  const compact = { ...source }
  delete compact.rawText
  return compact
}

/** Strip raw template text from traces before persisting to call logs (bodies live in `msgs`). */
export const stripTraceRawText = (traces: readonly MessageTrace[]): MessageTrace[] => {
  return traces.map((tr) => ({
    ...tr,
    ...(tr.source && { source: traceSource(tr.source) }),
    spans: tr.spans.map((sp) => ({ ...sp, source: traceSource(sp.source) })),
  }))
}

export const enrichSourceWhen = (
  src: SourceRef,
  when: Cond | undefined,
  passed: boolean,
  state: Paths,
  by: (path: string) => string,
  events: readonly string[],
): SourceRef => {
  if (!when) return src
  const ev = evaluateCondition(when, state, by, events)
  return {
    ...src,
    when,
    whenText: ev.expr,
    whenResult: passed,
    whenDetails: ev.details,
  }
}

/** A handshake's arguments with every hole in its JSON string values filled (never by substitution into the JSON
 *  text, so a name with a quote or a newline stays a string); text that is not JSON is filled as text.  */
export const expandToolInput = (raw: string, names: Names): string => {
  const deep = (v: unknown): unknown =>
    typeof v === "string"
      ? expand(v, names)
      : Array.isArray(v)
        ? v.map(deep)
        : v !== null && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]))
          : v
  try {
    return JSON.stringify(deep(JSON.parse(raw)))
  } catch {
    return expand(raw, names)
  }
}

export const prepareHat = (
  worn: Hat,
  table: Names,
): {
  hat: Hat
  sources: {
    lead: (HatSource | undefined)[]
    head: (HatSource | undefined)[]
    turn: (HatSource | undefined)[]
    tail: (HatSource | undefined)[]
  }
  omitted: OmittedItem[]
} => {
  const omitted: OmittedItem[] = []
  // under tool delivery `{{tool}}` is the tool's name in every text of the hat, over a Names key of that spelling;
  // under its wrap `{{context}}` stays in the tool's description for request.ts to place the story context
  const toolName = hatToolName(worn)
  const names = toolName ? { ...table, tool: toolName } : table
  const toolField = (field: "description" | "param") => {
    const raw = worn.tool?.[field]
    if (!toolName || raw === undefined || !raw.trim()) return undefined
    const scope = field === "description" ? keepHoles(names, ["context"]) : names
    return expand(raw, scope)
  }
  const description = toolField("description")
  const param = toolField("param")
  const tool = worn.tool && {
    ...(worn.tool.name !== undefined && { name: worn.tool.name }),
    ...(description !== undefined && { description }),
    ...(param !== undefined && { param }),
  }
  const prep = (rows: readonly HatEntry[] = [], stage: "narrate" | "review", slot: HatNarrateSlot) => {
    const kept: HatEntry[] = []
    const sources: (HatSource | undefined)[] = []
    rows.forEach((m, i) => {
      const hasReasoning = (m.role === "assistant" || m.role === "tool") && Boolean(m.reasoning?.trim())
      const rawPreview = [hasReasoning ? m.reasoning : "", m.role === "tool" ? m.toolInput : "", m.text]
        .filter(Boolean)
        .join("\n")
      // A tool handshake is two messages: the call (reasoning) and the result (text), each with its own raw template.
      const src: SourceRef = {
        kind: "hat",
        hatId: worn.id,
        hatName: worn.name,
        hatStage: stage,
        hatSlot: slot,
        hatIndex: i,
        rawText: m.role === "tool" ? m.text : rawPreview,
      }
      const isBlank =
        m.role === "tool"
          ? !m.toolName.trim()
          : !m.text.trim() && !(m.role === "assistant" && Boolean(m.reasoning?.trim()))
      if (isBlank) {
        if (stage === "narrate")
          omitted.push({
            category: "hat",
            id: `${stage}.${slot}[${i}]`,
            label: worn.name,
            reason: "empty_text",
            source: src,
          })
        return
      }
      const expandedText = expand(m.text, names)
      const expandedReasoning = hasReasoning ? expand(m.reasoning!, names) : undefined
      const expandedInput = m.role === "tool" && m.toolInput ? expandToolInput(m.toolInput, names) : undefined
      if (m.role === "tool") {
        kept.push({
          ...m,
          toolName: m.toolName.trim(),
          ...(expandedInput !== undefined && { toolInput: expandedInput }),
          text: expandedText,
          ...(hasReasoning ? { reasoning: expandedReasoning } : { reasoning: undefined }),
        })
      } else {
        kept.push({
          role: m.role,
          text: expandedText,
          ...(hasReasoning && expandedReasoning !== undefined && { reasoning: expandedReasoning }),
        })
      }
      sources.push(m.role === "tool" && hasReasoning ? { ...src, rawReasoning: m.reasoning } : src)
    })
    return { kept, sources }
  }
  const lead = prep(worn.narrate?.lead, "narrate", "lead")
  const head = prep(worn.narrate?.head, "narrate", "head")
  const turn = prep(worn.narrate?.turn, "narrate", "turn")
  const tail = prep(worn.narrate?.tail, "narrate", "tail")
  const review = prep(worn.review?.head, "review", "head")

  return {
    hat: {
      ...worn,
      ...(tool && { tool }),
      narrate: { lead: lead.kept, head: head.kept, turn: turn.kept, tail: tail.kept },
      review: { head: review.kept },
    },
    sources: { lead: lead.sources, head: head.sources, turn: turn.sources, tail: tail.sources },
    omitted,
  }
}

export const sourceForDelivery = (
  cardId: CardId,
  d: Pick<DeliverySnapshot, "resourceId" | "title" | "text" | "source">,
  packNames?: Readonly<Record<string, string>>,
  rawText?: string,
): SourceRef => {
  const parsed = parseResourceId(d.resourceId)
  if (parsed.source === "card") {
    const { entry: entryId, section: sectionId } = parsed
    return {
      kind: "card",
      cardId,
      entryId,
      ...(sectionId && { sectionId }),
      resourceId: d.resourceId,
      label: d.title,
      path: sectionId ? `lore.${entryId}.sections` : `lore.${entryId}`,
      ...(rawText !== undefined && { rawText }),
    }
  }
  const { entry: entryId, section: sectionId, pack: from, item: entry } = parsed
  return {
    kind: "pack",
    from,
    packId: from,
    ...(packNames?.[from] && { packName: packNames[from] }),
    entryId,
    ...(sectionId && { sectionId }),
    resourceId: d.resourceId,
    label: d.title,
    path: sectionId ? `entries.${entry}.sections.${sectionId}` : `entries.${entry}`,
    ...(rawText !== undefined && { rawText }),
  }
}

