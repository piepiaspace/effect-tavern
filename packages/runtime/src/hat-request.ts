// The Hat's side of a request: its messages in the slots a role's prompt gives them, the delivery tool it asks for, and,
// under its wrap (#220, #221), the whole document moved into that tool's description. request.ts lays a story's stages
// out with it; `roleRequest` a role asked for alone (capabilities/agent.ts).
import type { Message } from "@effect-tavern/provider/src/call.ts"
import {
  NARRATIVE_PARAM_DESCRIPTION,
  NARRATIVE_TOOL,
  NARRATIVE_TOOL_DESCRIPTION,
} from "@effect-tavern/provider/src/deliver.ts"
import type { PromptLayout } from "./agents/instructions.ts"
import type { DocumentMessage } from "./document-builder.ts"
import { hatToolName, hatWraps, type Hat, type HatEntry, type HatNarrateSlot } from "./fragment.ts"
import { hatEntryMessages } from "./hat-messages.ts"
import { expand } from "./names.ts"
import type { ThoughtReader } from "./past-thought.ts"
import { layOut, textMessage, type Materials } from "./prompt-layout.ts"
import type {
  DeliveryToolTrace,
  MessageSubzone,
  MessageTrace,
  MessageZone,
  OmittedItem,
  SourceRef,
  WrapSection,
  WrapTrace,
} from "./trace.ts"

/** Under wrap (#220), the one user message the harness adds when the hat's lead and tail hold none. */
const WRAP = "Read the {{tool}} tool's description, then call it with your reply."
/** A harness constant's source: built in, by its id. */
export const builtIn = (id: string): SourceRef => ({ kind: "harness", builtIn: true, path: `harness.${id}`, label: id })

/** The connection's say (whether past reasoning parts go back, and to which model: a document none is named for shows
 *  them all) and the role's: the hat it wears here, its prompt's order, and what that hat had to leave out. */
export interface Wire extends ThoughtReader {
  hat?: Hat
  layout?: PromptLayout
  omitted?: readonly OmittedItem[]
  hatSources?: {
    lead?: readonly (HatSource | undefined)[]
    head?: readonly (HatSource | undefined)[]
    turn?: readonly (HatSource | undefined)[]
    tail?: readonly (HatSource | undefined)[]
  }
}
/** A hat entry's source; a tool handshake's also carries its call's raw reasoning (the source is its result's). */
export type HatSource = SourceRef & { rawReasoning?: string }

export interface DetailedRequest {
  /** What goes out as `messages[]`: under a hat's wrap, only the outer shell (the hat's lead and tail, then the
   *  WRAP user message when they hold none). */
  messages: Message[]
  traces: MessageTrace[]
  omitted: OmittedItem[]
  /** narrate under tool delivery: the delivery tool as it goes out. */
  tool?: DeliveryToolTrace
  /** narrate under a hat's wrap: the wrapped messages as they would have been sent, with their traces and sections. */
  wrap?: WrapTrace & { messages: Message[] }
}

const hatRawText = (m: HatEntry): string => {
  if (m.role === "assistant" && m.reasoning?.trim()) {
    return m.text ? `${m.reasoning}\n${m.text}` : m.reasoning
  }
  return m.text
}

interface CompiledHatMessage {
  msg: Message
  source: SourceRef
}

interface CompiledHatItem {
  entry: HatEntry
  messages: CompiledHatMessage[]
}

