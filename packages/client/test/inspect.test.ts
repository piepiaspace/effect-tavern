import { test } from "vite-plus/test"
import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { committedValue, nativeTrace } from "../src/inspect.ts"
// The pipeline projection: only the calls that ran, the second-draft loop and a stop read off the order, the drafts
// folded into trays, a request split into regions at its cache breakpoints, one turn's totals.
import assert from "node:assert/strict"
import {
  cached,
  count,
  defaultView,
  digest,
  directed,
  directRole,
  drafted,
  firstSentence,
  above,
  allHits,
  asAsked,
  busy,
  chain,
  flat,
  indexHits,
  labelOf,
  landing,
  lineHits,
  reasoning,
  recorded,
  recovered,
  said,
  unfolded,
  type Line,
  ordinals,
  polishPairs,
  runCodeDetail,
  precheck,
  regions,
  rowHits,
  rows,
  stepOps,
  shownResult,
  shownValue,
  textOf,
  totals,
  type Call,
  type Facts,
} from "../src/inspect.ts"

const usage = { input: 100, output: 10, cacheRead: 50, cacheWrite: 0 }
const call = (phase: Call["phase"], ms = 1): Call => ({ kind: "call", phase, msgs: [], out: {}, usage, ms })
const shape = (rs: ReturnType<typeof rows>) => rs.map((r) => [r.phase, r.status])

// a chat card's turn: narrate and record only, two rows; the other stages are not drawn
const chat = [call("narrate"), call("record")]
test("a plain turn shows narrate and record", () => {
  assert.deepEqual(shape(rows(chat, { proseStatus: "generated" })), [
    ["narrate", "ok"],
    ["record", "ok"],
  ])
})

test("a motifs call after settlement stands off-stage and leaves record as the landing", () => {
  const lines = chain(rows([call("narrate"), call("record"), call("direct")], { proseStatus: "generated" }), {
    landed: true,
    untold: true,
  })
  assert.deepEqual(outline(lines), ["input", "call:0", ["record:1", ["call:1"]], ["offstage:2", ["call:2"]], "untold"])
  assert.equal(landing(lines), "record:1")
  assert.deepEqual(unfolded(lines), ["record:1", "offstage:2"])
  assert.deepEqual(above(lines, "call:1"), ["record:1"])
})

const outline = (lines: readonly Line[]): unknown[] => lines.map((l) => (l.kids ? [l.id, outline(l.kids)] : l.id))

const none = { landed: false, untold: false }

test("a stop mid-prose: the narrate is where the player halted, record still has its own line", () => {
  const stopped = rows([call("lookup"), call("narrate"), call("record")], { proseStatus: "stopped" })
  assert.deepEqual(shape(stopped), [
    ["lookup", "ok"],
    ["narrate", "stopped"],
    ["record", "ok"],
  ])
  assert.deepEqual(outline(chain(stopped, none)), ["input", "call:0", "call:1", ["record:2", ["call:2"]]])
})

test("without a record it opens on the prose; with no calls kept, on what the node keeps, else on the input", () => {
  assert.equal(landing(chain(rows([call("lookup"), call("narrate")], { proseStatus: "stopped" }), none)), "call:1")
  assert.deepEqual(outline(chain([], { landed: true, untold: false })), ["input", "record"])
  assert.equal(landing(chain([], none)), "input")
})

// one run of record calls is one line: the settlement first, then the theaters as they started, whatever ended first;
// a passage's digest is a run of its own, and only the last run is what the node keeps
test("one run of record calls is one line: the settlement first, then the theaters as they started", () => {
  const at = (c: Call, at: number, product?: string): Call => ({ ...c, at, ...(product && { product }) })
  const rs = rows(
    [
      call("record"),
      call("narrate"),
      at(call("record"), 12, "options"),
      at(call("record"), 11, "inner"),
      at(call("record"), 10),
    ],
    { proseStatus: "generated" },
  )
  const lines = chain(rs, { landed: true, untold: false })
  assert.deepEqual(outline(lines), [
    "input",
    ["record:0", ["call:0"]],
    "call:1",
    ["record:2", ["call:4", "call:3", "call:2"]],
  ])
  assert.deepEqual(
    lines.flatMap((l) => (l.of.kind === "record" ? [l.of.landed] : [])),
    [false, true],
  )
})

