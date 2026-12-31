// `conversation.search` and `conversation.read` over random shelves of chats and stories (runtime catalog/conversations.ts,
// sqlite-chat-search.ts): what may be found is held to a plain reading of the trees kept beside the database, and every
// answer to what a tool's result may weigh inline.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { CallContext } from "@effect-tavern/runtime/src/catalog/authorize.ts"
import { conversationReadOp, conversationSearchOp } from "@effect-tavern/runtime/src/catalog/conversations.ts"
import { execute } from "@effect-tavern/runtime/src/catalog/execute.ts"
import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { Arbitrary, Effect, Result, Schema } from "effect"
import { type Made, placeIn, prose, share, upTo } from "../../provider/test/arbitraries.ts"
import { open } from "../src/data.ts"

/** Words said openly and in private alike: a hit on one tells nothing of where it was found, the marks beside it do. */
const WORDS = ["lamp", "Key", "灯塔", "钥匙在井底", "雾", "a%_", 'say "no"', "\\n", "🌊"] as const
const word = Arbitrary.schema(Schema.Literals(WORDS))
const words = Arbitrary.array(word, { maxLength: 3 })
/** What a turn does not say aloud: its reasoning, its tools' arguments and results, the body of an attachment. */
const PRIVATE = "PRIVATE"
/** Text that costs a JSON string or UTF-8 the most, once or by the ten thousand. */
const filler = Arbitrary.all({ text: prose, times: Arbitrary.schema(Schema.Literals([0, 1, 1, 40, 900])) })

const turnSpec = Arbitrary.all({
  asks: words,
  steers: words,
  replies: words,
  thinks: words,
  filler,
  where: Arbitrary.schema(Schema.Literals(["ask", "steer", "reply"])),
  tool: Arbitrary.schema(Schema.Literals([0, 1, 5_000])),
  mode: Arbitrary.schema(Schema.Literals(["steer", "followUp"])),
  /** Of ten, four are said again: beside the turn this many before the newest. */
  again: Arbitrary.all({ on: upTo(9), back: upTo(3) }),
})
type TurnSpec = Omit<Made<typeof turnSpec>, "filler"> & {
  readonly filler: { readonly text: string; readonly times: number }
}
const shelf = Arbitrary.array(
  Arbitrary.all({
    kind: Arbitrary.schema(Schema.Literals(["chat", "chat", "chat", "story"])),
    title: Arbitrary.all({ text: prose, times: Arbitrary.schema(Schema.Literals([0, 1, 60])) }),
    turns: Arbitrary.array(turnSpec, { minLength: 1, maxLength: 7 }),
    /** Where the reader left it: on the newest turn, or gone back to another. */
    head: share,
  }),
  { minLength: 1, maxLength: 5 },
)
const asks = Arbitrary.array(
  Arbitrary.all({
    /** Whose turn asks, and from where on its branch. */
    from: Arbitrary.all({ conversation: share, anchor: share, nowhere: upTo(5) }),
    query: Arbitrary.all({ words: Arbitrary.array(word, { minLength: 1, maxLength: 2 }), quoted: upTo(3), odd: prose }),
    scope: Arbitrary.schema(Schema.Literals(["workspace", "default", "self", "one"])),
    one: share,
    limit: Arbitrary.schema(Schema.Literals([1, 2, 8, 20])),
    around: upTo(8),
    before: upTo(10),
    after: upTo(10),
  }),
  { minLength: 4, maxLength: 10 },
)

