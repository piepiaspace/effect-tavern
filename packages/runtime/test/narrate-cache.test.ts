// Narrate on the Anthropic wire, its cache read off the request bodies (provider anthropic-cache-double.ts): two turns
// of a story whose history carries reasoning back with no signature (a hat's written reasoning, another vendor's reply),
// which the wire drops, at the position the history's prefix closes; a prefill continuation; a hat that wraps. Turn N+1
// must read what turn N wrote, a continuation what its first request wrote, and a wrapped call writes nothing.
import { it } from "@effect/vitest"
import { IN_PROCESS } from "../src/catalog/op.ts"
import { bind, zoneOf, type Model } from "@effect-tavern/provider"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { anthropicCacheDouble, breakpointsOf } from "../../provider/test/anthropic-cache-double.ts"
import { TraceSinkRef, type CapabilityTraceEvent } from "../src/capabilities/env.ts"
import { narrateOp } from "../src/capabilities/narrate.ts"
import { narratePromptOf } from "../src/capabilities/narrate-request.ts"
import { assembleNarrate, compileNarrate } from "../src/capabilities/prompt.ts"
import { routed } from "../src/capabilities/router.ts"
import type { Hat, Msg } from "../src/fragment.ts"
import { HatId } from "../src/ids.ts"
import { wearing } from "../support/wearing.ts"
import { chat } from "./cards/index.ts"

const LONG = "The tide rose over the pier and she counted the exits. ".repeat(60)
const unsigned = (text: string): Msg => ({
  role: "assistant",
  text,
  parts: [{ type: "reasoning", text: "She weighs the door." }, ...(text ? [{ type: "text" as const, text }] : [])],
})
const user = (text: string): Msg => ({ role: "user", text })
/** Turn N's history ends on a reply the wire drops whole (reasoning only); turn N+1's adds one it strips. */
const turnN: Msg[] = [user(`Look around. ${LONG}`), unsigned(""), user(`Open the door. ${LONG}`), unsigned("")]
const turnN1: Msg[] = [...turnN, user(`Step through. ${LONG}`), unsigned(`She steps through. ${LONG}`)]

type Answer = { content: unknown[]; stop: string }
const prose = (text: string): Answer => ({ content: [{ type: "text", text }], stop: "end_turn" })
const WRAP: Hat = {
  id: HatId.make("wrap"),
  name: "Wrap",
  deliver: "tool",
  toolChoice: "auto",
  wrap: true,
  narrate: { lead: [{ role: "system", text: "Lead." }], tail: [{ role: "user", text: "Go." }] },
}

const narrate = (
  answer: (body: any, i: number) => Answer,
  turns: Msg[][],
  o: { prefill?: boolean; hat?: Hat } = {},
) => {
  const wire = anthropicCacheDouble(answer)
  const events: CapabilityTraceEvent[] = []
  const model: Model = {
    ...bind(
      {
        id: "a",
        format: "anthropic",
        endpoint: { url: "https://api.example", resolution: "format-default" },
        credential: { type: "api_key", key: "k" },
        model: "claude-sonnet-5",
      },
      { fetch: wire.fetch },
    ),
    reasoningBack: true,
    ...(o.prefill && { prefill: true }),
  }
  return Effect.gen(function* () {
    yield* Effect.forEach(
      turns,
      (history) =>
        routed(
          narrateOp.run({ ...narratePromptOf({ card: chat, input: { text: "And then?" } }), history }, IN_PROCESS),
          {
            model,
            cadence: "session",
            ...(o.hat && {
              hat: (id: string) => (id === o.hat!.id ? o.hat : undefined),
              agents: () => wearing(o.hat!.id),
            }),
          },
        ),
      { discard: true },
    )
    return { ...wire, calls: events.filter((e) => e.kind === "call") }
  }).pipe(Effect.provideService(TraceSinkRef, { emit: (e) => Effect.sync(() => void events.push(e)) }))
}
/** The breakpoints a call's trace says were sent. */
const traced = (call: CapabilityTraceEvent) =>
  ((call as { trace?: readonly { breakpoint?: unknown }[] }).trace ?? []).filter((t) => t.breakpoint).length

it.effect("turn N+1 reads the prefix turn N wrote, past replies the wire drops or strips at its marks", () =>
  Effect.gen(function* () {
    const { bodies, usages, calls } = yield* narrate(() => prose("She waits."), [turnN, turnN1])
    assert.equal(bodies.length, 2)
    for (const body of bodies) assert.ok(breakpointsOf(body).length >= 2, JSON.stringify(breakpointsOf(body)))
    assert.ok(usages[0].cacheWrite > 0, JSON.stringify(usages))
    assert.ok(usages[1].cacheRead >= usages[0].cacheWrite, JSON.stringify(usages))
    // what the trace says was sent is what was
    calls.forEach((c, i) => assert.equal(traced(c), breakpointsOf(bodies[i]).length))
  }),
)

it.effect("a prefill continuation reads what its first request wrote, under the same marks", () =>
  Effect.gen(function* () {
    const { bodies, usages, calls } = yield* narrate(
      (_b, i) => (i === 0 ? { ...prose(`She ${LONG}`), stop: "max_tokens" } : prose("waits.")),
      [turnN1],
      { prefill: true },
    )
    assert.equal(bodies.length, 2)
    assert.equal(bodies[1].messages.at(-1).role, "assistant")
    assert.deepEqual(breakpointsOf(bodies[1]), breakpointsOf(bodies[0]))
    assert.ok(usages[1].cacheRead >= usages[0].cacheWrite && usages[0].cacheWrite > 0, JSON.stringify(usages))
    calls.forEach((c, i) => assert.equal(traced(c), breakpointsOf(bodies[i]).length))
  }),
)

it.effect("a hat that wraps writes no cache, and says so", () =>
  Effect.gen(function* () {
    const { bodies, calls } = yield* narrate(
      () => ({
        content: [{ type: "tool_use", id: "t1", name: "narrative", input: { text: "She waits." } }],
        stop: "tool_use",
      }),
      [turnN, turnN1],
      { hat: WRAP },
    )
    assert.equal(bodies.length, 2)
    for (const body of bodies) assert.doesNotMatch(JSON.stringify(body), /cache_control/)
    for (const c of calls) {
      assert.equal(traced(c), 0)
      assert.equal((c as { cache?: string }).cache, "off")
    }
  }),
)

it("a call's document carries its zones to the provider; only the compiled view a caller reads has breakpoints", () => {
  const input = {
    ...narratePromptOf({ card: chat, input: { text: "And then?" } }),
    history: turnN1,
    wire: { format: "anthropic" as const, reasoningBack: true, cadence: "session" as const },
  }
  const cached = (m: object) => JSON.stringify(m).includes("cacheControl")
  const doc = assembleNarrate(input)
  assert.ok(doc.messages.some((m) => zoneOf(m) !== undefined))
  assert.ok(!doc.messages.some(cached) && !doc.traces.some((t) => t.breakpoint))
  const view = compileNarrate(input)
  assert.ok(!view.messages.some((m) => zoneOf(m) !== undefined))
  assert.deepEqual(
    view.messages.flatMap((m, i) => (cached(m) ? [i] : [])),
    view.traces.flatMap((t, i) => (t.breakpoint ? [i] : [])),
  )
  assert.ok(view.traces.some((t) => t.breakpoint))
})