test("theaters stand by the phase they were asked for in, whatever ended first; one that never said stays with the settlement", () => {
  const theater = (id: string, inputPhase?: "scene" | "postState"): Call => ({
    ...call("record"),
    product: id,
    asks: [{ id: ProductId.make(id), label: id, from: "card", ...(inputPhase && { inputPhase }) }],
  })
  const rs = rows(
    [
      call("narrate"),
      theater("map", "postState"),
      { ...call("direct"), task: "dream" },
      theater("old"),
      theater("options", "scene"),
      call("record"),
    ],
    { proseStatus: "generated" },
  )
  const lines = chain(rs, { landed: true, untold: false })
  assert.deepEqual(outline(lines), [
    "input",
    "call:0",
    ["scene:4", ["call:4"]],
    ["record:3", ["call:5", "call:3"]],
    ["postState:1", ["call:1"]],
    ["offstage:2", ["call:2"]],
  ])
  assert.equal(landing(lines), "record:3")
  // nothing settled: what the node keeps still stands between the two tracks
  const unsettled = rows([call("narrate"), theater("map", "postState"), theater("options", "scene")], {
    proseStatus: "generated",
  })
  assert.deepEqual(
    chain(unsettled, { landed: true, untold: false }).map((l) => l.id),
    ["input", "call:0", "scene:2", "record", "postState:1"],
  )
})

test("calls side by side count once; a gap counts as nothing; one call without its start makes it the sum", () => {
  assert.equal(
    busy([
      { ...call("record", 10), at: 0 },
      { ...call("record", 4), at: 3 },
      { ...call("record", 5), at: 8 },
    ]),
    13,
  )
  assert.equal(
    busy([
      { ...call("record", 10), at: 100 },
      { ...call("narrate", 4), at: 0 },
    ]),
    14,
  )
  assert.equal(busy([{ ...call("record", 10), at: 0 }, call("record", 4)]), 14)
})

const bp = { anthropic: { cacheControl: { type: "ephemeral" } } }

const sys = (content: string, mark = false) =>
  ({ role: "system", content, ...(mark && { providerOptions: bp }) }) as Call["msgs"][number]

const usr = (content: string) => ({ role: "user", content }) as Call["msgs"][number]

test("a narrate request: head to its breakpoint, the fold, history to its breakpoint, the input and its directives", () => {
  assert.deepEqual(
    regions([
      sys("frame"),
      sys("fiction", true),
      sys("summary", true),
      usr("t1"),
      sys("l", true),
      usr("go"),
      sys("Tone: x"),
    ]).map((r) => [r.name, r.msgs.length, r.chars, r.breakpoint]),
    [
      ["Head", 2, 12, true],
      ["Summary", 1, 7, true],
      ["History", 2, 3, true],
      ["Input", 2, 9, false],
    ],
  )
})

test("an off-stage request: head, then the ledger and the input unmarked", () => {
  assert.deepEqual(
    regions([sys("frame", true), usr("go")]).map((r) => r.name),
    ["Head", "Input"],
  )
})

test("record: no breakpoints, all input", () => {
  assert.deepEqual(
    regions([sys("Rule: x"), usr("prose")]).map((r) => r.name),
    ["Input"],
  )
})

test("parts content counts its text", () => {
  assert.equal(regions([{ role: "assistant", content: [{ type: "text", text: "abc" }] }])[0].chars, 3)
})

test("search: literal, case-insensitive", () => {
  assert.equal(count("axb", "a.b"), 0)
})

test("a row's hits: its request and its prose answer (an object answer is not searched); none for an empty query", () => {
  const [hit] = rows([{ ...call("narrate"), msgs: [usr("a.b"), sys("A.B")], out: "and a.b" }], {
    proseStatus: "generated",
  })
  assert.equal(rowHits(hit, "a.b"), 3)
  assert.equal(rowHits(hit, ""), 0)
  assert.equal(rowHits(rows([call("record")], { proseStatus: "generated" })[0], "a.b"), 0)
  // the opened row lands on the request when the query hits there, else on the result (the prose's marks)
  assert.equal(defaultView(hit, "a.b"), "prompt")
  assert.equal(defaultView(hit, "and"), "result")
  assert.equal(defaultView(hit, ""), "result")
  assert.deepEqual(totals([call("narrate", 5), call("record", 2)]), {
    calls: 2,
    input: 200,
    output: 20,
    cacheRead: 100,
    cacheWrite: 0,
    ms: 7,
  })
  const cancelled = nativeTrace({
    status: "cancelled",
    budget: { maxSteps: 3 },
    trace: [{ index: 0, messages: [], calls: [tool] }],
  })!
  assert.equal(cancelled.status, "cancelled")
  assert.equal(cancelled.steps[0].calls[0].toolCallId, "t1")
  assert.equal(cancelled.budget!.maxSteps, 3)
  assert.equal(nativeTrace("text"), undefined)
  assert.deepEqual(nativeTrace({ status: "completed", trace: [] })!.steps, [])
})

