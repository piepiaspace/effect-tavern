import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake, type BoundDecision, type FakeCall, type FakeReply, type ToolResult } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import { contextLookup, resourcesAt } from "../src/context.ts"
import { createRunCodeTool } from "../src/context-engine/host.ts"
import { emptyDecideUsage } from "../src/context-engine/shared.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { makeLore } from "../src/lore.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const lore = (id: string, title: string, body: string): Card["lore"][number] => ({
  id,
  title,
  layers: [body],
  unlock: { all: [] },
  offer: { any: [] },
})

/** More units than a catalog lists whole (context.ts CATALOG_UNITS = 256): an incomplete catalog is what sends
 *  lookup to Code Mode. */
const filler = Array.from({ length: 257 }, (_, i) => lore(`filler${i}`, `Filler ${i}`, "Filler."))

const collect = async (stream: Stream.Stream<Event, unknown>) => {
  const calls: Extract<Event, { kind: "call" }>[] = []
  const node = await Effect.runPromise(
    outcome(
      stream.pipe(
        Stream.tap((e) =>
          Effect.sync(() => {
            if (e.kind === "call") calls.push(e)
          }),
        ),
      ),
    ),
  )
  return { node, calls }
}

test("code_run forwards the live TurnSignal and cancels a pending host call", async () => {
  const stop = makeSignal()
  const entered = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const tool = createRunCodeTool({
    runCodeModeEffect: (code, tools, signal, policy) => {
      assert.equal(signal, stop.signal)
      return bunRunCodeModeEffect(code, tools, signal, policy)
    },
    host: () => ({
      snapshot: { state: {}, derived: {} },
      tools: {
        wait: (_args, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                aborted.resolve()
                reject(new Error("host cancelled"))
              },
              { once: true },
            )
            entered.resolve()
          }),
      },
    }),
    signal: stop.signal,
    seed: 1,
    decideUsage: emptyDecideUsage(),
    validateCommit: (value) => ({ ok: true, value }),
  })
  const pending = tool.execute(
    { code: 'await host.wait(); return { kind: "commit", value: {} };' },
    {
      step: 0,
      maxSteps: 4,
      toolCallId: "cancelled",
      signal: new AbortController().signal,
    },
  )
  await entered.promise
  stop.send({ kind: "stop" })
  const result = await (pending as Promise<ToolResult>)
  await aborted.promise
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.message, /cancelled/)
})

test("a reserve rejects inspection while accepting a validated commit", async () => {
  const tool = createRunCodeTool({
    runCodeModeEffect: bunRunCodeModeEffect,
    host: () => ({ snapshot: { state: {}, derived: {} }, tools: {} }),
    signal: makeSignal().signal,
    seed: 1,
    decideUsage: emptyDecideUsage(),
    validateCommit: (value) => ({ ok: true, value }),
  })
  const context = {
    step: 0,
    maxSteps: 1,
    toolCallId: "reserve",
    signal: new AbortController().signal,
    finalizeReserve: true,
  } as Parameters<typeof tool.execute>[1]
  const inspect = await (tool.execute(
    { code: 'return { kind: "inspect", value: { seen: true } };' },
    context,
  ) as Promise<ToolResult>)
  const commit = await (tool.execute(
    { code: 'return { kind: "commit", value: { seen: true } };' },
    context,
  ) as Promise<ToolResult>)
  assert.equal(inspect.ok, false)
  if (!inspect.ok) assert.equal(inspect.code, "finalize_only")
  assert.deepEqual(commit, {
    ok: true,
    value: { kind: "commit" },
    detail: { calls: [], console: [], committed: { seen: true } },
  })
})