const compileHatSlot = (
  ms: readonly HatEntry[] = [],
  sources: readonly (HatSource | undefined)[] | undefined,
  w: Wire,
  slot: HatNarrateSlot,
  omitted: OmittedItem[],
): CompiledHatItem[] => {
  const kept: CompiledHatItem[] = []
  ms.forEach((m, i) => {
    const origIndex = sources?.[i]?.hatIndex ?? i
    const { rawReasoning, ...baseSource }: HatSource = sources?.[i] ?? {
      kind: "hat",
      ...(w.hat && { hatId: w.hat.id, hatName: w.hat.name }),
      hatStage: "narrate",
      hatSlot: slot,
      hatIndex: origIndex,
      rawText: hatRawText(m),
    }
    const messages = hatEntryMessages(m, slot, origIndex)
    if (!messages.length) {
      omitted.push({
        category: "hat",
        id: `narrate.${slot}[${origIndex}]`,
        ...(w.hat?.name && { label: w.hat.name }),
        reason: "empty_text",
        source: baseSource,
      })
      return
    }
    // a tool handshake is its call (its source the call's reasoning) and its result (the entry's text)
    const sourced =
      m.role === "tool"
        ? [
            { ...baseSource, rawText: m.reasoning?.trim() ? (rawReasoning ?? m.reasoning) : undefined },
            { ...baseSource, rawText: baseSource.rawText ?? m.text },
          ]
        : [baseSource]
    kept.push({ entry: m, messages: messages.map((msg, k) => ({ msg, source: sourced[k] ?? baseSource })) })
  })
  return kept
}

// ───────── The delivery tool and the wrap (#220, #221) ─────────
const CONTEXT_HOLE = /\{\{\s*context\s*\}\}/
const hatField = (hat: Hat, path: string): SourceRef => ({
  kind: "hat",
  hatId: hat.id,
  hatName: hat.name,
  path,
  label: path,
})
interface ToolDraft {
  name: string
  template: string // the description's own wording: `{{tool}}` filled, `{{context}}` kept (only under wrap)
  param: string
  sources: DeliveryToolTrace["sources"]
}
/** The tool in force: each field the hat's own when non-blank, else the provider's built-in default. A hat's description
 *  holding `{{context}}` outside wrap does not go out (names.ts, #170): the default stands and the dropped one is
 *  listed. */
const deliveryTool = (hat: Hat, wraps: boolean, omitted: OmittedItem[]): ToolDraft => {
  const name = hatToolName(hat) ?? NARRATIVE_TOOL
  const pick = (field: "description" | "param", fallback: string) => {
    const own = hat.tool?.[field]
    const source = hatField(hat, `tool.${field}`)
    if (own?.trim()) {
      const text = expand(own, { tool: name })
      if (field !== "description" || wraps || !CONTEXT_HOLE.test(text)) return { text, source }
      omitted.push({
        category: "hat",
        id: `tool.${field}`,
        label: hat.name,
        reason: "invalid",
        missingHoles: ["context"],
        detail: "{{context}} is filled only when the hat wraps the story context into its delivery tool",
        preview: own,
        source: { ...source, rawText: own },
      })
    }
    return { text: fallback, source: builtIn(field === "description" ? "deliver.tool" : "deliver.param") }
  }
  const description = pick("description", NARRATIVE_TOOL_DESCRIPTION)
  const param = pick("param", NARRATIVE_PARAM_DESCRIPTION)
  return {
    name,
    template: description.text,
    param: param.text,
    sources: {
      name: hat.tool?.name?.trim()
        ? hatField(hat, "tool.name")
        : { kind: "harness", builtIn: true, path: "tool.name", label: NARRATIVE_TOOL },
      description: description.source,
      param: param.source,
    },
  }
}
const finalTool = (t: ToolDraft, description: string): DeliveryToolTrace => ({
  name: t.name,
  description,
  param: t.param,
  sources: t.sources,
})

/** A wrapped message as one section's attributes and body, text only: a hat's tool handshake is its call (the
 *  arguments as JSON) or its result; reasoning never goes (`dropped`). No body: nothing a text form can carry. */