const tool = {
  toolCallId: "t1",
  name: "code_run",
  input: { code: 'return { kind: "inspect", value: 1 }' },
  result: { ok: false, code: "stale", message: "refresh" },
  status: "failed" as const,
  replayed: false,
  ms: 1,
}

// ───────── heads ─────────
const facts: Facts = {
  product: (id) => (id === "mood" ? { id: ProductId.make(id), label: "心情", from: "card" } : undefined),
  label: (pointer) =>
    pointer === "/affinity" ? "好感度" : pointer === "/mood" ? "心情" : pointer.replace(/^\//, "").replaceAll("/", "."),
}

const row = (c: Partial<Call>, proseStatus: "generated" | "stopped" = "generated") =>
  rows([{ ...call(c.phase ?? "narrate"), ...c }], { proseStatus })[0]

test("the ordinal only when a stage ran twice; a pre-check counts apart from its LLM call", () => {
  // the ordinal only when a stage ran twice; a pre-check counts apart from its LLM call, lookup's apart from direct's
  assert.deepEqual(
    ordinals(
      rows(
        [
          { ...call("lookup"), via: "decision" },
          call("lookup"),
          call("narrate"),
          { ...call("direct"), via: "decision" },
          call("direct"),
          call("narrate"),
        ],
        { proseStatus: "generated" },
      ),
    ),
    [undefined, undefined, 1, undefined, undefined, 2],
  )
  assert.equal(cached([call("narrate")]), true)
  assert.equal(cached([{ ...call("narrate"), usage: { ...usage, cacheRead: 0 } }]), false)
})

test("the first sentence: cut at the first stop (its closing quote kept) or newline, no character cap", () => {
  assert.equal(firstSentence("  他说：“走吧。”她没动。"), "他说：“走吧。”")
  assert.equal(firstSentence("Go! Now."), "Go!")
  assert.equal(firstSentence("一行没有句号\n第二行"), "一行没有句号")
  assert.equal(firstSentence("x".repeat(300)), "x".repeat(300))
})

test("the digest shows what each record call wrote", () => {
  const main = row({ phase: "record" })
  const options = row({ phase: "record", product: "options", out: { options: ["a", "b"] } })
  const inner = row({ phase: "record", product: "inner", out: { inner: "他想。走。" } })
  assert.deepEqual(ordinals([main, options, inner]), [undefined, undefined, undefined])
  assert.deepEqual(ordinals([main, options, inner, { ...inner }]), [undefined, undefined, 1, 2])
  assert.deepEqual(digest(options, facts), { pills: [{ text: "2" }] })
  assert.deepEqual(digest(inner, facts), { pills: [], line: "他想。" })
  assert.deepEqual(digest(row({ phase: "direct", out: {} }), facts).pills, [])
  // narrate: the first sentence; a stopped prose one amber pill
  assert.deepEqual(digest(row({ phase: "narrate", out: "门开了。风进来。" }, "stopped"), facts), {
    pills: [{ word: "stopped", tone: "warn" }],
    line: "门开了。",
  })
  assert.deepEqual(pre({ lines: [], verdict: "pass" }), [{ word: "precheck" }])
  assert.deepEqual(pre({ lines: [], verdict: "escalate", error: "blocked:x" }), [
    { word: "precheck", tone: "bad" },
    { word: "escalate" },
  ])
  assert.deepEqual(pre({ lines: [], verdict: "skip", error: "blocked:x" }), [{ word: "precheck", tone: "bad" }])
  assert.deepEqual(pre({ lines: [], verdict: "pass", delivered: ["李鹤。", "刺青。"] }, "lookup"), [
    { word: "precheck" },
    { text: "2" },
  ])
  assert.deepEqual(precheck({ lines: checked, verdict: "escalate" }, "direct"), {
    lines: checked,
    escalate: true,
    delivered: [],
    fallback: [],
  })
  const pending = { label: "Northern taxes", p: 0.96, band: [0.25, 0.75] as const }
  const escalated = { lines: [pending], verdict: "escalate", fallback: [pending.label] }
  assert.deepEqual(precheck(escalated, "lookup"), {
    lines: [pending],
    escalate: true,
    delivered: [],
    fallback: [pending.label],
  })
  assert.deepEqual(pre(escalated, "lookup"), [{ word: "precheck" }, { word: "escalate" }])
  // a choice's option, a score on its scale and a line's own thresholds come through (#314); old rows read as before
  const typed = [
    { label: "warmth", p: 0.9, band: [0.75, 0.75] as const, choice: "close" },
    { label: "tone", p: null, score: { value: 3.2, scale: 4 } },
  ]
  assert.deepEqual(precheck({ lines: typed, verdict: "pass" }, "record").lines, typed)
  // Lookup's delivered rows stay visible even when their probability is below the ranked screen.
  const many = Array.from({ length: 20 }, (_, i) => ({
    label: `e${i}`,
    p: i / 20,
    ...(i === 0 && { read: true as const }),
  }))
  const looked = precheck({ lines: many, verdict: "pass", delivered: ["e0"] }, "lookup")
  assert.equal(looked.lines.length, 12)
  assert.deepEqual(looked.lines.slice(0, 3), [
    { label: "e0", p: 0, read: true },
    { label: "e19", p: 0.95 },
    { label: "e18", p: 0.9 },
  ])
  assert.ok(looked.lines.some((line) => line.label === "e0"))
  assert.ok(looked.lines.some((line) => line.label === "e17"))
  const manyDelivered = precheck(
    { lines: many.map((line, i) => ({ ...line, read: i < 14 ? (true as const) : undefined })) },
    "lookup",
  ).lines
  assert.equal(manyDelivered.length, 14)
  assert.ok(manyDelivered.every((line) => line.read))
  // polish: the sentences that came back changed
  const polished = row({
    phase: "polish",
    msgs: [usr('<target id="hit-1">甲。</target><target id="hit-2">乙。</target>')],
    out: { "hit-1": "甲！", "hit-2": "乙。" },
  })
  assert.deepEqual(digest(polished, facts).pills, [{ word: "sentences", n: 1 }])
  const lookup = row({
    phase: "lookup",
    out: {
      status: "completed",
      trace: [
        step([inspected]),
        step(
          [{ ...tool, name: "commit", input: { deliver: ["x"] }, result: { ok: true, value: { committed: true } } }],
          1,
        ),
      ],
    },
  })
  assert.deepEqual(digest(lookup, facts), { pills: [{ text: "1" }] })
  const lookupObj = row({
    phase: "lookup",
    out: { deliver: ["x", "y"] },
  })
  assert.deepEqual(digest(lookupObj, facts), { pills: [{ text: "2" }] })
  // recalled notes count as the precheck counts them
  const notesOnly = row({ phase: "lookup", out: { deliver: [], recallNotes: ["a", "b", "a"] } })
  assert.deepEqual(digest(notesOnly, facts), { pills: [{ text: "2" }] })
  assert.deepEqual(stepOps(step([inspected, committed]) as never), [
    { kind: "code", mode: "inspect", calls: 1 },
    { kind: "code", mode: "commit", calls: 0 },
  ])
  const record = row({
    phase: "record",
    out: {
      state: { mood: "calm", notes: "x" },
      events: ["door_opened"],
    },
  })
  assert.deepEqual(digest(record, facts).pills, [{ text: "2" }])
  const ops = [
    { ...inspected, name: "check_scene", toolCallId: "p", result: { ok: true, value: { changed: true } } },
    { ...inspected, name: "insert_npc", toolCallId: "i", result: { ok: false, code: "invalid_change", message: "" } },
  ]
  assert.deepEqual(stepOps(step(ops) as never), [
    { kind: "op", verb: "check_scene" },
    { kind: "op", verb: "insert_npc", error: "invalid_change" },
  ])
  assert.deepEqual(digest(row({ phase: "lookup", out: { status: "budget_exhausted", trace: [] } }), facts).pills, [
    { word: "exhausted", tone: "warn" },
  ])
  assert.deepEqual(stepOps(step([]) as never), [])
  // a failed call (its `fault`, filed with the node it failed under) is a failed row with the failed pill; a fast pass's
  // failure stays an escalation, its own row reading the precheck
  {
    const fault = { code: "upstream" as const, message: "invalid x-api-key", status: 401 }
    const failed: Call = { ...call("record"), out: undefined, fault, model: "m" }
    const decision: Call = {
      ...call("direct"),
      via: "decision",
      out: { lines: [], verdict: "escalate", error: "x" },
      fault: { code: "upstream", message: "x" },
    }
    assert.deepEqual(shape(rows([call("narrate"), decision, call("direct"), failed], { proseStatus: "generated" })), [
      ["narrate", "ok"],
      ["direct", "ok"],
      ["direct", "ok"],
      ["record", "failed"],
    ])
    assert.deepEqual(digest(rows([failed], { proseStatus: "generated" })[0], facts).pills, [
      { word: "failed", tone: "bad" },
    ])
  }
  // a step's thinking and text come from its response; a refused call a finished stage got past is counted, not red
  {
    const thought = {
      ...step(ops),
      response: [
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "先改心情。" },
            { type: "text", text: "好了。" },
          ],
        },
      ],
    }
    const silent = step([], 1)
    const out = { status: "completed", value: {}, trace: [thought, silent] }
    const done = row({ phase: "record", out })
    assert.equal(reasoning(thought as never), "先改心情。")
    assert.equal(said(thought as never), "好了。")
    assert.equal(recovered(done), 1)
    assert.equal(recovered(row({ phase: "record", out: { ...out, status: "failed" } })), 0)
    // a step that did and said nothing is no line; the query is found in what a step's detail shows, and summed above it
    const lines = chain([done], none)
    assert.deepEqual(outline(lines), ["input", ["record:0", [["call:0", ["call:0:0"]]]]])
    const leaf = flat(lines).find((l) => l.id === "call:0:0")!
    assert.equal(lineHits(leaf, "心情"), 1)
    assert.equal(lineHits(leaf, "invalid_change"), 1)
    assert.equal(allHits(lines[1], "心情"), 1)
    assert.equal(allHits(lines[1], ""), 0)
  }
  // a settlement's result, only once it finished; a theater's is its own shape
  assert.deepEqual(recorded(record), { state: { mood: "calm", notes: "x" }, events: ["door_opened"] })
  assert.equal(recorded(row({ phase: "record", out: { status: "budget_exhausted", trace: [] } })), undefined)
  assert.equal(recorded(inner), undefined)
})