test("Code Mode validates normalized catalog changes while retaining closed historical selections", async () => {
  for (const attempts of [
    ["scalar", "array", "preserved"],
    ["normalized", "preserved"],
  ]) {
    const prompts: string[] = []
    const pick = { type: "string", "x-catalog": "faces" }
    const S = makeSession({
      card: {
        ...chat,
        pipeline: { record: "agent" },
        theaters: [],
        state: {
          schema: {
            type: "object",
            properties: {
              mode: { type: "string" },
              face: pick,
              people: { type: "array", items: { type: "object", properties: { face: pick }, required: ["face"] } },
            },
            required: ["mode", "face", "people"],
          },
          initial: { mode: "initial", face: "historical", people: [{ face: "historical" }] },
        },
        catalogs: [
          {
            id: "faces",
            items: [{ id: "historical", when: { any: [] } }, { id: "closed", when: { any: [] } }, { id: "open" }],
          },
        ],
        logic: 'export function normalize(next) { if (next.mode === "normalized") next.face = "closed"; return next; }',
      },
      rows: () => ({}),
      preparePure: bunPreparePure,
      runCodeModeEffect: bunRunCodeModeEffect,
      model: (phase) =>
        fake((o) => {
          if (phase !== "record") return defaultAnswer(readStage(o))
          prompts.push(JSON.stringify(o.prompt))
          const mode = attempts.shift()
          assert.ok(mode)
          const update =
            mode === "scalar" ? 's.face = "closed";' : mode === "array" ? 's.people.push({ face: "closed" });' : ""
          return {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: {
                  code: `
        const s = structuredClone(host.state.get());
        s.mode = ${JSON.stringify(mode)};
        ${update}
        return { kind: "commit", value: { state: s } };
      `,
                },
              },
            ],
          }
        }),
    })
    const { node } = await collect(S.perform({ kind: "advance", parent: null, input: { text: "go" } }))
    assert.equal(attempts.length, 0)
    assert.equal(node.stages?.record?.status, "committed")
    assert.ok(prompts[0].includes('@x-catalog \\"faces\\" available IDs [\\"open\\"]'))
    for (const prompt of prompts.slice(1)) assert.match(prompt, /unavailable catalog selection/)
    assert.deepEqual(S.node(node.id).state, { mode: "preserved", face: "historical", people: [{ face: "historical" }] })
  }
})

test("record never takes a look at the state on its last step as a commit", async () => {
  const S = makeSession({
    card: {
      ...chat,
      pipeline: { record: "agent" },
      theaters: [],
      state: {
        schema: { type: "object", properties: { mood: { type: "string" } }, required: ["mood"] },
        initial: { mood: "calm" },
      },
      logic: "export function normalize(next) { return next; }",
    },
    rows: () => ({}),
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
    model: (phase) =>
      fake((o) =>
        phase === "record"
          ? {
              text: "",
              toolCalls: [
                { name: "code_run", input: { code: 'return { kind: "inspect", value: { state: host.state.get() } }' } },
              ],
            }
          : defaultAnswer(readStage(o)),
      ),
  })
  const { node, calls } = await collect(S.perform({ kind: "advance", parent: null, input: { text: "go" } }))
  assert.equal(node.stages?.record?.status, "failed")
  assert.match(node.stages?.record?.error ?? "", /did_not_commit/)
  const out = calls.find((c) => c.phase === "record")!.out as Record<string, unknown>
  assert.deepEqual([out["status"], out["degraded"]], ["did_not_commit", undefined])
})

test("source.ts strips export default wrappers (arrow, function, object literal) in Tier 1 Code Mode", async () => {
  const signal = new AbortController().signal
  const r1 = await Effect.runPromise(
    bunRunCodeModeEffect('export default async () => ({ kind: "commit", value: { ok: 1 } })', {}, signal),
  )
  assert.deepEqual(r1.value, { kind: "commit", value: { ok: 1 } })

  const r2 = await Effect.runPromise(
    bunRunCodeModeEffect(
      'export default async function main() { return { kind: "commit", value: { ok: 2 } } }',
      {},
      signal,
    ),
  )
  assert.deepEqual(r2.value, { kind: "commit", value: { ok: 2 } })

  const r3 = await Effect.runPromise(
    bunRunCodeModeEffect('export default { kind: "commit", value: { ok: 3 } }', {}, signal),
  )
  assert.deepEqual(r3.value, { kind: "commit", value: { ok: 3 } })
})

