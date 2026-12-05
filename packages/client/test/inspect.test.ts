import { test } from "vite-plus/test"
import { EntityId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { nativeTrace } from "../src/inspect.ts"
// The pipeline projection: only the calls that ran, the second-draft loop and a stop read off the order, the drafts
// folded into trays, a request split into regions at its cache breakpoints, one turn's totals.
import assert from "node:assert/strict"
import {
  cached,
  count,
  defaultView,
  digest,
  firstSentence,
  above,
  allHits,
  asAsked,
  busy,
  chain,
  flat,
  labelOf,
  landing,
  lineHits,
  reasoning,
  recorded,
  recovered,
  said,
  unfolded,
  writes,
  type Line,
  ordinals,
  polishPairs,
  precheck,
  regions,
  rowHits,
  rows,
  stepOps,
  totals,
  type Call,
  type Facts,
} from "../src/inspect.ts"

const usage = { input: 100, output: 10, cacheRead: 50, cacheWrite: 0 }
const call = (phase: Call["phase"], ms = 1): Call => ({ kind: "call", phase, msgs: [], out: {}, usage, ms })
const shape = (rs: ReturnType<typeof rows>) =>
  rs.map((r) => [r.phase, r.status, r.draft].filter((x) => x !== undefined))

// a chat card's turn: narrate and record only, two rows; the other stages are not drawn
const chat = [call("narrate"), call("record")]
test("a plain turn shows narrate and record", () => {
  assert.deepEqual(shape(rows(chat, { end: "end" })), [
    ["narrate", "ok"],
    ["record", "ok"],
  ])
})

test("the correction rewrite: check fails into a second narrate, both drafts numbered, each draft one tray", () => {
  const rewrite = rows(
    [
      call("lookup"),
      call("decide"),
      call("direct"),
      call("narrate"),
      call("check"),
      call("narrate"),
      call("check"),
      call("record"),
    ],
    { end: "end" },
  )
  assert.deepEqual(shape(rewrite), [
    ["lookup", "ok"],
    ["decide", "ok"],
    ["direct", "ok"],
    ["narrate", "ok", 1],
    ["check", "failed", 1],
    ["narrate", "ok", 2],
    ["check", "ok", 2],
    ["record", "ok"],
  ])
  const drafted = chain(rewrite, { landed: true, untold: true })
  assert.deepEqual(outline(drafted), [
    "input",
    "call:0",
    "call:1",
    "call:2",
    ["draft:1", ["call:3", "call:4"]],
    ["draft:2", ["call:5", "call:6"]],
    ["record:7", ["call:7"]],
    "untold",
  ])
  assert.deepEqual(
    drafted.flatMap((l) => (l.of.kind === "draft" ? [l.of.failed] : [])),
    [true, false],
  )
  // it opens on the record, the kept draft unfolded and the discarded one folded; a line's branches, outermost first
  assert.equal(landing(drafted), "record:7")
  assert.deepEqual(unfolded(drafted), ["draft:2", "record:7"])
  assert.deepEqual(above(drafted, "call:4"), ["draft:1"])
  assert.deepEqual(above(drafted, "input"), [])
})

const outline = (lines: readonly Line[]): unknown[] => lines.map((l) => (l.kids ? [l.id, outline(l.kids)] : l.id))

const none = { landed: false, untold: false }

test("a stop mid-prose: the narrate is where the player halted, check never ran, record did; one draft, no tray", () => {
  const stopped = rows([call("lookup"), call("narrate"), call("record")], { end: "stopped" })
  assert.deepEqual(shape(stopped), [
    ["lookup", "ok"],
    ["narrate", "stopped"],
    ["record", "ok"],
  ])
  assert.ok(chain(stopped, none).every((l) => l.of.kind !== "draft"))
})

test("without a record it opens on the prose; with no calls kept, on what the node keeps, else on the input", () => {
  assert.equal(landing(chain(rows([call("lookup"), call("narrate")], { end: "stopped" }), none)), "call:1")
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
    { end: "end" },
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

test("a decide request: head, then the ledger and the input unmarked", () => {
  assert.deepEqual(
    regions([sys("frame", true), usr("go")]).map((r) => r.name),
    ["Head", "Input"],
  )
})

test("check and record: no breakpoints, all input", () => {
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
  const [hit] = rows([{ ...call("narrate"), msgs: [usr("a.b"), sys("A.B")], out: "and a.b" }], { end: "end" })
  assert.equal(rowHits(hit, "a.b"), 3)
  assert.equal(rowHits(hit, ""), 0)
  assert.equal(rowHits(rows([call("record")], { end: "end" })[0], "a.b"), 0)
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
    events: [
      { kind: "request", step: 0, messages: [] },
      { kind: "tool", step: 0, call: tool },
    ],
  })!
  assert.equal(cancelled.status, "cancelled")
  assert.equal(cancelled.steps[0].calls[0].toolCallId, "t1")
  assert.equal(cancelled.budget!.maxSteps, 3)
  assert.equal(nativeTrace("text"), undefined)
  assert.deepEqual(nativeTrace({ status: "completed", trace: [] })!.steps, [])
})

const tool = {
  toolCallId: "t1",
  name: "read_context",
  input: { resourceId: "pack:p/guide" },
  result: { ok: false, code: "stale", message: "refresh" },
  replayed: false,
  ms: 1,
}

// ───────── heads ─────────
const facts: Facts = {
  beats: [{ next: "talk" }, { next: "steal", chance: 0.65 }],
  checks: [{ action: "steal", chance: 0.65, roll: 0.32, hit: true }],
  must: ["a", "b"],
  product: (id) =>
    id === "mood"
      ? { id: ProductId.make(id), label: "心情", shape: { kind: "text" }, role: "world", from: "card" }
      : undefined,
  fields: (a) => (a["affinity"] ? ["好感度"] : []),
}

const row = (c: Partial<Call>, end: "end" | "stopped" = "end") =>
  rows([{ ...call(c.phase ?? "narrate"), ...c }], { end })[0]

test("the ordinal only when a stage ran twice; a pre-check counts apart from its LLM call", () => {
  // the ordinal only when a stage ran twice; a pre-check counts apart from its LLM call, lookup's apart from check's
  assert.deepEqual(
    ordinals(
      rows(
        [
          { ...call("lookup"), via: "decision" },
          call("lookup"),
          call("narrate"),
          { ...call("check"), via: "decision" },
          call("check"),
          call("narrate"),
        ],
        { end: "end" },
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

test("decide: the judged beat's action, toned by the roll, the roll / chance in grey", () => {
  // decide: the judged beat's action, toned by the roll, the roll / chance in grey; an unjudged beat its action alone
  assert.deepEqual(digest(row({ phase: "decide" }), 1, facts), {
    pills: [{ text: "steal", tone: "ok" }],
    note: "0.32 / 65%",
  })
  assert.deepEqual(digest(row({ phase: "decide" }), 0, facts), { pills: [{ text: "talk" }] })
  const main = row({ phase: "record" })
  const options = row({ phase: "record", product: "options", out: { options: ["a", "b"] } })
  const inner = row({ phase: "record", product: "inner", out: { inner: "他想。走。" } })
  assert.deepEqual(ordinals([main, options, inner]), [undefined, undefined, undefined])
  assert.deepEqual(ordinals([main, options, inner, { ...inner }]), [undefined, undefined, 1, 2])
  assert.deepEqual(digest(options, 0, facts), { pills: [{ text: "2" }] })
  assert.deepEqual(digest(inner, 0, facts), { pills: [], line: "他想。" })
  // direct: must, then may lighter; nothing when the brief is empty
  assert.deepEqual(digest(row({ phase: "direct", out: { must: ["a"], may: ["c"], tone: "x" } }), 0, facts).pills, [
    { text: "a" },
    { text: "c", tone: "soft" },
  ])
  assert.deepEqual(digest(row({ phase: "direct", out: {} }), 0, facts).pills, [])
  // narrate: the first sentence; a stopped prose one amber pill
  assert.deepEqual(digest(row({ phase: "narrate", out: "门开了。风进来。" }, "stopped"), 0, facts), {
    pills: [{ word: "stopped", tone: "warn" }],
    line: "门开了。",
  })
  // check: nothing on pass, red pills for the missed must and broken rules
  assert.deepEqual(digest(row({ phase: "check", out: { fired: ["a", "b"], violated: [] } }), 0, facts).pills, [])
  assert.deepEqual(digest(row({ phase: "check", out: { fired: ["a"], violated: ["no magic"] } }), 0, facts).pills, [
    { text: "b", tone: "bad" },
    { text: "no magic", tone: "bad" },
  ])
  assert.deepEqual(pre({ lines: [], verdict: "pass" }), [{ word: "precheck" }])
  assert.deepEqual(pre({ lines: [], verdict: "escalate", error: "blocked:x" }), [
    { word: "precheck", tone: "bad", hint: "blocked:x" },
    { word: "escalate" },
  ])
  assert.deepEqual(pre({ lines: [], verdict: "pass", delivered: ["李鹤。", "刺青。"] }, "lookup"), [
    { word: "precheck" },
    { text: "李鹤。" },
    { text: "刺青。" },
  ])
  assert.deepEqual(precheck({ lines: checked, verdict: "escalate" }, "check"), {
    lines: checked,
    escalate: true,
    delivered: [],
  })
  // a choice's option, a score on its scale and a line's own thresholds come through (#314); old rows read as before
  const typed = [
    { label: "warmth", p: 0.9, band: [0.75, 0.75] as const, choice: "close" },
    { label: "tone", p: null, score: { value: 3.2, scale: 4 } },
  ]
  assert.deepEqual(precheck({ lines: typed, verdict: "pass" }, "record").lines, typed)
  // lookup's: the 12 highest, highest first, the delivered ones marked
  const many = Array.from({ length: 20 }, (_, i) => ({
    label: `e${i}`,
    p: i / 20,
    ...(i >= 18 && { read: true as const }),
  }))
  const looked = precheck({ lines: many, verdict: "pass", delivered: ["e19", "e18"] }, "lookup")
  assert.equal(looked.lines.length, 12)
  assert.deepEqual(looked.lines.slice(0, 3), [
    { label: "e19", p: 0.95, read: true },
    { label: "e18", p: 0.9, read: true },
    { label: "e17", p: 0.85 },
  ])
  // polish: the sentences that came back changed
  const polished = row({
    phase: "polish",
    msgs: [usr('<target id="hit-1">甲。</target><target id="hit-2">乙。</target>')],
    out: { "hit-1": "甲！", "hit-2": "乙。" },
  })
  assert.deepEqual(digest(polished, 0, facts).pills, [{ word: "sentences", n: 1 }])
  const lookup = row({
    phase: "lookup",
    out: { status: "completed", value: "", trace: [step([searched]), step([read], 1)] },
  })
  assert.deepEqual(digest(lookup, 0, facts).pills, [{ text: "竹林" }])
  assert.deepEqual(stepOps(step([searched, read]) as never, facts), [
    { kind: "search", query: "竹林 剑", n: 2 },
    { kind: "read", titles: ["竹林"] },
  ])
  const record = row({
    phase: "record",
    out: {
      status: "completed",
      value: {
        changes: [{ kind: "patch_record", product: "mood", patch: {}, prev: {} }],
        products: { notes: "x", empty: "" },
        answers: {},
      },
      trace: [],
    },
  })
  assert.deepEqual(digest(record, 0, facts).pills, [{ text: "心情" }, { text: "notes" }])
  const ops = [
    { ...searched, name: "patch_mood", toolCallId: "p", result: { ok: true, value: { changed: true } } },
    { ...searched, name: "finish_record", toolCallId: "f", result: { ok: true, value: {} } },
    { ...searched, name: "insert_npc", toolCallId: "i", result: { ok: false, code: "invalid_change", message: "" } },
  ]
  assert.deepEqual(stepOps(step(ops) as never, facts), [
    { kind: "op", verb: "patch", target: "心情" },
    { kind: "op", verb: "insert", target: "npc", error: "invalid_change" },
  ])
  assert.deepEqual(digest(row({ phase: "lookup", out: { status: "budget_exhausted", trace: [] } }), 0, facts).pills, [
    { word: "exhausted", tone: "warn" },
  ])
  assert.deepEqual(
    stepOps(step([finish({ changes: [], products: { mood: "x" }, answers: { affinity: "warm" } })]) as never, facts),
    [{ kind: "wrote", names: ["好感度", "心情"] }],
  )
  assert.deepEqual(stepOps(step([]) as never, facts), [])
  // a failed call (its `fault`, filed with the node it failed under) is a failed row with the failed pill; a fast pass's
  // failure stays an escalation, its own row reading the precheck
  {
    const fault = { code: "upstream" as const, message: "invalid x-api-key", status: 401 }
    const failed: Call = { ...call("record"), out: undefined, fault, model: "m" }
    const decision: Call = {
      ...call("check"),
      via: "decision",
      out: { lines: [], verdict: "escalate", error: "x" },
      fault: { code: "upstream", message: "x" },
    }
    assert.deepEqual(shape(rows([call("narrate"), decision, call("check"), failed], { end: "end" })), [
      ["narrate", "ok"],
      ["check", "ok"],
      ["check", "ok"],
      ["record", "failed"],
    ])
    assert.deepEqual(digest(rows([failed], { end: "end" })[0], 0, facts).pills, [{ word: "failed", tone: "bad" }])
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
  assert.deepEqual(recorded(record)!.products, { notes: "x", empty: "" })
  assert.equal(recorded(row({ phase: "record", out: { status: "budget_exhausted", trace: [] } })), undefined)
  assert.equal(recorded(inner), undefined)
})

// the pre-check (one shape for both stages): its pill, the hand-over only on escalate, lookup's delivered titles
const pre = (out: unknown, phase: Call["phase"] = "check") =>
  digest(row({ phase, via: "decision", out }), 0, facts).pills

// check's lines in their order
const checked = [
  { label: "no magic", p: 0.1 },
  { label: "a", p: null },
]

// the tool stages: lookup's titles read, record's products written by their shown names, an abnormal status first
const step = (calls: unknown[], i = 0) => ({ index: i, messages: [], calls, ms: 900 })

const searched = {
  toolCallId: "s",
  name: "search_context",
  input: { query: "竹林 剑", scope: "all" },
  result: { ok: true, value: [{}, {}] },
  replayed: false,
  ms: 0,
}

const read = {
  toolCallId: "r",
  name: "read_context",
  input: { refs: ["x", "y"] },
  result: {
    ok: true,
    value: [
      { resourceId: "x", title: "竹林" },
      { resourceId: "y", resident: true },
    ],
  },
  replayed: false,
  ms: 1,
}

// finish_record is what it wrote (fields a readout moved first); a step that did nothing has no items
const finish = (value: unknown) => ({
  toolCallId: "f",
  name: "finish_record",
  input: {},
  result: { ok: true, value },
  ms: 0,
  replayed: false,
})

test("a product is what the call asked for, even after its declaration changed or went", () => {
  const asked = {
    id: ProductId.make("gone"),
    label: "旧名",
    shape: { kind: "text" },
    role: "theater",
    from: "pack-1",
  } as const
  const then = asAsked([row({ phase: "record", product: "gone", asks: [asked] })], facts)
  assert.equal(labelOf(then, "gone"), "旧名")
  assert.equal(labelOf(then, "mood"), "心情")
  assert.equal(labelOf(facts, "gone"), "gone")
})

test("what each change wrote over what was there", () => {
  const people = {
    id: ProductId.make("people"),
    shape: {
      kind: "table",
      columns: [
        { key: "name", type: "text" },
        { key: "mood", type: "text" },
      ],
    },
    role: "world",
    from: "card",
  } as const
  assert.deepEqual(
    writes(
      [
        { kind: "replace", product: "line", value: "b", prev: "a" },
        { kind: "replace", product: "scene", value: { light: 4, door: "open" }, prev: { light: 7, fog: true } },
        {
          kind: "patch_record",
          product: "scene",
          patch: { at: { hour: 2 }, light: 4 },
          prev: { at: { hour: 1, day: 3 }, light: 4 },
        },
        { kind: "insert_entity", collection: "people", entityId: EntityId.make("e1"), data: { name: "阿列" } },
        {
          kind: "patch_entity",
          collection: "people",
          entityId: EntityId.make("e1"),
          patch: { mood: "calm" },
          prev: { name: "阿列", mood: "wary" },
        },
        { kind: "patch_entity", collection: "other", entityId: EntityId.make("e2"), patch: { x: 1 }, prev: {} },
        { kind: "remove_entity", collection: "people", entityId: EntityId.make("e1"), prev: { name: "阿列" } },
      ],
      (id) => (id === "people" ? people : undefined),
    ),
    [
      { product: "line", verb: "replace", whole: { was: "a", now: "b" } },
      {
        product: "scene",
        verb: "replace",
        deltas: [
          { key: "light", was: 7, now: 4 },
          { key: "door", now: "open" },
          { key: "fog", was: true },
        ],
      },
      {
        product: "scene",
        verb: "patch",
        deltas: [
          { key: "at.hour", was: 1, now: 2 },
          { key: "light", now: 4 },
        ],
      },
      { product: "people", verb: "insert", deltas: [{ key: "name", now: "阿列" }] },
      { product: "people", verb: "patch", entity: "阿列", deltas: [{ key: "mood", was: "wary", now: "calm" }] },
      { product: "other", verb: "patch", entity: "e2", deltas: [{ key: "x", now: 1 }] },
      { product: "people", verb: "remove", deltas: [{ key: "name", was: "阿列" }] },
    ],
  )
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