/** A turn's own mark, in every text of it said aloud. */
const mark = (c: number, n: number) => `c${c}n${n}.`
const chatTurnOf = (c: number, id: NodeId, parent: NodeId | null, s: TurnSpec): ChatTurn => {
  const long = s.filler.text.repeat(s.filler.times)
  const say = (at: TurnSpec["where"], said: readonly string[]) =>
    `${mark(c, id)} ${said.join(" ")}${s.where === at ? ` ${long}` : ""}`
  const hidden = `${PRIVATE} ${s.thinks.join(" ")}`
  return {
    id,
    parent,
    input: {
      text: say("ask", s.asks),
      attachments: [{ name: "a.txt", mediaType: "text/plain", hash: hashUtf8(hidden), byteLen: 9, preview: hidden }],
    },
    status: "generated",
    steps: [
      {
        parts: [
          { type: "reasoning", text: hidden },
          {
            type: "tool-call",
            call: {
              toolCallId: `t${id}`,
              name: "cards_read",
              input: { hidden },
              status: "completed",
              output: { storage: "inline", value: { hidden: hidden.repeat(s.tool + 1) } },
              ms: 1,
            },
          },
        ],
      },
      {
        inputs: [{ mode: s.mode, input: { text: say("steer", s.steers) } }],
        parts: [{ type: "text", text: say("reply", s.replies) }],
      },
    ],
  }
}
const storyTurnOf = (c: number, id: NodeId, parent: NodeId | null, s: TurnSpec): Turn => ({
  id,
  parent,
  input: { text: `${mark(c, id)} ${s.asks.join(" ")}` },
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: `${mark(c, id)} ${s.replies.join(" ")}` }],
  theaters: {},
})
/** What the turn said aloud, by who said it. */
const aloud = (t: ChatTurn) => ({
  user: [t.input.text, ...t.steps.flatMap((s) => (s.inputs ?? []).map((i) => i.input.text))].join("\n"),
  assistant: t.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).join("\n"),
})
/** The same as it was said, one after another: a line put in while the reply was being written stands where it came. */
const inOrder = (t: ChatTurn) =>
  [
    { role: "user", text: t.input.text },
    ...t.steps.flatMap((s) => [
      ...(s.inputs ?? []).map((i) => ({ role: "user", text: i.input.text })),
      { role: "assistant", text: s.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("") },
    ]),
  ].flatMap(({ role, text }) => (text.trim() ? [{ role, text: text.trim() }] : []))

/** A log grown from `specs`, some said again beside an older turn, then left where the reader left it. */
const grow = <T extends Turn | ChatTurn>(
  specs: readonly TurnSpec[],
  head: number,
  make: (id: NodeId, parent: NodeId | null, s: TurnSpec) => T,
  begin: (first: T) => (change: Log.Change<T>, log: Log.Log<T>, t?: T) => void,
) => {
  let log = Log.of<T>()
  let write: ReturnType<typeof begin> | undefined
  for (const s of specs) {
    const parent =
      s.again.on < 4 && log.next > 0
        ? Log.get(log, NodeId.make(Math.max(0, log.next - 1 - s.again.back))).parent
        : log.head
    const node = make(log.next, parent, s)
    const [next, change] = Log.add<T>(log, node)
    log = next
    if (write) write(change, log, node)
    else write = begin(node)
  }
  const [left, change] = Log.checkout(log, NodeId.make(placeIn(specs.length - 1, head)))
  write!(change, left)
  return left
}

const BYTES = 12 * 1024
const weighs = (output: unknown) => {
  const json = JSON.stringify(output)
  assert.ok(Buffer.byteLength(json) <= BYTES, `${Buffer.byteLength(json)} bytes`)
  assert.ok(!json.includes(PRIVATE), "it tells what was not said aloud")
}
const card: Card = { id: CardId.make("shelf"), title: "Shelf", fiction: [], greetings: [], lore: [], guard: [] }
const facets = { fields: false, logic: false, theaters: false, lore: false, openings: false, tokens: 0 }

