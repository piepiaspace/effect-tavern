import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
// The library's two bounded caches (session-cache.ts, prepared-cache.ts), wired as library.ts wires them: a dropped
// session trims the prepared pool, a card some session is on is live, a turn's end runs the eviction. Over any run of
// opens, turns, failures, saves and browses, a busy or pending-failure session is never dropped, and the idle sessions
// and the inactive prepared bytes stay within their caps.
import { prepareCard } from "@effect-tavern/runtime/src/assembly.ts"
import { Arbitrary, Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { preparedCache } from "../src/prepared-cache.ts"
import { sessionCache } from "../src/session-cache.ts"
import { shelf } from "../src/shelf.ts"

const CAP = 3
const BUDGET = 1000
const STORIES = 8
const CARDS = 5
const upTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }))
const Op = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["open", "startTurn", "finishTurn", "failTurn", "attach"]),
    story: upTo(STORIES - 1),
  }),
  Schema.Struct({ kind: Schema.Literals(["saveCard", "browseCard"]), card: upTo(CARDS - 1), bytes: upTo(BUDGET / 2) }),
])
const base = prepareCard(chat, 0)
const cardOf = (i: number) => CardId.make(`card-${i}`)
const preparedOf = (i: number, bytes: number) => ({ ...base, card: { ...base.card, id: cardOf(i) }, bytes })

it.effect.prop(
  "a busy or pending-failure session is never evicted; idle sessions and inactive prepared bytes stay within caps",
  { ops: Arbitrary.array(Arbitrary.schema(Op), { minLength: 10, maxLength: 80 }) },
  ({ ops }) =>
    Effect.sync(() => {
      type Open = { card: ReturnType<typeof cardOf>; busy: boolean; pendingFailure: boolean }
      const sessions = sessionCache<number, Open>({
        capacity: CAP,
        pinned: (s) => s.busy || s.pendingFailure,
        dropped: () => cards.trim(),
      })
      const cards = preparedCache({
        budget: BUDGET,
        live: (id) => [...sessions.values()].some((s) => s.card === id),
      })
      // what the shelf does on a read: the cached form, or the card read and prepared (`bytes` its stored length)
      const read = (i: number) => cards.get(cardOf(i)) ?? (cards.set(cardOf(i), preparedOf(i, 100)), undefined)
      const open = (story: number) => {
        const had = sessions.get(story)
        if (had) return had
        read(story % CARDS)
        const s: Open = { card: cardOf(story % CARDS), busy: false, pendingFailure: false }
        sessions.set(story, s)
        return s
      }
      for (const op of ops) {
        const pinned = [...sessions.entries()].filter(([, s]) => s.busy || s.pendingFailure).map(([k]) => k)
        switch (op.kind) {
          case "open":
            open(op.story)
            break
          case "startTurn": {
            const s = open(op.story)
            if (!s.busy && !s.pendingFailure) s.busy = true
            break
          }
          case "finishTurn":
          case "failTurn": {
            const s = sessions.peek(op.story)
            if (!s?.busy) break
            s.busy = false
            s.pendingFailure = op.kind === "failTurn"
            sessions.evict() // turn.ts `settled`
            break
          }
          case "attach": {
            const s = sessions.peek(op.story)
            if (!s?.pendingFailure) break
            s.pendingFailure = false
            sessions.evict()
            break
          }
          case "saveCard":
            cards.set(cardOf(op.card), preparedOf(op.card, op.bytes))
            break
          case "browseCard":
            read(op.card)
            break
        }
        for (const k of pinned) assert.ok(sessions.peek(k), `story ${k} was pinned and is gone after ${op.kind}`)
        assert.ok(sessions.idle() <= CAP, `${sessions.idle()} idle sessions after ${op.kind}`)
        assert.ok(cards.inactiveBytes() <= BUDGET, `${cards.inactiveBytes()} inactive bytes after ${op.kind}`)
        // a live card's prepared form is never dropped: every open session's card is held, or was never read here
        for (const s of sessions.values()) if (s.busy) assert.ok(cards.has(s.card), `${s.card} dropped while busy`)
      }
    }),
  { arbitrary: { runs: 200 } },
)

// A card's last session leaving, by a story's deletion or the card's own, leaves the browse pool within its budget at
// once: the card it was on is weighed with the browsed ones from then on.
test("deleting a heavy card's last story trims the browse pool; removing a card keeps what fits", () => {
  const data = open(":memory:")
  const heavy = { ...chat, id: CardId.make("heavy"), lore: [{ id: "bulk", text: "雨".repeat(4000) }] }
  const light = [1, 2].map((i) => ({ ...chat, id: cardOf(i) }))
  for (const c of [heavy, ...light]) shelf(data).install(c, { via: "file" }, { replace: true })
  const bytes = (id: CardId) => data.cards.snapshot(id)!.json.length
  const budget = bytes(heavy.id) + bytes(cardOf(1))
  assert.ok(bytes(heavy.id) > budget / 2 && bytes(cardOf(1)) + bytes(cardOf(2)) <= budget)
  const lib = library({ data, preparedBytes: budget })
  const deleted = lib.stories.create(heavy.id)
  lib.session(deleted)
  for (const c of light) lib.cards.get(c.id)
  assert.equal(lib.cards.inactiveBytes(), bytes(cardOf(1)) + bytes(cardOf(2)))
  lib.stories.del(deleted)
  assert.ok(lib.cards.inactiveBytes() <= budget, `${lib.cards.inactiveBytes()} inactive bytes over ${budget}`)

  // the same card on a story again, read last, then removed whole: the browsed cards beside it fit and stay
  lib.session(lib.stories.create(heavy.id))
  for (const c of [...light, heavy]) lib.cards.get(c.id)
  lib.cards.remove(heavy.id)
  assert.equal(lib.cards.inactiveBytes(), bytes(cardOf(1)) + bytes(cardOf(2)))
})