// the pre-check (one shape for both stages): its pill, the hand-over only on escalate, lookup's delivered titles
const pre = (out: unknown, phase: Call["phase"] = "direct") => digest(row({ phase, via: "decision", out }), facts).pills

// The probe's lines in their order
const checked = [
  { label: "no magic", p: 0.1 },
  { label: "a", p: null },
]

// the tool stages: lookup's titles read, record's products written by their shown names, an abnormal status first
const step = (calls: unknown[], i = 0) => ({ index: i, messages: [], calls, ms: 900 })

const inspected = {
  toolCallId: "s",
  name: "code_run",
  input: { code: 'return { kind: "inspect", value: await host.lore.search("竹林") }' },
  result: {
    ok: true,
    value: {
      kind: "inspect",
      value: [],
    },
    detail: { calls: [{ name: "lore.search", status: "ok", ms: 2 }], console: [] },
  },
  status: "completed" as const,
  replayed: false,
  ms: 0,
}

const committed = {
  toolCallId: "r",
  name: "code_run",
  input: { code: 'return { kind: "commit", value: { deliver: ["x"] } }' },
  result: {
    ok: true,
    value: { kind: "commit" },
    detail: { calls: [], console: [], committed: { patches: [], events: [] } },
  },
  status: "completed" as const,
  replayed: false,
  ms: 1,
}

