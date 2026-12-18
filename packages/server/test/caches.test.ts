import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
// The library's two bounded caches (session-cache.ts, prepared-cache.ts), wired as library.ts wires them: a session
// leaving, evicted or deleted, trims the prepared pool, a card some session is on is live, a turn's end runs the
// eviction. Over any run of opens, turns, failures, saves, browses and story deletions, a busy or pending-failure
// session is never dropped (only the player's deletion takes one), and the idle sessions and the inactive prepared
// bytes stay within their caps.
import { prepareCard } from "@effect-tavern/runtime/src/assembly.ts"
import { Arbitrary, Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { preparedCache } from "../src/prepared-cache.ts"
import { sessionCache } from "../src/session-cache.ts"
import { shelf } from "../src/shelf.ts"

const CAP = 2
const BUDGET = 1000
const STORIES = 6
const CARDS = 5
const between = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
/** A card's stored length: up to three quarters of the budget, so two browsed cards can already overflow it. */
const Weight = between(1, (BUDGET * 3) / 4)
// one struct, every kind equally likely: what an operation does not read it ignores (`story`, `card`, `bytes`)
const Op = Schema.Struct({
  kind: Schema.Literals([
    "open",
    "startTurn",
    "finishTurn",
    "failTurn",
    "attach",
    "deleteStory",
    "deleteCardStories",
    "saveCard",
    "browseCard",
  ]),
  story: between(0, STORIES - 1),
  card: between(0, CARDS - 1),
  bytes: Weight,
})
const base = prepareCard(chat, 0)
const cardOf = (i: number) => CardId.make(`card-${i}`)
const preparedOf = (i: number, bytes: number) => ({ ...base, card: { ...base.card, id: cardOf(i) }, bytes })

it.effect.prop(
  "a busy or pending-failure session is never evicted; idle sessions and inactive prepared bytes stay within caps",
  {
    stored: Arbitrary.array(Arbitrary.schema(Weight), { minLength: CARDS, maxLength: CARDS }),
    ops: Arbitrary.array(Arbitrary.schema(Op), { minLength: 30, maxLength: 120 }),
  },
  ({ stored: initial, ops }) =>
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
      // the card table: each card's stored length, what a read weighs it by and a save replaces
      const stored = [...initial]
      // what the shelf does on a read: the cached form, or the card read and prepared at its stored length
      const read = (i: number) => {
        if (!cards.get(cardOf(i))) cards.set(cardOf(i), preparedOf(i, stored[i]))
      }
      const open = (story: number) => {
        const had = sessions.get(story)
        if (had) return had
        read(story % CARDS)
        const s: Open = { card: cardOf(story % CARDS), busy: false, pendingFailure: false }
        sessions.set(story, s)
        return s
      }
      // library.ts `stories.del` / `delMany`: a story with a turn in flight is refused, any other goes with its session
      const del = (story: number) => {
        if (!sessions.peek(story)?.busy) sessions.delete(story)
      }
      for (const op of ops) {
        const pinned = [...sessions.entries()].filter(([, s]) => s.busy || s.pendingFailure)
        const deleted = new Set<number>()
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
            sessions.evict() // runtime story-turn.ts `settled`
            break
          }
          case "attach": {
            const s = sessions.peek(op.story)
            if (!s?.pendingFailure) break
            s.pendingFailure = false
            sessions.evict()
            break
          }
          case "deleteStory":
            del(op.story)
            deleted.add(op.story)
            break
          case "deleteCardStories":
            for (const [k, s] of sessions.entries()) {
              if (s.card !== cardOf(op.card)) continue
              del(k)
              deleted.add(k)
            }
            break
          case "saveCard":
            stored[op.card] = op.bytes
            cards.set(cardOf(op.card), preparedOf(op.card, op.bytes))
            break
          case "browseCard":
            read(op.card)
            break
        }
        // pinned before the operation and still (a finished or heard turn has let go of its pin): never dropped
        for (const [k, s] of pinned)
          if ((s.busy || s.pendingFailure) && !deleted.has(k))
            assert.equal(sessions.peek(k), s, `story ${k} was pinned and is gone after ${op.kind}`)
        assert.ok(sessions.idle() <= CAP, `${sessions.idle()} idle sessions after ${op.kind}`)
        assert.ok(cards.inactiveBytes() <= BUDGET, `${cards.inactiveBytes()} inactive bytes after ${op.kind}`)
        // a live card's prepared form is never dropped: every open session's card is held
        for (const s of sessions.values()) assert.ok(cards.has(s.card), `${s.card} dropped under an open session`)
      }
    }),
  { arbitrary: { runs: 500 } },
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