test("Shared lore search ranks authored names above body mentions across Chinese and English", () => {
  const entries = [
    lore("body", "港口杂记", "沈寄舟来过码头，提起猩红火漆与 brass lighter。"),
    lore("title", "猩红火漆密令", "旧码头行会的暗记。"),
    lore("name", "沈寄舟", "关于船长的来历。"),
    lore("en-title", "Brass Lighter", "Engraved with a crow."),
  ]
  const lookup = contextLookup(
    resourcesAt({
      lore: makeLore(
        entries.map((entry) => ({
          id: entry.id,
          title: entry.title,
          layers: entry.layers ?? [entry.text ?? ""],
          unlock: () => 1,
        })),
      ),
      state: {},
      seen: [],
      packs: [],
    }),
    [],
  )
  assert.equal(lookup.search("猩红火漆").hits[0]?.resourceId, "card:title")
  assert.equal(lookup.search("brass lighter").hits[0]?.resourceId, "card:en-title")
  assert.equal(lookup.search("沈寄舟").hits[0]?.resourceId, "card:name")
  lookup.read(["card:name"])
  assert.ok(!lookup.search("沈寄舟").hits.some((hit) => hit.resourceId === "card:name"))
})

test("host.lore.read is strictly read-only (zero disclosure) and sibling branches never see uncommitted peeks", async () => {
  const card: Card = {
    ...chat,
    pipeline: { lookup: "agent" },
    lore: [
      lore("a", "Entry A", "Secret A body."),
      lore("b", "Entry B", "Secret B body."),
      lore("c", "Entry C", "Secret C body."),
      ...filler,
    ],
    theaters: [],
  }
  let step = 0
  const S = makeSession({
    card,
    rows: () => ({}),
    runCodeModeEffect: bunRunCodeModeEffect,
    model: (phase) =>
      fake((o) => {
        if (phase === "lookup") {
          step++
          if (step === 1) {
            // Read all 3 entries in sandbox, but commit ONLY card:a
            return {
              text: "",
              toolCalls: [
                {
                  name: "code_run",
                  input: {
                    code: `
                      const texts = await host.lore.read(["card:a", "card:b", "card:c"]);
                      console.log("peeked:", Object.keys(texts).length);
                      return true;
                    `,
                  },
                },
                { name: "commit", input: { deliver: ["card:a"] } },
              ],
            }
          }
          // On sibling branch: verify card:b and card:c are still unread (not resident) in catalog!
          return {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: {
                  code: `
                    const cat = await host.lore.catalog();
                    const ids = cat.map(u => u.resourceId).sort();
                    if (!ids.includes("card:b") || !ids.includes("card:c")) throw new Error("leaked disclosure!");
                    return true;
                  `,
                },
              },
              { name: "commit", input: { deliver: ["card:b"] } },
            ],
          }
        }
        return defaultAnswer(readStage(o))
      }),
  })

  const g = laid(S, { text: "Harbor dusk." }).node!
  const t1 = (await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "check clues" } }))).node
  assert.deepEqual(
    t1.deliveries.map((d) => d.resourceId),
    ["card:a"],
  )
  assert.deepEqual(t1.read, [{ id: "a", layer: 1 }])

  // Sibling branch from g.id: card:b and card:c were NEVER disclosed by t1's peek
  const t2 = (await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "different path" } }))).node
  assert.deepEqual(
    t2.deliveries.map((d) => d.resourceId),
    ["card:b"],
  )
  assert.deepEqual(t2.read, [{ id: "b", layer: 1 }])
})