test("a product is what the call asked for, even after its declaration changed or went", () => {
  const asked = {
    id: ProductId.make("gone"),
    label: "旧名",
    from: "pack-1",
  } as const
  const then = asAsked([row({ phase: "record", product: "gone", asks: [asked] })], facts)
  assert.equal(labelOf(then, "gone"), "旧名")
  assert.equal(labelOf(then, "mood"), "心情")
  assert.equal(labelOf(facts, "gone"), "gone")
})

test("drafted flattens nested state drafts to leaf values by their field labels", () => {
  assert.deepEqual(drafted(undefined, facts), [])
  assert.deepEqual(drafted({ affinity: 5, scene: { light: 4, door: "open" }, tags: ["雨夜", "渡口"] }, facts), [
    { key: "好感度", now: 5 },
    { key: "scene.light", now: 4 },
    { key: "scene.door", now: "open" },
    { key: "tags", now: ["雨夜", "渡口"] },
  ])
})

test("polishPairs extracts target tags, judges, and unescaped hits without duplicating judge names", () => {
  const c: Call = {
    ...call("polish"),
    msgs: [
      {
        role: "user",
        content:
          '<draft><target id="hit-1" tags="density,echo" hits="完全、死死">原句一。</target><target id="hit-2" judges="结尾钩子" hits="结尾钩子、a&gt;b">原句二。</target></draft>',
      },
    ],
    out: { "hit-1": "改句一。", "hit-2": "改句二。" },
  }
  assert.deepEqual(polishPairs(c), [
    {
      id: "hit-1",
      before: "原句一。",
      after: "改句一。",
      tags: ["density", "echo"],
      judges: [],
      hits: ["完全", "死死"],
    },
    { id: "hit-2", before: "原句二。", after: "改句二。", tags: [], judges: ["结尾钩子"], hits: ["a>b"] },
  ])
})

