// Self-diagnosis without the story: a failed call projected to its request shape (no message text, no key), frozen into
// the incident grant when the player opens a free chat on it, and the diagnostics operations that read only what the
// grant froze (`binding: "incident"`: a conversation bound to no incident does not have them). Everything that came from
// outside, the upstream's message and body, passes untrustedForModel on the way in.
import { Effect, Schema } from "effect"
import type { Hat } from "../fragment.ts"
import type { Call } from "../session.ts"
import { CapabilityError } from "../capabilities/env.ts"
import {
  HatFacts,
  IncidentEvidence,
  LocalWireError,
  MessageShape,
  RequestShape,
  RouteFacts,
  UpstreamError,
} from "./evidence.ts"
import { defineOp, type OpContext } from "./op.ts"
import { maskText, untrustedForModel } from "./untrusted.ts"

type Part = { readonly type?: unknown; readonly text?: unknown; readonly toolName?: unknown; [k: string]: unknown }

const sizeOf = (v: unknown): number =>
  typeof v === "string" ? v.length : v === undefined ? 0 : JSON.stringify(v).length

const shapeOf = (message: Call["msgs"][number]): { shape: MessageShape; tools: string[] } => {
  const content = (message as { readonly content: unknown }).content
  if (typeof content === "string") return { shape: { role: message.role, chars: content.length }, tools: [] }
  const parts = Array.isArray(content) ? (content as Part[]) : []
  const tools: string[] = []
  let chars = 0
  const kinds = parts.map((p) => {
    const type = typeof p.type === "string" ? p.type : "unknown"
    if (typeof p.text === "string") chars += p.text.length
    if (type === "tool-call" || type === "tool-result") {
      const name = typeof p.toolName === "string" ? p.toolName : "?"
      if (type === "tool-call") tools.push(name)
      chars += sizeOf(type === "tool-call" ? p["input"] : p["output"])
      return `${type}:${name}`
    }
    return type
  })
  const plain = kinds.length === 1 && kinds[0] === "text"
  return { shape: { role: message.role, chars, ...(!plain && { parts: kinds }) }, tools }
}

const numbers = (v: object | undefined): Record<string, number> | undefined => {
  if (!v) return undefined
  const out = Object.fromEntries(
    Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])),
  )
  return Object.keys(out).length ? out : undefined
}

/** A call as its request's shape: who spoke how much, which tools, the switches it ran under, what refused it. No word of
 *  any message, and the upstream's answer masked, defanged and cut (untrusted.ts). */
export const projectRequestShape = (call: Call): RequestShape => {
  const shapes = call.msgs.map(shapeOf)
  const roleCounts: Record<string, number> = {}
  for (const { shape } of shapes) roleCounts[shape.role] = (roleCounts[shape.role] ?? 0) + 1
  const toolNames = [...new Set([...shapes.flatMap((s) => s.tools), ...(call.tool ? [call.tool.name] : [])])]
  const fault = call.fault
  const upstream: UpstreamError | undefined = fault && {
    code: fault.code,
    ...(fault.status !== undefined && { status: fault.status }),
    ...(fault.requestId !== undefined && { requestId: maskText(fault.requestId) }),
    message: untrustedForModel(fault.message, 1024),
    ...(fault.body !== undefined && { body: untrustedForModel(fault.body) }),
    ...(fault.attempts !== undefined && { attempts: fault.attempts }),
  }
  const window = numbers(call.window)
  const usage = numbers(call.usage)
  const wireError: typeof LocalWireError.Type | undefined = call.wireError && {
    code: call.wireError.code,
    message: call.wireError.message,
    messageIndex: call.wireError.messageIndex,
    ...(call.wireError.format && { format: call.wireError.format }),
  }
  return {
    phase: call.phase,
    ...(call.model !== undefined && { model: call.model }),
    ...(call.via && { via: call.via }),
    ...(call.task !== undefined && { task: call.task }),
    ...(call.product !== undefined && { product: call.product }),
    ...(call.deliver && { deliver: call.deliver }),
    wrap: Boolean(call.wrap),
    ...(call.cache && { cache: call.cache }),
    messageCount: shapes.length,
    roleCounts,
    totalChars: shapes.reduce((n, s) => n + s.shape.chars, 0),
    messages: shapes.map((s) => s.shape),
    toolNames,
    ...(window && { window }),
    ...(usage && { usage }),
    ms: call.ms,
    ...(call.at !== undefined && { at: call.at }),
    ...(upstream && { upstream }),
    ...(wireError && { wireError }),
  }
}