const sectionOf = (m: Message): { attrs: string; body?: string; dropped: boolean } => {
  if (typeof m.content === "string") return { attrs: `role="${m.role}"`, body: m.content, dropped: false }
  const parts = m.content as readonly { type: string; [k: string]: unknown }[]
  const dropped = parts.some((p) => p.type === "reasoning" && typeof p.text === "string" && p.text.trim() !== "")
  const call = parts.find((p) => p.type === "tool-call")
  if (call)
    return {
      attrs: `role="${m.role}" tool_call="${String(call.toolName)}"`,
      body: JSON.stringify(call.input ?? {}),
      dropped,
    }
  const result = parts.find((p) => p.type === "tool-result")
  if (result) {
    const out = result.output as { value?: unknown } | undefined
    return {
      attrs: `role="${m.role}" tool_result="${String(result.toolName)}"`,
      body: typeof out?.value === "string" ? out.value : (JSON.stringify(out?.value) ?? ""),
      dropped,
    }
  }
  const texts = parts.filter((p) => p.type === "text").map((p) => String(p.text))
  return { attrs: `role="${m.role}"`, ...(texts.length > 0 && { body: texts.join("") }), dropped }
}

/** A section's body with every `<message` and `</message` tag in it begun by a look-alike bracket, so text a card, a pack
 *  or a turn carries cannot close its section or open another; it still reads as written, and is as long. */
const sealed = (body: string): string => body.replace(/<(\/?message)(?![\w-])/gi, "‹$1")

/** The narrate document under the hat's wrap: the hat's lead and tail stay the messages, in order; every other
 *  message goes into the delivery tool's description, one `<message role="…">` section each, in document order. */
const wrapNarrate = (
  messages: readonly Message[],
  traces: readonly MessageTrace[],
  omitted: OmittedItem[],
  draft: ToolDraft,
): DetailedRequest => {
  const outer: Message[] = []
  const outerTraces: MessageTrace[] = []
  const inner: Message[] = []
  const innerTraces: MessageTrace[] = []
  for (const tr of traces) {
    const m = messages[tr.index]
    if (tr.subzone === "hat-lead" || tr.subzone === "hat-tail") {
      outerTraces.push({ ...tr, index: outer.length })
      outer.push(m)
    } else {
      innerTraces.push({ ...tr, index: inner.length })
      inner.push(m)
    }
  }
  if (!outer.some((m) => m.role === "user")) {
    const text = expand(WRAP, { tool: draft.name })
    const source = builtIn("narrate.wrap")
    outerTraces.push({
      index: outer.length,
      zone: "tail",
      subzone: "wrap",
      role: "user",
      contentKind: "text",
      chars: text.length,
      source,
      spans: [{ start: 0, end: text.length, kind: "wrap", source }],
    })
    outer.push({ role: "user", content: text })
  }
  // the sections, then their place in the description
  let ctx = ""
  const sections: WrapSection[] = []
  innerTraces.forEach((tr, i) => {
    const { attrs, body, dropped } = sectionOf(inner[tr.index])
    const src = tr.source
    if (dropped && src?.kind === "hat")
      omitted.push({
        category: "hat",
        id: `narrate.${src.hatSlot ?? "head"}[${src.hatIndex ?? 0}]`,
        ...(src.hatName && { label: src.hatName }),
        reason: "not_wrapped",
        detail:
          body === undefined
            ? "it holds only reasoning, which the tool description's text cannot carry: the message is not wrapped"
            : "its reasoning cannot be carried in the tool description's text: only its text is wrapped",
        source: src,
      })
    if (body === undefined) return
    if (ctx) ctx += "\n\n"
    const start = ctx.length
    ctx += `<message ${attrs}>\n`
    const bodyStart = ctx.length
    ctx += `${sealed(body)}\n</message>`
    sections.push({ trace: i, start, end: ctx.length, body: { start: bodyStart, end: bodyStart + body.length } })
  })
  const tpl = draft.template
  // the context stands once, at the first hole; a further `{{context}}` is taken out, never sent as a literal
  const hole = CONTEXT_HOLE.exec(tpl)
  const after = hole ? tpl.slice(hole.index + hole[0].length).replace(new RegExp(CONTEXT_HOLE.source, "g"), "") : ""
  const [description, at] = hole
    ? [tpl.slice(0, hole.index) + ctx + after, hole.index]
    : tpl.trim()
      ? [`${tpl}\n\n${ctx}`, tpl.length + 2]
      : [ctx, 0]
  return {
    messages: outer,
    traces: outerTraces,
    omitted,
    tool: finalTool(draft, description),
    wrap: {
      messages: inner,
      traces: innerTraces,
      sections: sections.map((s) => ({
        ...s,
        start: s.start + at,
        end: s.end + at,
        body: { start: s.body.start + at, end: s.body.end + at },
      })),
      context: { start: at, end: at + ctx.length },
    },
  }
}