test("runCodeDetail and stepOps project code_run script, host bridge calls, console, and decide usage", () => {
  const codeStep = {
    index: 0,
    messages: [],
    calls: [
      {
        toolCallId: "tc-1",
        name: "code_run",
        input: {
          code: 'const x = await host.lore.read(["card:a"]); return { kind: "commit", value: { deliver: ["card:a"] } }',
        },
        result: {
          ok: true as const,
          value: { kind: "commit" },
          detail: {
            committed: { patches: [], events: [] },
            calls: [
              { name: "lore.read", status: "ok", ms: 4.2 },
              { name: "decide", status: "ok", ms: 120.5 },
            ],
            console: ["peeked 1"],
            decideUsage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 },
          },
        },
        status: "completed" as const,
        replayed: false,
        ms: 130,
      },
    ],
  }
  assert.deepEqual(stepOps(codeStep), [{ kind: "code", mode: "commit", calls: 2 }])
  const detail = runCodeDetail(codeStep.calls[0])
  assert.ok(detail)
  assert.equal(detail.kind, "commit")
  assert.equal(detail.calls.length, 2)
  assert.equal(detail.calls[0].name, "lore.read")
  assert.deepEqual(detail.console, ["peeked 1"])
  assert.equal(detail.decideUsage?.input, 50)

  // Failed code_run step retains structured detail (calls, console, decideUsage)
  const failedCall = {
    toolCallId: "tc-2",
    name: "code_run",
    input: { code: "throw new Error('boom')" },
    result: {
      ok: false as const,
      code: "sandbox_error",
      message: "Error: boom",
      detail: {
        calls: [{ name: "history.search", status: "ok", ms: 3.1 }],
        console: ["before crash"],
        decideUsage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 },
      },
    },
    status: "failed" as const,
    replayed: false,
    ms: 10,
  }
  const failDetail = runCodeDetail(failedCall)
  assert.ok(failDetail)
  assert.equal(failDetail.error, "Error: boom")
  assert.equal(failDetail.calls.length, 1)
  assert.deepEqual(failDetail.console, ["before crash"])
  assert.equal(failDetail.decideUsage?.input, 12)

  // Code Mode record commit carries baked patches (never floods unchanged FullNextState fields)
  const recRow = {
    phase: "record" as const,
    status: "ok" as const,
    call: {
      ...call("record"),
      out: {
        status: "completed",
        trace: [
          step([
            {
              ...committed,
              result: {
                ok: true,
                value: { kind: "commit" },
                detail: { committed: { patches: [{ op: "replace", path: "/mood", value: "calm" }], events: ["E1"] } },
              },
            },
          ]),
        ],
      },
    },
  }
  assert.deepEqual(recorded(recRow), {
    patches: [{ op: "replace", path: "/mood", value: "calm" }],
    events: ["E1"],
  })
  assert.deepEqual(digest(recRow, facts).pills, [{ text: "1" }])
})

test("direct calls separate motifs and dream roles, count ordinals per role, and parse motifs", () => {
  const rs = rows([call("narrate"), call("record"), call("direct"), { ...call("direct"), task: "dream" }], {
    proseStatus: "generated",
  })
  assert.equal(directRole(rs[2]), "motifs")
  assert.equal(directRole(rs[3]), "dream")
  assert.deepEqual(ordinals(rs), [undefined, undefined, undefined, undefined])

  const rerun = rows([call("narrate"), call("direct"), call("direct")], { proseStatus: "generated" })
  assert.deepEqual(ordinals(rerun), [undefined, 1, 2])

  const post = row({ phase: "direct", out: { motifs: ["白纱", "烛光"] } })
  assert.deepEqual(directed(post), { motifs: ["白纱", "烛光"] })
  assert.deepEqual(digest(post, facts), { pills: [{ word: "motifs", n: 2 }] })
  assert.deepEqual(directed(row({ phase: "direct", out: {} })), {})

  const dream = row({
    phase: "direct",
    task: "dream",
    out: { notes: [{ key: "地点/钟楼", body: "雾已落满钟楼阶梯。" }] },
  })
  assert.equal(directRole(dream), "dream")
  assert.deepEqual(directed(dream), { notes: [{ key: "地点/钟楼", body: "雾已落满钟楼阶梯。" }] })
  assert.deepEqual(digest(dream, facts), { pills: [{ word: "notes", n: 1 }] })
})