it.effect.prop(
  "what is found and read is said aloud on the line a chat stands on, all of it, within an inline result",
  { shelf, asks },
  ({ shelf, asks }) =>
    Effect.gen(function* () {
      const data = yield* Effect.acquireRelease(
        Effect.sync(() => open(":memory:")),
        (d) => Effect.sync(() => d.close()),
      )
      data.cards.put(card, facets, { via: "file" })
      const chats = new Map<StoryId, Log.Log<ChatTurn>>()
      const all: { readonly id: StoryId; readonly mark: number }[] = []
      for (const [c, s] of shelf.entries()) {
        let id!: StoryId
        if (s.kind === "story") {
          id = data.stories.create(card.id)
          const store = data.store<Turn>(id)
          grow<Turn>(
            s.turns,
            s.head,
            (n, parent, t) => storyTurnOf(c, n, parent, t),
            (first) => {
              const [log, change] = Log.add(Log.of<Turn>(), first)
              store.write(change, log)
              return (next, after) => store.write(next, after)
            },
          )
        } else {
          const bodies = (t: ChatTurn) => new Map([[t.input.attachments![0].hash!, t.input.attachments![0].preview!]])
          const log = grow<ChatTurn>(
            s.turns,
            s.head,
            (n, parent, t) => chatTurnOf(c, n, parent, t),
            (first) => {
              id = data.chats.create({ mode: "agent" }, first, bodies(first)).chat.id
              const store = data.chatStore(id)
              return (next, after, t) => store.write(next, after, t && { node: t.id, calls: [], bodies: bodies(t) })
            },
          )
          const title = s.title.text.repeat(s.title.times)
          if (title.trim()) data.chats.patch(id, { title })
          chats.set(id, log)
        }
        all.push({ id, mark: c })
      }
      const markOf = new Map(all.map((a) => [a.id, a.mark]))
      const lines = [...chats]

      yield* Effect.forEach(
        asks,
        (ask) =>
          Effect.gen(function* () {
            const [self, own] = lines[Math.min(placeIn(lines.length, ask.from.conversation), lines.length - 1)] ?? []
            const inside = self !== undefined && ask.from.nowhere > 0
            const branch = own ? Log.path(own) : []
            // a chat's first turn stands on nothing; any later one on a settled turn of its own branch
            const anchor = branch[placeIn(branch.length, ask.from.anchor)]?.id ?? null
            const ctx: CallContext = {
              surface: "chat",
              authority: { kind: "owner" },
              ports: { conversations: data.conversations },
              ...(inside && { conversation: self, conversationAnchor: anchor }),
            }
            /** The turns that may be read of a chat, oldest first; none: it is no chat. */
            const lineOf = (id: StoryId) => {
              const log = chats.get(id)
              return log && Log.chain(log, inside && id === self ? anchor : log.head)
            }
            const target = all[Math.min(placeIn(all.length, ask.one), all.length - 1)].id

            // ── search ──
            const { words, quoted, odd } = ask.query
            const query =
              quoted === 0 ? odd || " " : quoted === 1 ? `"${words[0].replaceAll('"', "")}"` : words.join(" ")
            const found = yield* Effect.result(
              execute(
                conversationSearchOp,
                {
                  query,
                  limit: ask.limit,
                  ...(ask.scope !== "default" && { scope: ask.scope === "one" ? { conversation: target } : ask.scope }),
                },
                ctx,
              ),
            )
            const reach =
              ask.scope === "self"
                ? [self]
                : ask.scope === "one"
                  ? [target]
                  : lines.map(([id]) => id).filter((id) => !inside || id !== self)
            if ((ask.scope === "self" && !inside) || (ask.scope === "one" && !chats.has(target)))
              assert.ok(Result.isFailure(found), `${ask.scope} is refused`)
            else {
              assert.ok(Result.isSuccess(found), String(Result.isFailure(found) && found.failure.message))
              const out = found.success.output as typeof conversationSearchOp.output.Type
              weighs(out)
              assert.ok(out.hits.length <= ask.limit)
              const readable = new Map(
                reach.flatMap((id) => lineOf(id)!.map((t, i) => [`${id}#${t.id}`, { t, turn: i + 1 }] as const)),
              )
              for (const hit of out.hits) {
                const at = readable.get(`${hit.conversation}#${hit.node}`)
                assert.ok(at, `${hit.conversation}#${hit.node} is out of reach of ${ask.scope}`)
                assert.equal(hit.turn, at.turn)
                // a plain word of the query is there to be read, in the text the hit is said to be from
                if (quoted === 2 && /^\w+$/.test(words[0]) && words.length === 1)
                  assert.ok(aloud(at.t)[hit.role].toLowerCase().includes(words[0].toLowerCase()))
              }
              assert.equal(new Set(out.hits.map((h) => `${h.conversation}#${h.node}`)).size, out.hits.length)
              // with one word asked for, a plain reading of the same turns finds as many
              if (quoted >= 2 && words.length === 1 && !/[\s"]/.test(words[0])) {
                const holding = [...readable.values()].filter(({ t }) => {
                  const { user, assistant } = aloud(t)
                  return `${user}\n${assistant}`.toLowerCase().includes(words[0].toLowerCase())
                })
                if (out.hasMore) assert.ok(out.hits.length < holding.length)
                else assert.equal(out.hits.length, holding.length)
                if (holding.length) assert.ok(out.hits.length > 0)
              }
            }

            // ── read ──
            const around = NodeId.make(ask.around)
            const own_ = ask.scope === "self"
            const read = yield* Effect.result(
              execute(
                conversationReadOp,
                { conversation: own_ ? "self" : target, around, before: ask.before, after: ask.after },
                ctx,
              ),
            )
            const line = own_ ? (inside ? lineOf(self) : undefined) : lineOf(target)
            const place = line?.findIndex((t) => t.id === around) ?? -1
            if (!line || place < 0) {
              assert.ok(Result.isFailure(read), `#${around} of ${own_ ? "self" : target} is out of reach`)
              return
            }
            assert.ok(Result.isSuccess(read), String(Result.isFailure(read) && read.failure.message))
            const out = read.success.output as typeof conversationReadOp.output.Type
            weighs(out)
            const asked = line.slice(Math.max(0, place - ask.before), place + ask.after + 1).map((t) => t.id)
            const got = out.turns.map((t) => t.node)
            assert.ok(got.includes(around))
            assert.deepEqual(got, asked.slice(asked.indexOf(got[0]), asked.indexOf(got[0]) + got.length), "one stretch")
            if (!out.truncated) assert.deepEqual(got, asked)
            for (const t of out.turns) {
              assert.equal(t.turn, line.findIndex((l) => l.id === t.node) + 1)
              const own = mark(markOf.get(own_ ? self : target)!, t.node)
              for (const text of [t.user, t.assistant])
                assert.ok(text === "" || own.startsWith(text.slice(0, own.length).replace("…", "")))
              if (t.messages || !out.truncated) assert.deepEqual(t.messages, inOrder(line[t.turn - 1]))
            }
          }),
        { discard: true },
      )
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 150 } },
)

/** What weighs most for its length: escaped sixfold in JSON, or four bytes and three of UTF-8. */
const heavy = Arbitrary.all({
  text: Arbitrary.array(Arbitrary.schema(Schema.Literals(["\u0001", "\u0001", "🌊", "灯", '"', "a"])), {
    minLength: 1,
    maxLength: 3,
  }),
  times: Arbitrary.schema(Schema.Literals([1, 150, 150, 1_500, 7_000])),
  where: Arbitrary.schema(Schema.Literals(["ask", "steer", "reply"])),
})
it.effect.prop(
  "a chat of long turns, the word at the head of each, is found and read in full or says it is cut",
  {
    turns: Arbitrary.array(heavy, { minLength: 21, maxLength: 24 }),
    title: heavy,
    around: share,
    before: upTo(10),
    after: upTo(10),
  },
  ({ turns, title, around, before, after }) =>
    Effect.gen(function* () {
      const data = yield* Effect.acquireRelease(
        Effect.sync(() => open(":memory:")),
        (d) => Effect.sync(() => d.close()),
      )
      const said = turns.map(({ text, times, where }, n) =>
        chatTurnOf(0, NodeId.make(n), n ? NodeId.make(n - 1) : null, {
          asks: where === "ask" ? ["lamp"] : [],
          steers: where === "steer" ? ["lamp"] : [],
          replies: where === "reply" ? ["lamp"] : [],
          thinks: [],
          filler: { text: text.join(""), times },
          where,
          tool: 0,
          mode: "steer",
          again: { on: 9, back: 0 },
        }),
      )
      const bodies = (t: ChatTurn) => new Map([[t.input.attachments![0].hash!, t.input.attachments![0].preview!]])
      const id = data.chats.create({ mode: "agent" }, said[0], bodies(said[0])).chat.id
      const store = data.chatStore(id)
      let log = Log.add(Log.of<ChatTurn>(), said[0])[0]
      for (const t of said.slice(1)) {
        const [next, change] = Log.add(log, t)
        store.write(change, next, { node: t.id, calls: [], bodies: bodies(t) })
        log = next
      }
      const name = `t${title.text.join("").repeat(title.times)}`
      data.chats.patch(id, { title: name })
      const ctx: CallContext = {
        surface: "chat",
        authority: { kind: "owner" },
        ports: { conversations: data.conversations },
      }

      const found = (yield* execute(conversationSearchOp, { query: "lamp", limit: 20 }, ctx))
        .output as typeof conversationSearchOp.output.Type
      weighs(found)
      assert.ok(found.hits.length > 0)
      assert.equal(found.hasMore, found.hits.length < said.length)

      const at = placeIn(said.length - 1, around)
      const read = (yield* execute(
        conversationReadOp,
        { conversation: id, around: NodeId.make(at), before, after },
        ctx,
      )).output as typeof conversationReadOp.output.Type
      weighs(read)
      assert.ok(
        read.turns.some((t) => t.node === at),
        "the turn asked about is there",
      )
      const asked = said.slice(Math.max(0, at - before), at + after + 1).map((t) => t.id as number)
      if (!read.truncated)
        assert.deepEqual(
          read.turns.map((t) => t.node),
          asked,
        )
      for (const { node, truncated, user, assistant } of read.turns)
        if (truncated) assert.ok(read.truncated)
        else {
          // the blank at a text's edge is no part of what was said
          const whole = aloud(said[node])
          assert.deepEqual([user.trim(), assistant.trim()], [whole.user.trim(), whole.assistant.trim()])
        }

      // read on from where each answer broke off, the turn comes to an end and is there whole
      const whole = aloud(said[at])
      const parts = { user: Array.from(whole.user.trim()), assistant: Array.from(whole.assistant.trim()) }
      const end = Math.max(parts.user.length, parts.assistant.length)
      const readOn = (offset: number): Effect.Effect<void, unknown> =>
        Effect.gen(function* () {
          const page = (yield* execute(
            conversationReadOp,
            { conversation: id, around: NodeId.make(at), before: 0, after: 0, offset },
            ctx,
          )).output as typeof conversationReadOp.output.Type
          weighs(page)
          const [turn] = page.turns
          const reached = (["user", "assistant"] as const).map((role) => {
            const rest = parts[role].slice(offset).join("")
            const got = turn[role].trimEnd()
            if (got === rest.trimEnd()) return end
            const cut = got.replace(/…$/, "")
            assert.ok(turn.truncated && rest.startsWith(cut), `${role} from ${offset}`)
            return offset + Array.from(cut).length
          })
          const next = Math.min(...reached)
          if (next >= end) {
            if (offset) assert.equal(page.truncated, page.title !== name)
            return
          }
          assert.ok(next > offset, "it goes on")
          yield* readOn(next)
        })
      yield* readOn(0)
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 60 } },
)
