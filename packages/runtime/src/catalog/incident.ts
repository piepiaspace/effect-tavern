// Self-diagnosis without the story: a failed call projected to its request shape (no message text, no key), frozen into
// the incident grant when the player opens a free chat on it, and the diagnostics operations that read only what the
// grant froze (`binding: "incident"`: a conversation bound to no incident does not have them). Everything that came from
// outside, the upstream's message and body, passes untrustedForModel on the way in.
import { Effect, Schema } from "effect"
import type { Hat } from "../fragment.ts"
import type { FiledCall } from "../session.ts"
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

const shapeOf = (message: FiledCall["msgs"][number]): { shape: MessageShape; tools: string[] } => {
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
 *  any message, and the upstream's answer masked, defanged and cut (untrusted.ts). A free chat's call has none of a
 *  stage's switches, so its shape names none. */
export const projectRequestShape = (call: FiledCall): RequestShape => {
  const stage = call.phase === "chat" ? undefined : call
  const shapes = call.msgs.map(shapeOf)
  const roleCounts: Record<string, number> = {}
  for (const { shape } of shapes) roleCounts[shape.role] = (roleCounts[shape.role] ?? 0) + 1
  const toolNames = [...new Set([...shapes.flatMap((s) => s.tools), ...(stage?.tool ? [stage.tool.name] : [])])]
  const fault = call.fault
  const upstream: UpstreamError | undefined = fault && {
    code: fault.code,
    ...(fault.status !== undefined && { status: fault.status }),
    ...(fault.requestId !== undefined && { requestId: maskText(fault.requestId) }),
    ...(fault.url !== undefined && { url: maskText(fault.url) }),
    message: untrustedForModel(fault.message, 1024),
    ...(fault.body !== undefined && { body: untrustedForModel(fault.body) }),
    ...(fault.attempts !== undefined && { attempts: fault.attempts }),
  }
  const window = numbers(call.window)
  const usage = numbers(call.usage)
  const wireError: typeof LocalWireError.Type | undefined = stage?.wireError && {
    code: stage.wireError.code,
    message: stage.wireError.message,
    messageIndex: stage.wireError.messageIndex,
    ...(stage.wireError.format && { format: stage.wireError.format }),
  }
  return {
    phase: call.phase,
    ...(call.model !== undefined && { model: call.model }),
    ...(stage?.via && { via: stage.via }),
    ...(stage?.task !== undefined && { task: stage.task }),
    ...(stage?.product !== undefined && { product: stage.product }),
    ...(stage && { agent: stage.agent ?? ("unknown" as const) }),
    ...(stage?.deliver && { deliver: stage.deliver }),
    wrap: Boolean(stage?.wrap),
    ...(stage?.cache && { cache: stage.cache }),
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
const hatFacts = (hat: Hat): HatFacts => ({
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

const hostOf = (url: string): string | undefined => {
  try {
    return new URL(url).host || undefined
  } catch {
    return undefined
  }
}

/** What a grant freezes: the call's shape, and the route and hat it ran under. The failed request's own URL and wire
 *  format (from `call.fault`) take precedence over current settings so edits made after the failure cannot rewrite
 *  history. */
export const freezeIncident = (input: {
  readonly call: FiledCall
  readonly route?: RouteFacts
  readonly hat?: Hat
}): IncidentEvidence => {
  const rawUrl = input.call.fault?.url ?? input.route?.url
  const url = rawUrl ? maskText(rawUrl) : undefined
  const host = (url && hostOf(url)) || (input.route?.host ? maskText(input.route.host) : undefined)
  const format = input.call.fault?.format ?? input.route?.format
  return {
    request: projectRequestShape(input.call),
    ...(input.route && {
      route: {
        ...input.route,
        ...(format !== undefined && { format }),
        ...(host !== undefined && { host }),
        ...(url !== undefined && { url }),
      },
    }),
    ...(input.hat && { hat: hatFacts(input.hat) }),
  }
}

/** The evidence of the incident the conversation is bound to; execute.ts refuses an incident op without one first. */
const frozen = (ctx: OpContext) =>
  ctx.incident
    ? Effect.succeed(ctx.incident.frozenEvidence)
    : Effect.fail(
        new CapabilityError({ capability: "diagnostics", code: "unavailable", message: "no incident is bound here" }),
      )

const { messages: _messages, ...summaryFields } = RequestShape.fields
const IncidentSummary = Schema.Struct({
  ...summaryFields,
  route: Schema.optionalKey(RouteFacts),
  hat: Schema.optionalKey(HatFacts),
})

export const diagnosticsIncidentOp = /* @__PURE__ */ defineOp({
  name: "diagnostics.incident",
  title: "The failed call",
  description:
    'Read the bound incident’s frozen request summary, role, route, hat switches, tools and masked failure details. An `agent` of "unknown" means the call did not record its role, route or hat. Use diagnostics.messages for message structure.',
  input: Schema.Struct({}),
  output: IncidentSummary,
  effects: {},
  tier: "direct",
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
    "Page through the bound incident’s messages in request order. Returns roles, lengths and part kinds without message text.",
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
  binding: "incident",
  run: ({ offset = 0, limit = 200 }, ctx) =>
    Effect.map(frozen(ctx), ({ request }) => ({
      total: request.messages.length,
      offset,
      messages: request.messages.slice(offset, offset + limit).map((m, i) => ({ index: offset + i, ...m })),
    })),
})
