// Read-only conversation search and window reading (`conversation.search`, `conversation.read`): lets Tavern Author
// verify details from other free chats (default `scope: "workspace"`, excluding the current chat) or from earlier
// settled turns on the current chat's active branch (`scope: "self"`). Never reads stories (`kind = "story"`), never
// leaks abandoned retry/edit sibling branches, never includes private reasoning, raw tool JSON, or attachment bodies,
// and strictly caps every serialized JSON output at <= 12 KiB so tool results stay inline without CAS spill.
import { Effect, Schema } from "effect"
import { CapabilityError } from "../capabilities/env.ts"
import { jsonBytes, truncateUtf8, utf8Bytes } from "../context-engine/evidence.ts"
import { NodeId, StoryId } from "../ids.ts"
import {
  defineOp,
  type ConversationReadRaw,
  type ConversationSearchHitRaw,
  type ConversationSearchScopePort,
  type ConversationTurnRaw,
  type OpContext,
} from "./op.ts"

/** Strict serialized JSON byte ceiling (< 16 KiB `INLINE_TOOL_RESULT_BYTES`), leaving headroom for envelope metadata. */
export const MAX_CONVERSATION_OUTPUT_BYTES = 12 * 1024
export const DEFAULT_CONVERSATION_SEARCH_LIMIT = 8
export const MAX_CONVERSATION_SEARCH_LIMIT = 20
export const DEFAULT_CONVERSATION_READ_RADIUS = 2
export const MAX_CONVERSATION_READ_RADIUS = 10

const MAX_TITLE_BYTES = 160
const MAX_SNIPPET_BYTES = 600
const MIN_TRUNCATED_NEIGHBOR_BYTES = 512

const ConversationScope = Schema.Union([
  Schema.Literals(["workspace", "self"]),
  Schema.Struct({ conversation: StoryId }),
])

const ConversationSearchHit = Schema.Struct({
  conversation: StoryId,
  title: Schema.NullOr(Schema.String),
  node: NodeId,
  turn: Schema.Natural,
  role: Schema.Literals(["user", "assistant"]),
  snippet: Schema.String,
})
type ConversationSearchHitType = typeof ConversationSearchHit.Type

const ConversationSearchOutput = Schema.Struct({
  hits: Schema.Array(ConversationSearchHit),
  hasMore: Schema.Boolean,
  truncated: Schema.Boolean,
})

const ConversationSegment = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
})

const ConversationTurn = Schema.Struct({
  node: NodeId,
  turn: Schema.Natural,
  user: Schema.String,
  assistant: Schema.String,
  messages: Schema.optionalKey(Schema.Array(ConversationSegment)),
  truncated: Schema.optionalKey(Schema.Literal(true)),
})
type ConversationTurnType = typeof ConversationTurn.Type

const ConversationReadOutput = Schema.Struct({
  conversation: StoryId,
  title: Schema.NullOr(Schema.String),
  around: NodeId,
  turns: Schema.Array(ConversationTurn),
  truncated: Schema.Boolean,
})

const failed = (code: "rejected" | "unavailable", message: string) =>
  new CapabilityError({ capability: "conversation", code, message })

const portOf = (op: string, { ports }: OpContext) =>
  ports.conversations
    ? Effect.succeed(ports.conversations)
    : Effect.fail(failed("unavailable", `${op}: this host lends no conversation history`))

const boundTitle = (title: string | null): { readonly title: string | null; readonly truncated: boolean } => {
  if (title === null) return { title: null, truncated: false }
  const cut = truncateUtf8(title, MAX_TITLE_BYTES, "json")
  return { title: cut.text, truncated: cut.truncated }
}

/** Pack search hits so `JSON.stringify(output)` is always `<= MAX_CONVERSATION_OUTPUT_BYTES`. */
const packSearchHits = (
  rawHits: readonly ConversationSearchHitRaw[],
  hasMoreFromPort: boolean,
): typeof ConversationSearchOutput.Type => {
  const hits: ConversationSearchHitType[] = []
  let hasMore = hasMoreFromPort
  let truncated = hasMoreFromPort

  for (const raw of rawHits) {
    const title = boundTitle(raw.title)
    const snippet = truncateUtf8(raw.snippet, MAX_SNIPPET_BYTES, "json")
    const candidate: ConversationSearchHitType = {
      conversation: raw.conversation,
      title: title.title,
      node: raw.node,
      turn: raw.turn,
      role: raw.role,
      snippet: snippet.text,
    }
    // Measure with `false` booleans (5 bytes each vs 4 bytes for `true`) so final output never exceeds the ceiling.
    if (jsonBytes({ hits: [...hits, candidate], hasMore: false, truncated: false }) <= MAX_CONVERSATION_OUTPUT_BYTES) {
      hits.push(candidate)
      if (title.truncated || snippet.truncated) truncated = true
      continue
    }
    if (!hits.length) {
      const shell = jsonBytes({
        hits: [{ ...candidate, snippet: "" }],
        hasMore: false,
        truncated: false,
      })
      const room = Math.max(0, MAX_CONVERSATION_OUTPUT_BYTES - shell)
      const shrunk = truncateUtf8(candidate.snippet, room, "json")
      hits.push({ ...candidate, snippet: shrunk.text })
      truncated = true
      if (rawHits.length > 1) hasMore = true
      break
    }
    hasMore = true
    truncated = true
    break
  }

  return { hits, hasMore, truncated }
}