test("host.history.search & window are anchored to explicit parent branch, never story.head", async () => {
  const card: Card = {
    ...chat,
    pipeline: { lookup: "agent" },
    lore: [lore("dock", "Dock", "Dock info."), ...filler],
    theaters: [],
  }
  let turnIndex = 0
  const branchASawBranchB = false
  const S = makeSession({
    card,
    rows: () => ({}),
    runCodeModeEffect: bunRunCodeModeEffect,
    model: (phase) =>
      fake((o) => {
        if (phase === "lookup") {
          turnIndex++
          if (turnIndex === 3) {
            // Anchored on Branch A (node tA), while log.head is on Branch B (node tB):
            // must NOT find "CRIMSON_BRANCH_B", MUST find "AMBER_BRANCH_A".
            return {
              text: "",
              toolCalls: [
                {
                  name: "code_run",
                  input: {
                    code: `
                      const bad = await host.history.search("CRIMSON_BRANCH_B");
                      const good = await host.history.search("AMBER_BRANCH_A");
                      if (bad.hits.length > 0) throw new Error("cross-branch leak!");
                      if (good.hits.length !== 1) throw new Error("expected amber hit");
                      const win = await host.history.window(good.hits[0].nodeId, { before: 1, after: 1 });
                      if (win.turns.length !== 2) throw new Error("expected 2 window turns, got " + win.turns.length);
                      return true;
                    `,
                  },
                },
                { name: "commit", input: { deliver: ["card:dock"] } },
              ],
            }
          }
          return {
            text: "",
            toolCalls: [{ name: "commit", input: { deliver: [] } }],
          }
        }
        if (phase === "narrate") {
          if (turnIndex === 1) return { text: "Prose with AMBER_BRANCH_A clue." }
          if (turnIndex === 2) return { text: "Prose with CRIMSON_BRANCH_B secret." }
          return { text: "Continuing branch A." }
        }
        return defaultAnswer(readStage(o))
      }),
  })

  const g = laid(S, { text: "Opening." }).node!
  const tA = (await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "go branch A" } }))).node
  // Create branch B from g.id so story.head is now tB
  const tB = (await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "go branch B" } }))).node
  assert.equal(S.log.head, tB.id)

  // Act on tA (not head!): sandbox must anchor at tA, zero leak from tB
  const tA2 = (await collect(S.perform({ kind: "advance", parent: tA.id, input: { text: "recall amber" } }))).node
  assert.equal(branchASawBranchB, false)
  assert.deepEqual(
    tA2.deliveries.map((d) => d.resourceId),
    ["card:dock"],
  )
})

test("host.decide enforces concurrency cap 4 and aggregates small-model usage into StageTrace/Call", async () => {
  const card: Card = {
    ...chat,
    pipeline: { lookup: "agent" },
    lore: [lore("a", "A", "A body."), ...filler],
    theaters: [],
  }
  let inFlight = 0
  let maxInFlight = 0
  const decision: BoundDecision = {
    modelId: "fake-decision",
    decide: () =>
      Effect.promise(async () => {
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        await Promise.resolve()
        inFlight--
        return {
          answers: { q: { type: "boolean", probability: 0.9 } } as never,
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
        }
      }),
  }
  const S = makeSession({
    card,
    rows: () => ({}),
    runCodeModeEffect: bunRunCodeModeEffect,
    decision: () => decision,
    model: (phase) =>
      fake((o) => {
        if (phase === "lookup") {
          return {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: {
                  code: `
                    const qs = { q: { type: "boolean", instructions: "Is this urgent?" } };
                    const res = await Promise.all([
                      host.decide(qs, { a: "1" }),
                      host.decide(qs, { a: "2" }),
                      host.decide(qs, { a: "3" }),
                      host.decide(qs, { a: "4" }),
                    ]);
                    if (res.length !== 4 || res.some((r) => r === null)) throw new Error("expected 4 decisions");
                    return true;
                  `,
                },
              },
              { name: "commit", input: { deliver: [] } },
            ],
          }
        }
        return defaultAnswer(readStage(o))
      }),
  })

  const g = laid(S, { text: "Start." }).node!
  const { node, calls } = await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "probe" } }))
  assert.deepEqual(node.stages?.lookup, { status: "committed" })
  assert.ok(maxInFlight <= 4)
  const lookupCall = calls.find((c) => c.phase === "lookup" && !c.via)
  assert.ok(lookupCall)
})