test("a direct call filed under a task this client does not know reads by the name it was filed under, as stored", () => {
  // the call log outlives its jobs (session.ts `Call.task`): no motifs or notes are guessed out of its answer
  const gone = { ...call("direct"), task: "fold-v0", out: { folded: "雾里的渡口。" } }
  const rs = rows([call("narrate"), call("direct"), gone, gone], { proseStatus: "generated" })
  assert.deepEqual(rs.map(directRole), [undefined, "motifs", "fold-v0", "fold-v0"])
  assert.deepEqual(ordinals(rs), [undefined, undefined, 1, 2], "counted apart from motifs, by its own name")
  const line = flat(chain(rs, { landed: true, untold: false })).find((l) => l.of.kind === "call" && l.of.row === rs[2])
  assert.deepEqual(line?.of.kind === "call" && line.of.role, "fold-v0")
  assert.equal(directed(rs[2]), undefined, "its answer is not read as one of the known jobs'")
  assert.deepEqual(digest(rs[2], facts), { pills: [] })
})

test("raw probe results stay observations, and only the accepted native commit supplies the result", () => {
  const input = { deliver: ["card:a", "card:a"] }
  const refused = {
    ...tool,
    name: "commit",
    input: { deliver: ["missing"] },
    result: { ok: false as const, code: "invalid_commit", message: "unavailable" },
  }
  const accepted = {
    ...tool,
    name: "commit",
    input,
    result: { ok: true as const, value: { committed: true } },
  }
  const trace = [step([refused]), step([accepted], 1)]
  const out = { status: "completed", trace }
  assert.deepEqual(committedValue(out), input)
  assert.equal(recovered(row({ phase: "lookup", out })), 1)
  assert.equal(shownResult(refused), "invalid_commit\nunavailable")
  assert.equal(shownResult(accepted), "")
  assert.deepEqual(stepOps({ index: 0, messages: [], calls: [refused, accepted] }), [
    { kind: "op", verb: "commit", error: "invalid_commit" },
    { kind: "op", verb: "commit" },
  ])
  for (const value of [null, 0, false, [{ key: "人物" }], { notes: [] }, { kind: "commit", value: input }]) {
    const probe = {
      ...inspected,
      result: { ok: true as const, value, detail: { ...inspected.result.detail, probe: true } },
    }
    const detail = runCodeDetail(probe)!
    assert.equal(detail.kind, "inspect")
    assert.deepEqual(detail.value, value)
    assert.equal(detail.calls.length, 1)
    assert.equal(committedValue({ status: "completed", trace: [step([probe]), step([refused], 1)] }), undefined)
  }
  const wrappedInspect = {
    ...inspected,
    result: {
      ok: true as const,
      value: { kind: "inspect", value: [{ key: "人物" }] },
      detail: { ...inspected.result.detail, probe: true },
    },
  }
  assert.deepEqual(runCodeDetail(wrappedInspect)!.value, [{ key: "人物" }])
})

test("agent prose, edits and theater summaries come from the accepted terminal input", () => {
  const out = (name: string, input: unknown) => ({
    status: "completed",
    trace: [
      step([
        { ...tool, name, input, result: { ok: true, value: {} } },
        { ...tool, name: "lore_read", status: "aborted" },
      ]),
    ],
  })
  const narrated = row({ phase: "narrate", out: out("deliver", { text: "门开了。风进来。" }) })
  assert.equal(digest(narrated, facts).line, "门开了。")
  assert.equal(rowHits(narrated, "风"), 1)
  const edited = row({
    phase: "polish",
    msgs: [usr('<target id="hit-1">甲。</target>')],
    out: out("commit", { "hit-1": "甲！" }),
  })
  assert.equal(polishPairs(edited.call)[0].after, "甲！")
  const theater = row({ phase: "record", product: "mood", out: out("commit", { mood: "雨停了。" }) })
  assert.equal(digest(theater, facts).line, "雨停了。")
})