/** Fit one turn's `user` and `assistant` strings inside `room` JSON bytes, keeping the shorter field whole when possible. */
const fitTurnFields = (raw: ConversationTurnRaw, room: number): ConversationTurnType => {
  const userBytes = utf8Bytes(JSON.stringify(raw.user)) - 2
  const assistantBytes = utf8Bytes(JSON.stringify(raw.assistant)) - 2
  if (userBytes + assistantBytes <= room) {
    return {
      node: raw.node,
      turn: raw.turn,
      user: raw.user,
      assistant: raw.assistant,
      ...(raw.truncated && { truncated: true as const }),
    }
  }
  const half = Math.floor(room / 2)
  let userBudget: number
  let assistantBudget: number
  if (userBytes <= half) {
    userBudget = userBytes
    assistantBudget = Math.max(0, room - userBytes)
  } else if (assistantBytes <= half) {
    assistantBudget = assistantBytes
    userBudget = Math.max(0, room - assistantBytes)
  } else {
    userBudget = half
    assistantBudget = Math.max(0, room - half)
  }
  const user = truncateUtf8(raw.user, userBudget, "json")
  const assistant = truncateUtf8(raw.assistant, assistantBudget, "json")
  return {
    node: raw.node,
    turn: raw.turn,
    user: user.text,
    assistant: assistant.text,
    ...(raw.truncated || user.truncated || assistant.truncated ? { truncated: true as const } : {}),
  }
}

/** Pack a chronological turn window around `around` so `JSON.stringify(output)` is always `<= MAX_CONVERSATION_OUTPUT_BYTES`. */
const packReadWindow = (raw: ConversationReadRaw): typeof ConversationReadOutput.Type => {
  const title = boundTitle(raw.title)
  let truncated = raw.truncated || title.truncated
  const aroundIdx = raw.turns.findIndex((t) => t.node === raw.around)
  if (aroundIdx === -1) {
    return { conversation: raw.conversation, title: title.title, around: raw.around, turns: [], truncated }
  }

  // Visit `around` first, then expand outward by distance so the closest context always survives tight budgets.
  const order: number[] = [aroundIdx]
  for (let d = 1; order.length < raw.turns.length; d++) {
    if (aroundIdx - d >= 0) order.push(aroundIdx - d)
    if (aroundIdx + d < raw.turns.length) order.push(aroundIdx + d)
  }

  const kept = new Map<number, ConversationTurnType>()
  const chronological = (extra?: readonly [number, ConversationTurnType]): ConversationTurnType[] => {
    const entries = extra ? [...kept.entries(), extra] : [...kept.entries()]
    entries.sort((a, b) => a[0] - b[0])
    return entries.map(([, turn]) => turn)
  }
  const envelopeBytes = (turns: readonly ConversationTurnType[]) =>
    jsonBytes({ conversation: raw.conversation, title: title.title, around: raw.around, turns, truncated: false })

  for (const idx of order) {
    const source = raw.turns[idx]
    const whole: ConversationTurnType = {
      node: source.node,
      turn: source.turn,
      user: source.user,
      assistant: source.assistant,
      ...(source.messages?.length && { messages: [...source.messages] }),
      ...(source.truncated && { truncated: true as const }),
    }
    if (envelopeBytes(chronological([idx, whole])) <= MAX_CONVERSATION_OUTPUT_BYTES) {
      kept.set(idx, whole)
      if (whole.truncated) truncated = true
      continue
    }
    const emptyTurn: ConversationTurnType = {
      node: source.node,
      turn: source.turn,
      user: "",
      assistant: "",
      truncated: true,
    }
    const withEmpty = envelopeBytes(chronological([idx, emptyTurn]))
    const room = MAX_CONVERSATION_OUTPUT_BYTES - withEmpty
    if (idx === aroundIdx || room >= MIN_TRUNCATED_NEIGHBOR_BYTES) {
      const fitted = fitTurnFields(source, Math.max(0, room))
      if (envelopeBytes(chronological([idx, fitted])) <= MAX_CONVERSATION_OUTPUT_BYTES) {
        kept.set(idx, fitted)
        truncated = true
        if (idx !== aroundIdx) break
        continue
      }
    }
    truncated = true
    if (idx !== aroundIdx) break
  }

  if (kept.size < raw.turns.length) truncated = true
  return {
    conversation: raw.conversation,
    title: title.title,
    around: raw.around,
    turns: chronological(),
    truncated,
  }
}

