// Offline contract runner. Every model comes from fake(); no connection or credentials are read.
import { committed } from "./perform.ts"
import assert from "node:assert/strict"
import { fake, type FakeReply } from "@effect-tavern/provider"
import { Effect, Schema, Stream } from "effect"
import type { Card } from "../src/card.ts"
import { ResourceId } from "../src/ids.ts"
import { catalogsOf, resolve, type Layer, type Rows } from "../src/layer.ts"
import { makeSession } from "../src/session.ts"
import { ProseStatus } from "../src/stage-state.ts"
import { compileState, getAtPointer } from "../src/state.ts"
import { unmarkedLogicWrites } from "../src/state-authority.ts"
import { compileTheaterSchema } from "../src/theater.ts"
import { plain } from "./rows.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "./sandbox.ts"
import { defaultAnswer, readStage } from "./script.ts"

const Expect = Schema.Struct({
  state: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  lore: Schema.optionalKey(Schema.Array(Schema.String)),
  delivered: Schema.optionalKey(Schema.Array(Schema.String)),
  resident: Schema.optionalKey(Schema.Array(Schema.String)),
  proseStatus: Schema.optionalKey(ProseStatus),
  over: Schema.optionalKey(Schema.Boolean),
  theaters: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})

const Trigger = Schema.Struct({
  type: Schema.String,
  payload: Schema.optionalKey(Schema.Json),
})

const Scenario = Schema.Struct({
  greeting: Schema.optionalKey(Schema.Int),
  pack: Schema.optionalKey(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      text: Schema.optionalKey(Schema.String),
      note: Schema.optionalKey(Schema.String),
      invoke: Schema.optionalKey(Schema.Array(ResourceId)),
      /** A move through card.logic.act in place on the head, as a view's `tavern.act` does. */
      act: Schema.optionalKey(Trigger),
      /** A new turn moved by card.logic.act, as a view's `tavern.advance({ action })` lands one: on an empty story the
       *  first. */
      action: Schema.optionalKey(Trigger),
      replies: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.Unknown))),
      expect: Schema.optionalKey(Expect),
    }),
  ),
})
export type Scenario = typeof Scenario.Type
export const decodeScenario = (value: unknown): Scenario =>
  Schema.decodeUnknownSync(Scenario)(value, { onExcessProperty: "error" })

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const said = (e: unknown) => (e instanceof Error ? e.message : String(e))

const assertPartial = (actual: unknown, expected: unknown, path: string): void => {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) assert.fail(`${path}: expected an array, got ${JSON.stringify(actual)}`)
    assert.equal(actual.length, expected.length, `${path}.length`)
    for (let i = 0; i < expected.length; i++) assertPartial(actual[i], expected[i], `${path}[${i}]`)
    return
  }
  if (isObject(expected)) {
    if (!isObject(actual)) assert.fail(`${path}: expected an object, got ${JSON.stringify(actual)}`)
    for (const [k, v] of Object.entries(expected)) assertPartial(actual[k], v, `${path}.${k}`)
    return
  }
  assert.deepEqual(actual, expected, path)
}

/** A field an act step wrote with no `"x-authority": "logic"` mark. Information, not a fault: record and the player
 *  may write it too, which is right when they are meant to. */
export interface ScenarioNote {
  readonly step: number
  readonly act: string
  readonly field: string
}
export const scenarioNoteText = (n: ScenarioNote) =>
  `step ${n.step}: act ${n.act} writes ${n.field}, which has no "x-authority": "logic". Marking it leaves it to card.logic alone: record and the player could no longer write it. Leave it unmarked when they are meant to write it too.`