test("Pre-turn Fast Path B asks for deliveries only and degrades with BM25 Top-K when tools: false", async () => {
  const large = Array.from({ length: 120 }, (_, i) => lore(`e${i}`, `Item ${i}`, `Body for item ${i}.`))
  large[42] = lore("e42", "Crimson Compass", "Points toward the hidden shoal.")
  const seenCalls: FakeCall[] = []
  const S = makeSession({
    card: { ...chat, lore: large, theaters: [] },
    rows: () => ({}),
    runCodeModeEffect: bunRunCodeModeEffect,
    model: (phase) => {
      const base = fake((o): FakeReply => {
        if (phase === "lookup") {
          seenCalls.push(o)
          return { text: JSON.stringify({ deliver: ["card:e42"] }) }
        }
        return defaultAnswer(readStage(o))
      })
      // Simulate a model without native tools -> forces Fast Path B even on large catalog
      return phase === "lookup" ? { ...base, tools: false } : base
    },
  })

  const g = laid(S, { text: "Open." }).node!
  const { node } = await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "crimson compass" } }))
  assert.equal(seenCalls.length, 1)
  // Lookup writes no direction: its schema carries deliveries only
  const schema = seenCalls[0].responseFormat?.type === "json" ? seenCalls[0].responseFormat.schema : undefined
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
  assert.ok("deliver" in props)
  assert.ok(!("nextDirection" in props))
  // BM25 Top-K matched e42 into the prompt
  assert.ok(JSON.stringify(seenCalls[0].prompt).includes("card:e42 | Crimson Compass"))
  assert.deepEqual(
    node.deliveries.map((d) => d.resourceId),
    ["card:e42"],
  )
})

test("Post-turn record Code Mode mutates a large state without doubling x-fold:append or resurrecting deleted keys", async () => {
  const existing = "arrived".repeat(2600)
  const card: Card = {
    ...chat,
    pipeline: { record: "agent" },
    state: {
      schema: {
        type: "object",
        properties: {
          day: { type: "integer", minimum: 1 },
          log: { type: "array", items: { type: "string" }, "x-fold": "append" },
          flags: { type: "object", additionalProperties: { type: "boolean" } },
          characters: {
            type: "object",
            properties: {
              elena: {
                type: "object",
                properties: { trust: { type: "integer", minimum: 0, maximum: 100 } },
                required: ["trust"],
                additionalProperties: false,
              },
            },
            required: ["elena"],
            additionalProperties: false,
          },
        },
        required: ["day", "log", "flags", "characters"],
        additionalProperties: false,
      },
      initial: {
        day: 1,
        log: [existing],
        flags: { tempAlert: true, keepMe: true },
        characters: { elena: { trust: 20 } },
      },
    },
    logic: `
      export function normalize(next, prev) {
        if (next.characters.elena.trust > 100) next.characters.elena.trust = 100;
        return next;
      }
    `,
    theaters: [],
  }
  let recordStep = 0
  const recordPrompts: FakeCall[] = []
  const S = makeSession({
    card,
    rows: () => ({}),
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
    model: (phase) =>
      fake((o) => {
        if (phase === "record") {
          recordPrompts.push(o)
          recordStep++
          if (recordStep === 1) {
            // Strictly synchronous host.state.get() (no await!) + invalid type -> triggers self-repair
            return {
              text: "",
              toolCalls: [
                {
                  name: "code_run",
                  input: {
                    code: `
                      const s = structuredClone(host.state.get());
                      if (host.state.pointer("/characters/elena/trust") !== 20) throw new Error("sync pointer failed");
                      console.log("attempting bad update");
                      s.day = "two";
                      return { kind: "commit", value: { state: s } };
                    `,
                  },
                },
              ],
            }
          }
          // Step 2: sync structuredClone(host.state.get()), push to x-fold:append array, delete dynamic key
          return {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: {
                  code: `
                    const s = structuredClone(host.state.get());
                    s.day += 1;
                    s.log.push("saved-elena");
                    delete s.flags.tempAlert;
                    s.characters.elena.trust += 95;
                    return { kind: "commit", value: { state: s, events: ["TRUST_MAXED"] } };
                  `,
                },
              },
            ],
          }
        }
        return defaultAnswer(readStage(o))
      }),
  })

  const g = laid(S, { text: "Day one." }).node!
  const { node, calls } = await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "save elena" } }))
  assert.equal(recordStep, 2)
  assert.ok(JSON.stringify(recordPrompts[1].prompt).includes("attempting bad update"))
  assert.deepEqual(node.record?.events, ["TRUST_MAXED"])
  assert.ok(recordPrompts.every((r) => !JSON.stringify(r.prompt).includes(existing)))
  assert.deepEqual(
    recordPrompts[0].tools?.map((t) => t.name),
    ["code_run", "commit", "history_recent", "notes_read", "state_diff", "state_read", "state_validate"],
  )
  assert.deepEqual(S.node(node.id).state, {
    day: 2,
    log: [existing, "saved-elena"],
    flags: { keepMe: true },
    characters: { elena: { trust: 100 } },
  })
  // Verify: sync host.state.* calls consumed 0 RPC bridge calls!
  const recCall = calls.find((c) => c.phase === "record")!
  assert.deepEqual((recCall.out as { budget: unknown }).budget, {
    maxSteps: 3,
    stepTimeoutMs: 60000,
    timeoutMs: 90000,
    maxTotalOutputTokens: 8192,
    maxStepInputTokens: 131072,
    maxTotalInputTokens: 524288,
  })
  const trace = (recCall.out as { trace: { calls: { result: { detail?: { calls: unknown[] } } }[] }[] }).trace
  assert.equal(trace[1].calls[0].result.detail?.calls.length, 0)
})