export const conversationSearchOp = /* @__PURE__ */ defineOp({
  name: "conversation.search",
  title: "Search past conversations",
  description:
    'Search visible user and assistant text across free-chat conversations. Defaults to scope "workspace" (other chats, excluding the current one). Pass scope "self" to search earlier settled turns on the current chat branch, or { conversation } for one chat. Never searches stories, abandoned branches, private reasoning, or raw tool JSON.',
  input: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1)),
    scope: Schema.optionalKey(ConversationScope),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_CONVERSATION_SEARCH_LIMIT })),
    ),
  }),
  output: ConversationSearchOutput,
  example: { query: "ending tone", scope: "workspace", limit: 8 },
  effects: {},
  tier: "direct",
  binding: "conversation",
  run: ({ query, scope = "workspace", limit = DEFAULT_CONVERSATION_SEARCH_LIMIT }, ctx) =>
    Effect.gen(function* () {
      const port = yield* portOf("conversation.search", ctx)
      let resolvedScope: ConversationSearchScopePort
      if (scope === "workspace") {
        resolvedScope = { kind: "workspace", ...(ctx.conversation !== undefined && { exclude: ctx.conversation }) }
      } else if (scope === "self") {
        if (ctx.conversation === undefined)
          return yield* failed("unavailable", "conversation.search: scope 'self' requires an active conversation")
        resolvedScope =
          ctx.conversationAnchor !== undefined
            ? { kind: "branch", conversation: ctx.conversation, anchor: ctx.conversationAnchor }
            : { kind: "conversation", conversation: ctx.conversation }
      } else {
        resolvedScope =
          ctx.conversation !== undefined &&
          scope.conversation === ctx.conversation &&
          ctx.conversationAnchor !== undefined
            ? { kind: "branch", conversation: scope.conversation, anchor: ctx.conversationAnchor }
            : { kind: "conversation", conversation: scope.conversation }
      }
      const result = yield* port.search({ query, scope: resolvedScope, limit })
      if (!result) {
        const target = typeof scope === "object" ? scope.conversation : ctx.conversation
        return yield* failed("rejected", `conversation ${target ?? "self"} is not an accessible chat`)
      }
      return packSearchHits(result.hits, result.hasMore)
    }),
})

export const conversationReadOp = /* @__PURE__ */ defineOp({
  name: "conversation.read",
  title: "Read a conversation window",
  description:
    'Read a bounded chronological window of visible user and assistant turns around a node on an accessible free-chat branch. Pass conversation "self" for earlier settled turns in the current chat, or a conversation ID from conversation.search. Excludes private reasoning, raw tool JSON, and attachment bodies.',
  input: Schema.Struct({
    conversation: Schema.Union([StoryId, Schema.Literal("self")]),
    around: NodeId,
    before: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_CONVERSATION_READ_RADIUS })),
    ),
    after: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_CONVERSATION_READ_RADIUS })),
    ),
    offset: Schema.optionalKey(Schema.Natural),
  }),
  output: ConversationReadOutput,
  example: { conversation: "self", around: 4, before: 2, after: 2 },
  effects: {},
  tier: "direct",
  binding: "conversation",
  run: (
    {
      conversation,
      around,
      before = DEFAULT_CONVERSATION_READ_RADIUS,
      after = DEFAULT_CONVERSATION_READ_RADIUS,
      offset,
    },
    ctx,
  ) =>
    Effect.gen(function* () {
      const port = yield* portOf("conversation.read", ctx)
      let targetId: StoryId
      let anchor: NodeId | "head" | null
      if (conversation === "self") {
        if (ctx.conversation === undefined)
          return yield* failed("unavailable", "conversation.read: 'self' requires an active conversation")
        targetId = ctx.conversation
        anchor = ctx.conversationAnchor !== undefined ? ctx.conversationAnchor : "head"
      } else {
        targetId = conversation
        anchor =
          ctx.conversation !== undefined && conversation === ctx.conversation && ctx.conversationAnchor !== undefined
            ? ctx.conversationAnchor
            : "head"
      }
      const result = yield* port.read({
        conversation: targetId,
        anchor,
        around,
        before,
        after,
        ...(offset !== undefined && offset > 0 && { offset }),
      })
      if (!result)
        return yield* failed("rejected", `node ${around} is not on an accessible branch of conversation ${targetId}`)
      return packReadWindow(result)
    }),
})
