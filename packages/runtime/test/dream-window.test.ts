// A dream follows the window (#350 part one, FR-6): past 16,000 fresh tokens, at a boundary, or once the oldest turn
// not yet kept has left the window the next turn reads, whichever comes first, a small window outrunning the token mark;
// an automatic failure still waits for 8,000 more tokens on the branch.
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { windowBudget } from "../src/budget.ts"
import { DREAM_AFTER_TOKENS, freshTokens, freshTurns } from "../src/context-engine/dream.ts"
import { DREAM } from "../src/context-engine/prompts.ts"
import type { NodeId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeSession, outcome, type Events } from "../src/session.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const SCENE = "雾港的夜里，她数着出口。".repeat(30) // some 450 tokens
const isDream = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM)

test("a fresh turn leaving a small window starts a dream under 16,000 tokens, and a failure still backs off 8,000", async () => {
  let fail = true
  const policy = windowBudget({}, { install: { ceiling: 1200 } })
  const s = makeSession({
    card: { ...chat, theaters: [] },
    rows: () => ({}),
    window: () => ({ budget: policy }),
    model: () =>
      fake((call) => {
        if (isDream(call)) return { text: fail ? "invalid" : "{}" }
        const doc = readStage(call)
        return doc.phase === "narrate" ? { text: SCENE } : defaultAnswer(doc, { options: [] })
      }),
  })
  const run = (events: Events | undefined) => Effect.runPromise(Stream.runDrain(events!))
  const act = async (parent: NodeId) =>
    (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent, input: { text: "向前。" } })))).id
  const cut = () => s.standing({}, undefined, { budget: policy }).window.window.cut.cutAfter
  const fresh = (head: NodeId) => freshTokens(freshTurns(Log.chain(s.log, head)))

  // while the window holds every turn, a few scenes start nothing
  let head = laid(s, { text: "开局。" }).node!.id
  for (let n = 0; cut() === undefined; n++) {
    assert.ok(n < 20, "the window never cut")
    assert.equal(s.prepareDream(head), undefined, `node ${head}: no turn has left the window`)
    head = await act(head)
  }
  // the opening has left it, far short of the token mark: a dream starts
  assert.ok(fresh(head) < DREAM_AFTER_TOKENS)
  await assert.rejects(run(s.prepareDream(head)))

  // it failed: the next turn, the window still past a fresh one, waits for 8,000 more tokens on the branch
  head = await act(head)
  assert.notEqual(cut(), undefined)
  assert.equal(s.prepareDream(head), undefined)
  head = laid(s, { text: "雨".repeat(6400) }, head).node!.id
  assert.ok(fresh(head) < DREAM_AFTER_TOKENS)
  fail = false
  await run(s.prepareDream(head))
  assert.equal(s.log.nodes.get(head)!.dreamt, true)
})