const hatMessage = (zone: MessageZone, subzone: MessageSubzone, { msg, source }: CompiledHatMessage): DocumentMessage =>
  typeof msg.content === "string"
    ? textMessage(
        { role: msg.role, content: msg.content } as Message & { content: string },
        zone,
        subzone,
        source,
        "hat",
      )
    : { message: msg, zone, subzone, source, wholeMessage: true }

export const reviewHead = (w: Wire) => () =>
  (w.hat?.review?.head ?? []).flatMap((entry, index) => {
    const source: SourceRef = {
      kind: "hat",
      hatId: w.hat?.id,
      hatName: w.hat?.name,
      hatStage: "review",
      hatSlot: "head",
      hatIndex: index,
      rawText: hatRawText(entry),
    }
    return hatEntryMessages(entry, "head", index).map((msg) => hatMessage("head", "hat-head", { msg, source }))
  })

/** What a worn hat puts in the slots around the prose. */
export const narrateHat = (w: Wire, omitted: OmittedItem[]): Materials => {
  const slot = (name: HatNarrateSlot, zone: MessageZone, subzone: MessageSubzone) => () =>
    compileHatSlot(w.hat?.narrate?.[name], w.hatSources?.[name], w, name, omitted).flatMap((item) =>
      item.messages.map((m) => hatMessage(zone, subzone, m)),
    )
  return {
    "hat.lead": slot("lead", "head", "hat-lead"),
    "hat.head": slot("head", "head", "hat-head"),
    "hat.turn": slot("turn", "input", "hat-turn"),
    "hat.tail": slot("tail", "tail", "hat-tail"),
  }
}

/** A document for prose, laid out and then handed over as its hat delivers it: as it stands, or beside (under a wrap,
 *  inside) the delivery tool. */
export const laidUnderHat = (
  layout: PromptLayout,
  materials: Materials,
  hat: Hat | undefined,
  omitted: OmittedItem[],
): DetailedRequest => {
  const wraps = hatWraps(hat)
  const tool = hat?.deliver === "tool" ? deliveryTool(hat, wraps, omitted) : undefined
  const { messages, traces } = layOut(layout, materials)
  if (!tool) return { messages, traces, omitted }
  if (!wraps) return { messages, traces, omitted, tool: finalTool(tool, tool.template) }
  return wrapNarrate(messages, traces, omitted, tool)
}

/** A role's document over material its caller words itself (capabilities/agent.ts), under the hat it wears. `prose`: the
 *  answer is prose, so the hat also says how it is delivered. */
export const roleRequest = (
  layout: PromptLayout,
  materials: (omitted: OmittedItem[]) => Materials,
  w: Wire,
  prose: boolean,
): DetailedRequest => {
  const omitted: OmittedItem[] = [...(w.omitted ?? [])]
  const all: Materials = {
    ...narrateHat(w, omitted),
    "hat.review.head": reviewHead(w),
    delivery: (text) =>
      prose && text
        ? [textMessage({ role: "system", content: text }, "head", "lead", builtIn("narrate.deliver"), "lead")]
        : [],
    ...materials(omitted),
  }
  if (prose) return laidUnderHat(layout, all, w.hat, omitted)
  const { messages, traces } = layOut(layout, all)
  return { messages, traces, omitted }
}