export const playScenario = async (
  card: Card,
  value: unknown = { steps: [{ text: "继续" }] },
  { upTo, check = true, pack }: { upTo?: number; check?: boolean; pack?: Layer } = {},
) => {
  const scenario = decodeScenario(value)
  const rows: Rows = pack ? { pack } : plain
  const theaters = resolve(card, rows).theaters
  const catalogs = catalogsOf(card, rows)
  let replies: Record<string, unknown[]> = {}
  let scripted = new Map<string, unknown>()
  const records = new Map<string, { used: Set<string>; reply: Record<string, unknown> }>()
  let lookupCalled = false

  const vet = (reply: unknown) => {
    if (!isObject(reply)) throw new Error(`a scripted record reply is an object, not ${JSON.stringify(reply)}`)
    for (const [id, v] of Object.entries(reply)) {
      if (id === "state" || id === "events") continue
      const t = theaters.find((x) => x.id === id)
      if (!t) continue
      const schema = compileTheaterSchema(t, catalogs)
      if (!schema) continue
      try {
        Schema.decodeUnknownSync(schema as Schema.Codec<unknown>)(v)
      } catch (e) {
        throw new Error(`scripted theater value ${id} was rejected: ${said(e)}`, { cause: e })
      }
      scripted.set(id, v)
    }
    return reply
  }

  const model = fake((call): FakeReply => {
    const doc = readStage(call)
    const queue = replies[doc.phase]
    if (queue) {
      if (doc.phase === "record") {
        const key = doc.asked[0] ?? "state"
        const group = records.get(doc.subject)
        if (group && !group.used.has(key)) {
          group.used.add(key)
          return defaultAnswer(doc, group.reply)
        }
        if (!queue.length) throw new Error("script exhausted: record")
        const reply = queue.shift() as Record<string, unknown>
        records.set(doc.subject, { used: new Set([key]), reply })
        return defaultAnswer(doc, reply)
      }
      if (doc.phase === "lookup") {
        if (!queue.length) {
          if (lookupCalled) return defaultAnswer(doc)
          throw new Error("script exhausted: lookup")
        }
        const reply = queue.shift()
        if (isObject(reply) && Array.isArray(reply.read)) {
          lookupCalled = true
          return doc.tools.includes("commit")
            ? { text: "", toolCalls: [{ name: "commit", input: { deliver: reply.read } }] }
            : { text: JSON.stringify({ deliver: reply.read }) }
        }
        if (isObject(reply) && typeof reply.search === "string") {
          lookupCalled = true
          return doc.tools.includes("run_code")
            ? {
                text: "",
                toolCalls: [
                  {
                    name: "run_code",
                    input: {
                      code: `return await host.lore.search(${JSON.stringify(reply.search)})`,
                    },
                  },
                ],
              }
            : { text: '{"deliver":[]}' }
        }
        return { text: typeof reply === "string" ? reply : JSON.stringify(reply) }
      }
      if (!queue.length) throw new Error(`script exhausted: ${doc.phase}`)
      const reply = queue.shift()
      if (doc.phase === "narrate") {
        if (typeof reply !== "string") throw new Error("narrate reply must be text")
        return { text: reply }
      }
      return { text: JSON.stringify(reply) }
    }
    return defaultAnswer(doc, { state: {}, events: [], options: [] })
  })

  const session = makeSession({
    card,
    rows: () => rows,
    model: () => model,
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
  })
  if (scenario.greeting !== undefined) {
    const greeting = card.greetings[scenario.greeting]
    if (!greeting) throw new Error(`unknown greeting ${scenario.greeting}`)
    session.greet(greeting)
  }
  const compiled = compileState(card.state)
  const results = []
  /** What the run tells the author without failing it: a field an act wrote that carries no `"x-authority": "logic"`,
   *  once a field. */
  const notes: ScenarioNote[] = []
  for (const [i, step] of scenario.steps.slice(0, upTo).entries()) {
    try {
      records.clear()
      lookupCalled = false
      scripted = new Map()
      replies = Object.fromEntries(Object.entries(step.replies ?? {}).map(([phase, queue]) => [phase, [...queue]]))
      for (const phase of Object.keys(replies))
        if (!["lookup", "direct", "narrate", "polish", "record"].includes(phase))
          throw new Error(`unknown phase ${phase}`)
      for (const reply of replies.record ?? []) vet(reply)
      if (step.act && step.action) throw new Error("a step is an act in place or a turn moved by an action, not both")
      if (step.act) {
        if (session.log.head === null)
          throw new Error("act step requires an active node (set greeting or run a turn first)")
        const before = session.node(session.log.head).state
        committed(session.perform({ kind: "act", node: session.log.head, action: step.act }))
        for (const field of unmarkedLogicWrites(compiled, before, session.node(session.log.head).state))
          if (!notes.some((n) => n.field === field)) notes.push({ step: i + 1, act: step.act.type, field })
      } else {
        const failed: { product: string; message: string }[] = []
        await Effect.runPromise(
          Stream.runForEach(
            session.perform({
              kind: "advance",
              parent: session.log.head,
              input: { text: step.text ?? "", note: step.note, invoke: step.invoke },
              ...(step.action && { action: step.action }),
            }),
            (e) =>
              Effect.sync(() => {
                if (e.kind === "call" && e.product && e.fault)
                  failed.push({ product: e.product, message: e.fault.message })
              }),
          ),
        )
        const rejected = failed.find((f) => scripted.has(f.product))
        if (rejected) throw new Error(`scripted theater value ${rejected.product} was rejected: ${rejected.message}`)
        for (const [phase, queue] of Object.entries(replies)) assert.equal(queue.length, 0, `unused ${phase} replies`)
      }
      assert.notEqual(session.log.head, null, "turn was not committed")
      const node = session.node(session.log.head!)
      const broke = Object.entries(node.turn.stages ?? {}).find(([k, r]) => k !== "theater" && r?.status === "failed")
      assert.equal(broke, undefined, `${broke?.[0]} failed: ${broke?.[1]?.error ?? ""}`)
      compiled.validate(node.state)
      const actual = {
        state: node.state,
        events: node.events,
        proseStatus: node.turn.proseStatus,
        over: !!node.turn.over,
        lore: node.turn.read.map((d) => `${d.id}#${d.layer}`),
        delivered: node.delivered.map((d) => d.resourceId),
        resident: session.resident(node.id).map((d) => d.resourceId),
        theaters: node.turn.theaters,
      }
      const expected = check ? (step.expect ?? {}) : {}
      for (const [key, value] of Object.entries(expected)) {
        if (key === "state") {
          for (const [path, want] of Object.entries(value as Record<string, unknown>))
            assertPartial(getAtPointer(actual.state, path), want, `state.${path}`)
        } else if (key === "theaters") {
          for (const [id, want] of Object.entries(value as Record<string, unknown>))
            assertPartial(actual.theaters[id], want, `theaters.${id}`)
        } else {
          assert.deepEqual(actual[key as keyof typeof actual], value, key)
        }
      }
      results.push(actual)
    } catch (e) {
      throw new Error(`step ${i + 1}: ${said(e)}`, { cause: e })
    }
  }
  return { session, results, notes }
}

export const runScenario = async (card: Card, value?: unknown, options?: { pack?: Layer }) =>
  (await playScenario(card, value, options)).results