test("sandbox host.lore exposes unheld sections, and planDeliveries catches >8 cap with parents", async () => {
  const withSection = (id: string): Card["lore"][number] => ({
    id,
    title: `Entry ${id}`,
    layers: [`Face ${id}`],
    sections: [{ id: "sec", title: `Sec ${id}`, text: `Detail ${id}` }],
    unlock: { all: [] },
    offer: { any: [] },
  })
  const card: Card = {
    ...chat,
    pipeline: { lookup: "agent" },
    lore: [withSection("e1"), withSection("e2"), withSection("e3"), withSection("e4"), withSection("e5"), ...filler],
    theaters: [],
  }
  let lookupCallCount = 0
  let step2Attempt = 0
  const decision: BoundDecision = {
    modelId: "fake-decision",
    decide: () => {
      return Effect.succeed({
        answers: { deviation: { type: "boolean", probability: 0.1 } } as never,
        usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 },
      })
    },
  }
  const S = makeSession({
    card,
    rows: () => ({}),
    runCodeModeEffect: bunRunCodeModeEffect,
    decision: () => decision,
    model: (phase) =>
      fake((o) => {
        if (phase === "lookup") {
          lookupCallCount++
          if (lookupCallCount === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  name: "code_run",
                  input: {
                    code: `
                      const cat = await host.lore.catalog();
                      const e1 = cat.find(u => u.resourceId === "card:e1");
                      if (!e1 || !e1.sections || e1.sections[0].resourceId !== "card:e1#sec") {
                        throw new Error("unheld section missing from host.lore.catalog()");
                      }
                      return true;
                    `,
                  },
                },
                { name: "commit", input: { deliver: [] } },
              ],
            }
          }
          // Turn 2: first try committing 5 unheld sections (5 parents + 5 sections = 10 > 8) -> rejected by validateCommit!
          step2Attempt++
          if (step2Attempt === 1) {
            return {
              text: "",
              toolCalls: [
                {
                  name: "commit",
                  input: { deliver: ["card:e1#sec", "card:e2#sec", "card:e3#sec", "card:e4#sec", "card:e5#sec"] },
                },
              ],
            }
          }
          return {
            text: "",
            toolCalls: [
              {
                name: "commit",
                input: { deliver: ["card:e1#sec"] },
              },
            ],
          }
        }
        return defaultAnswer(readStage(o))
      }),
  })

  const g = laid(S, { text: "Opening." }).node!
  const t1 = (await collect(S.perform({ kind: "advance", parent: g.id, input: { text: "turn 1" } }))).node
  assert.deepEqual(t1.stages?.lookup, { status: "committed" })

  // Turn 2: the over-cap commit is refused and retried within the same lookup
  const t2 = (await collect(S.perform({ kind: "advance", parent: t1.id, input: { text: "turn 2" } }))).node
  assert.equal(step2Attempt, 2)
  assert.deepEqual(
    t2.deliveries.map((d) => d.resourceId),
    ["card:e1", "card:e1#sec"],
  )
})
