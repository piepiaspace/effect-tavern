// Material laid out by a role's declared parts (agents/instructions.ts): the one place a request's order is decided. A
// compiler hands in what it has under the names of its slots; the parts say where each goes, and the zones and cache marks
// follow from where it landed.
import { zoned } from "@effect-tavern/provider/src/cache.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { PromptLayout } from "./agents/instructions.ts"
import { DocumentBuilder, type DocumentMessage } from "./document-builder.ts"
import { Rejected } from "./rejected.ts"
import type { MessageSubzone, MessageZone, SourceRef, Span } from "./trace.ts"

/** What a compiler puts in each slot, given the text the role's own part holds for it. */
export type Materials = Readonly<Record<string, (text?: string) => readonly DocumentMessage[]>>

/** One text message, its whole length attributed to `source`. */
export const textMessage = (
  message: Message & { readonly content: string },
  zone: MessageZone,
  subzone: MessageSubzone,
  source: SourceRef,
  kind: Span["kind"],
): DocumentMessage => {
  const end = message.content.length
  return {
    message,
    zone,
    subzone,
    source,
    spans: end ? [{ start: 0, end, kind, source }] : [],
    ...(!end && { wholeMessage: true }),
  }
}

/** Head and history are prefixes later requests share. Material placed after something else no longer is one. */
const zoneAfter = (zone: MessageZone, before: MessageZone): MessageZone => {
  if (zone === "head" ? before === "head" : zone !== "history" || before === "head" || before === "history") return zone
  return before === "history" ? "turn" : before
}

/** Neighbouring pieces of the player's side go as one message, as one voice speaks them. */
const joined = (a: DocumentMessage, b: DocumentMessage): DocumentMessage | undefined => {
  const [left, right] = [a.message.content, b.message.content]
  if (a.message.role !== "user" || b.message.role !== "user" || a.subzone !== "input" || b.subzone !== "input")
    return undefined
  if (typeof left !== "string" || typeof right !== "string") return undefined
  const at = left.length + 2
  return {
    ...b,
    message: { role: "user", content: `${left}\n\n${right}` },
    spans: [...(a.spans ?? []), ...(b.spans ?? []).map((s) => ({ ...s, start: s.start + at, end: s.end + at }))],
  }
}

export const layOut = (layout: PromptLayout, materials: Materials): DocumentBuilder => {
  const laid: DocumentMessage[] = []
  const place = (piece: DocumentMessage) => {
    const last = laid.at(-1)
    const one = last && joined(last, piece)
    if (one) laid[laid.length - 1] = { ...one, zone: last.zone }
    else laid.push({ ...piece, zone: zoneAfter(piece.zone, last?.zone ?? "head") })
  }
  for (const part of layout) {
    if (part.kind === "text") {
      place(textMessage({ role: "system", content: part.text }, "head", "lead", part.source, "lead"))
      continue
    }
    if (!Object.hasOwn(materials, part.slot))
      throw new Rejected({ message: `This work has no "${part.slot}" to put in its prompt` })
    for (const piece of materials[part.slot](part.text)) place(piece)
  }
  const closes = {
    static: laid.findLastIndex((m) => m.zone === "head"),
    prefix: laid.findLastIndex((m) => m.zone === "history"),
  }
  const builder = new DocumentBuilder()
  laid.forEach((m, i) => {
    const mark = i === closes.prefix ? "prefix" : i === closes.static ? "static" : undefined
    builder.add(mark ? { ...m, message: zoned(m.message, mark) } : m)
  })
  return builder
}

export const runtimeSource = (label: string, rawText?: string): SourceRef => ({ kind: "runtime", label, rawText })
/** Read-only reference of an off-stage request, or none. */
export const referred = (label: string, blocks: readonly string[]): DocumentMessage[] => {
  const text = blocks.join("\n\n")
  return text
    ? [textMessage({ role: "system", content: text }, "turn", "context", runtimeSource(label, text), "turn")]
    : []
}
/** The player's side of an off-stage request: material and task, one message when they stand together. */
export const asked = (label: string, ...blocks: readonly (string | undefined)[]): DocumentMessage[] => {
  const text = blocks.filter(Boolean).join("\n\n")
  return text
    ? [textMessage({ role: "user", content: text }, "input", "input", runtimeSource(label, text), "input")]
    : []
}