/** The hat's switches: what slots it fills, never what it writes in them. */
export const hatFacts = (hat: Hat): HatFacts => ({
  id: hat.id,
  name: hat.name,
  ...(hat.deliver && { deliver: hat.deliver }),
  ...(hat.toolChoice && { toolChoice: hat.toolChoice }),
  ...(hat.wrap !== undefined && { wrap: hat.wrap }),
  ...(hat.tool?.name && { toolName: hat.tool.name }),
  slots: [
    ...Object.entries(hat.narrate ?? {})
      .filter(([, slot]) => slot !== undefined && JSON.stringify(slot) !== "[]")
      .map(([k]) => `narrate.${k}`),
    ...(hat.review?.head ? ["review.head"] : []),
  ],
})

/** What a grant freezes: the call's shape, and the route and hat it ran under (the host reads those off the call's
 *  connection; a host name masked like any other text). */
export const freezeIncident = (input: {
  readonly call: Call
  readonly route?: RouteFacts
  readonly hat?: Hat
}): IncidentEvidence => ({
  request: projectRequestShape(input.call),
  ...(input.route && { route: { ...input.route, ...(input.route.host && { host: maskText(input.route.host) }) } }),
  ...(input.hat && { hat: hatFacts(input.hat) }),
})

/** The evidence of the incident the conversation is bound to; execute.ts refuses an incident op without one first. */
const frozen = (ctx: OpContext) =>
  ctx.incident
    ? Effect.succeed(ctx.incident.frozenEvidence)
    : Effect.fail(
        new CapabilityError({ capability: "diagnostics", code: "unavailable", message: "no incident is bound here" }),
      )

const { messages: _messages, ...summaryFields } = RequestShape.fields
export const IncidentSummary = Schema.Struct({
  ...summaryFields,
  route: Schema.optionalKey(RouteFacts),
  hat: Schema.optionalKey(HatFacts),
})

export const diagnosticsIncidentOp = /* @__PURE__ */ defineOp({
  name: "diagnostics.incident",
  title: "The failed call",
  description:
    "The failed model call this conversation was opened on, as frozen when it was: the stage, the model and route, the hat's switches, how many messages of which roles and their total size, the tools sent, and the upstream's error (status, code, masked message and a 4 KiB excerpt of its body). No story text is included. Read it first; diagnostics.messages lists the messages one by one.",
  input: Schema.Struct({}),
  output: IncidentSummary,
  effects: {},
  tier: "direct",
  group: "diagnostics",
  binding: "incident",
  run: (_input, ctx) =>
    Effect.map(frozen(ctx), ({ request, route, hat }) => {
      const { messages: _messages, ...summary } = request
      return { ...summary, ...(route && { route }), ...(hat && { hat }) }
    }),
})

export const diagnosticsMessagesOp = /* @__PURE__ */ defineOp({
  name: "diagnostics.messages",
  title: "The failed call's messages",
  description:
    "The failed call's messages in order, each as its role, its length in characters, and its parts' kinds when it is more than text (reasoning, tool-call:<name>, tool-result:<name>, image). No message text. Useful for a refused prefill (the last message's role), a missing system message, or a tool sent without its result.",
  input: Schema.Struct({
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Struct({
    total: Schema.Int,
    offset: Schema.Int,
    messages: Schema.Array(Schema.Struct({ index: Schema.Int, ...MessageShape.fields })),
  }),
  effects: {},
  tier: "direct",
  group: "diagnostics",
  binding: "incident",
  run: ({ offset = 0, limit = 200 }, ctx) =>
    Effect.map(frozen(ctx), ({ request }) => ({
      total: request.messages.length,
      offset,
      messages: request.messages.slice(offset, offset + limit).map((m, i) => ({ index: offset + i, ...m })),
    })),
})