test("a stopped tool loop shows the reader's prefix even without a complete tool input", () => {
  for (const status of ["stopped", "cancelled", "budget_exhausted"]) {
    const out = { status, trace: [], deliveredText: "Rain." }
    const [row] = rows([{ ...call("narrate"), out }], { proseStatus: "truncated" })
    if (status !== "budget_exhausted") assert.equal(row.status, "stopped")
    assert.equal(committedValue(out), "Rain.")
    assert.equal(digest(row, facts).line, "Rain.")
    assert.equal(digest(row, facts).pills[0]?.tone, "warn")
  }
})

test("indexHits matches lineHits, allHits, and defaultView across nested record, call, and step trees", () => {
  const multiPartMsg = {
    role: "assistant" as const,
    content: [
      { type: "text" as const, text: "Check a.b and [tag]+" },
      {
        type: "tool-call" as const,
        toolCallId: "m1",
        toolName: "lore_read",
        input: { target: "a.b" },
      },
      {
        type: "tool-result" as const,
        toolCallId: "m1",
        toolName: "lore_read",
        output: { value: { note: "A.B in result" } },
      },
    ],
  } as Call["msgs"][number]
  assert.equal(textOf(multiPartMsg), textOf(multiPartMsg))

  const stepPayload = { marker: "A.B", count: 2 }
  assert.equal(shownValue(stepPayload), shownValue(stepPayload))

  const lookupStep = {
    ...step([
      {
        ...inspected,
        input: { code: 'return { kind: "inspect", value: "a.b" }' },
        result: {
          ok: true as const,
          value: { kind: "inspect", value: stepPayload },
          detail: { calls: [{ name: "lore.search", status: "ok", ms: 2 }], console: ["log [tag]+"] },
        },
      },
      {
        ...tool,
        name: "lore_read",
        input: stepPayload,
        result: { ok: false as const, code: "missing_item", message: "no a.b here" },
      },
    ]),
    response: [
      {
        role: "assistant" as const,
        content: [
          { type: "reasoning" as const, text: "Think about (foo) and A.B" },
          { type: "text" as const, text: "Done." },
        ],
      },
    ],
  }
  const recordStep = {
    ...step([
      {
        ...committed,
        result: {
          ok: true as const,
          value: { kind: "commit" },
          detail: { calls: [], console: ["record a.b"], committed: { patches: [], events: [] } },
        },
      },
    ]),
  }
  const rs = rows(
    [
      {
        ...call("lookup"),
        msgs: [multiPartMsg],
        tool: { name: "deliver", description: "Story context for (foo)", param: "text" },
        out: { status: "completed", trace: [lookupStep] },
      },
      {
        ...call("narrate"),
        msgs: [usr("prompt without match")],
        out: "Prose answer mentioning A.B once and (foo) twice (FOO).",
      },
      {
        ...call("record"),
        msgs: [sys("record request")],
        out: { status: "completed", trace: [recordStep] },
      },
    ],
    { proseStatus: "generated" },
  )
  const lines = chain(rs, { landed: true, untold: true, notes: true })
  const flattened = flat(lines)

  for (const q of ["", "a.b", "[tag]+", "(foo)", "missing_item", "nonexistent"]) {
    const idx = indexHits(lines, q)
    const expectedFirst = flattened.find((l) => lineHits(l, q) > 0)
    assert.equal(idx.first?.id, expectedFirst?.id, `first mismatch for query ${JSON.stringify(q)}`)
    for (const line of flattened) {
      assert.equal(idx.own.get(line.id) ?? 0, lineHits(line, q), `own mismatch on ${line.id} for ${JSON.stringify(q)}`)
      assert.equal(idx.all.get(line.id) ?? 0, allHits(line, q), `all mismatch on ${line.id} for ${JSON.stringify(q)}`)
      if (line.of.kind === "call") {
        assert.equal(
          idx.request.has(line.id) ? "prompt" : "result",
          defaultView(line.of.row, q),
          `defaultView mismatch on ${line.id} for ${JSON.stringify(q)}`,
        )
      }
    }
  }

  // Empty query returns empty index
  const empty = indexHits(lines, "")
  assert.equal(empty.own.size, 0)
  assert.equal(empty.all.size, 0)
  assert.equal(empty.request.size, 0)
  assert.equal(empty.first, undefined)

  // Literal regex character does not act as wildcard
  assert.equal(indexHits(lines, "a.b").own.get("call:1"), 1)
  assert.equal(indexHits(lines, "aXb").own.size, 0)
})
