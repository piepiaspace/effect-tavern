import { test } from "vite-plus/test"
import type { FakeCall, Message } from "@effect-tavern/provider"
import assert from "node:assert/strict"
import type { Hat, Msg, Slotted } from "../src/fragment.ts"
import { CardId, HatId, ResourceId } from "../src/ids.ts"
import { request, requestDetailed, worldBlock, type Ask, type Common } from "../src/request.ts"
import { readStage } from "../support/script.ts"

const frame: Slotted[] = [
  { label: "language", id: "language", role: "system", text: "Write in Chinese." },
  { label: "persona", id: "persona", persona: { name: "张三" }, role: "system", text: "" },
  { label: "setting", id: "setting", role: "system", text: "边境小镇。" },
  { id: "pov", role: "system", text: "用第二人称写玩家。" },
]
const fiction: Msg[] = [{ role: "system", text: "A: swordsman" }]
const reply: Msg = {
  role: "assistant",
  text: "PROSE#1",
  parts: [
    { type: "reasoning", text: "R" },
    { type: "text", text: "PROSE#1" },
  ],
}
const history: Msg[] = [{ role: "user", text: "hello" }, reply]
const open = [
  { id: "li", text: "B is Li." },
  { id: "echo", text: "E2, with a comma" },
]
const drawn = { text: "我拔剑。", note: "虚晃一招" }

const asks: Record<Ask["stage"], Ask> = {
  lookup: {
    stage: "lookup",
    ledger: [],
    context: [
      {
        resourceId: ResourceId.make("card:friend"),
        revision: "v1",
        title: "Friend",
        text: "Li's friend.",
        source: "card",
        residency: "window",
      },
    ],
    catalog: "Available (1, complete):\ncard:li Li.",
  },
  decide: {
    stage: "decide",
    ledger: [{ role: "system", text: "hello → -" }],
    state: '{"hp":40}',
    menu: ["strike: attack B", "talk: talk"],
  },
  direct: { stage: "direct", ledger: [], rules: ["B does not die"], open, events: ["strike:hit"] },
  narrate: {
    stage: "narrate",
    fiction,
    history,
    summarized: false,
    told: [{ title: "Li", text: "A's lost friend." }],
    outcome: ["strike:hit"],
    current: "Current: scene=place: P",
    must: [open[0]],
    may: [open[1]],
    tone: "quiet",
    correction: "rule",
  },
  check: { stage: "check", rules: ["B does not die"], open, must: ["li"], prose: "PROSE#2" },
  polish: {
    stage: "polish",
    guide: ["- cliche: stock image"],
    prose: 'A. <target id="hit-1" tags="cliche" hits="指节发白">指节发白。</target>B.',
  },
  record: {
    stage: "record",
    tools: true,
    known: "Known: N1",
    current: "Current: scene=place: P",
    asks: ["notes: Notes are the record", "options: Four things"],
    questions: ["warmth: how A treated the player [cold: cold | flat: indifferent]"],
    prose: "PROSE#2",
  },
}
const stages = Object.keys(asks) as Ask["stage"][]
const offStages = stages.filter((s) => s !== "narrate")
const bareNarrate: Extract<Ask, { stage: "narrate" }> = {
  stage: "narrate",
  fiction: [],
  history: [],
  summarized: false,
  told: [],
  outcome: [],
  must: [],
  may: [],
}

const c = (input: Common["input"]): Common => ({ frame, input })
const text = (m: Message) =>
  typeof m.content === "string" ? m.content : m.content.map((p) => ("text" in p ? p.text : "")).join("")
const roles = (ms: Message[]) => ms.map((m) => m.role).join(" ")
const doc = (ms: Message[]) => ms.map(text).join("\n")
const marks = (ms: Message[]) =>
  ms
    .map((m, i) =>
      (m.providerOptions?.anthropic as { cacheControl?: unknown } | undefined)?.cacheControl !== undefined ? i : -1,
    )
    .filter((i) => i >= 0)
const cc = (m: Message) => (m.providerOptions!.anthropic as { cacheControl: { ttl?: string } }).cacheControl
const allStages = (input: Common["input"]) =>
  Object.fromEntries(stages.map((s) => [s, request(c(input), asks[s])])) as Record<Ask["stage"], Message[]>

test("worldBlock renders persona and world entries and returns empty string when empty", () => {
  assert.equal(worldBlock([]), "")
  const rendered = worldBlock([frame[1], frame[2]])
  assert.match(rendered, /^<world>\n<!--[^\n]+-->\n/)
  assert.ok(rendered.endsWith("\n</world>"))
  assert.ok(rendered.includes('<persona role="player_character">\n<name>张三</name>\n</persona>'))
  assert.ok(rendered.includes("边境小镇。"))
  assert.ok(rendered.indexOf("<persona") < rendered.indexOf("边境小镇。"))
})

test("stage skeletons, authored head order, and visibility boundaries", () => {
  // Bare narrate produces only the player's user message.
  const bare = request({ frame: [], input: { text: "Read this." } }, bareNarrate)
  assert.deepEqual(
    bare.map((m) => [m.role, text(m)]),
    [["user", "Read this."]],
  )

  const line = allStages(drawn)

  // Narrate opens with <standing_context> (no off-stage role message or reference comment) then <fiction>.
  assert.match(text(line.narrate[0]), /^<standing_context>\n<item title="language">\nWrite in Chinese\.\n<\/item>/)
  assert.ok(text(line.narrate[0]).includes('<persona role="player_character">\n<name>张三</name>\n</persona>'))
  assert.ok(text(line.narrate[0]).includes('<item title="setting">\n边境小镇。\n</item>'))
  assert.ok(text(line.narrate[0]).includes("<item>\n用第二人称写玩家。\n</item>"))
  assert.equal(text(line.narrate[1]), "<fiction>\nA: swordsman\n</fiction>")

  // Single-item frame produces no extra shells.
  const single = request({ ...c({ text: "x" }), frame: [frame[0]] }, asks.narrate)
  assert.equal(
    text(single[0]),
    '<standing_context>\n<item title="language">\nWrite in Chinese.\n</item>\n</standing_context>',
  )

  // Off-stage passes share a system role framing message + read-only <standing_context>, and end with a single user message.
  const roleHeader = text(line.lookup[0])
  assert.ok(roleHeader.length > 0 && !roleHeader.includes("<standing_context>"))
  assert.ok(!doc(line.narrate).includes(roleHeader))
  for (const s of offStages) {
    const ms = line[s]
    assert.ok(ms.slice(0, -1).every((m) => m.role === "system") && ms.at(-1)!.role === "user", s)
    assert.equal(text(ms[0]), roleHeader, s)
    assert.match(text(ms[1]), /^<standing_context>\n<!--[^\n]+-->\n/, s)
    assert.ok(text(ms[1]).includes("用第二人称写玩家"), s)
  }

  // Only narrate sees card fiction and transcript history.
  for (const s of stages) {
    assert.equal(doc(line[s]).includes("A: swordsman"), s === "narrate", s)
    assert.equal(doc(line[s]).includes("PROSE#1"), s === "narrate", s)
  }

  // Empty frame omits <standing_context> and places the cache breakpoint on the off-stage role message.
  for (const s of offStages) {
    const emptyFrame = request({ ...c({ text: "x" }), frame: [] }, asks[s])
    assert.equal(text(emptyFrame[0]), roleHeader, s)
    assert.ok(!doc(emptyFrame).includes("<standing_context>"), s)
    assert.deepEqual(marks(emptyFrame), [0], s)
  }

  // Authored head order: consecutive system fiction merges, user/assistant fiction stays in place, hat head follows.
  const authoredFiction: Msg[] = [
    { role: "system", text: "F1" },
    { role: "system", text: "F2" },
    { role: "user", text: "U-EX" },
    { role: "assistant", text: "A-EX" },
    { role: "system", text: "F3" },
  ]
  const authoredHat: Hat = {
    id: HatId.make("h"),
    name: "H",
    narrate: {
      head: [
        { role: "user", text: "HEAD-U" },
        { role: "system", text: "HEAD-SYS" },
      ],
    },
  }
  const authored = request(c({ text: "x" }), { ...asks.narrate, fiction: authoredFiction } as Ask, { hat: authoredHat })
  assert.deepEqual(
    authored.slice(1, 7).map((m) => [m.role, text(m)]),
    [
      ["system", "<fiction>\nF1\n\nF2\n</fiction>"],
      ["user", "U-EX"],
      ["assistant", "A-EX"],
      ["system", "<fiction>\nF3\n</fiction>"],
      ["user", "HEAD-U"],
      ["system", "HEAD-SYS"],
    ],
  )
  assert.equal(marks(authored)[0], 6)
  for (const s of offStages) {
    assert.doesNotMatch(doc(request(c(drawn), asks[s], { hat: authoredHat })), /HEAD-U|HEAD-SYS|A: swordsman/)
  }
})

test("narrate turn message ordering, recalled entry privacy, omissions, and correction", () => {
  const narrate = request(c(drawn), asks.narrate)
  assert.equal(roles(narrate), "system system user assistant user system system")
  assert.equal(text(narrate[4]), "我拔剑。")

  // Turn message sits directly after player input with sections in fixed order.
  const turn = text(narrate[5])
  assert.match(turn, /^<!--[^\n]+-->\n\n<recalled_context>/)
  const iRecalled = turn.indexOf("<recalled_context>")
  const iState = turn.indexOf("<turn_state>")
  const iDir = turn.indexOf("<stage_directions>")
  assert.ok(iRecalled < iState && iState < iDir)
  assert.ok(turn.includes('<entry title="Li">\nA\'s lost friend.\n</entry>'))
  assert.ok(turn.includes("Outcome: strike:hit\nCurrent: scene=place: P"))
  assert.ok(turn.includes("MUST reveal: B is Li.\nMAY reveal: E2, with a comma\nTone: quiet\nPlayer note: 虚晃一招"))
  assert.ok(!/revision=|\[li|supersedes/.test(doc(narrate)))

  // Correction sits in its own system message after the turn message.
  const corr = text(narrate[6])
  assert.match(corr, /^<correction>\n[\s\S]+\nrule\n<\/correction>$/)

  // Untitled recalled entry omits the title attribute.
  const untitled = request(c({ text: "x" }), {
    ...bareNarrate,
    told: [{ title: "", text: "Li is A's friend. He is gone." }],
  })
  assert.ok(
    text(untitled.at(-1)!).includes(
      "<recalled_context>\n<entry>\nLi is A's friend. He is gone.\n</entry>\n</recalled_context>",
    ),
  )

  // Omission boundaries: no told -> starts with <turn_state>; only told -> no state/directions; none -> no turn message.
  const noTold = request(c({ text: "x" }), { ...asks.narrate, told: [] } as Ask)
  assert.match(text(noTold[5]), /^<!--[^\n]+-->\n\n<turn_state>\n/)
  assert.ok(!text(noTold[5]).includes("<recalled_context>"))

  const onlyTold = request(c({ text: "x" }), { ...bareNarrate, told: [{ title: "Li", text: "A's lost friend." }] })
  assert.ok(text(onlyTold.at(-1)!).includes("<recalled_context>"))
  assert.ok(!text(onlyTold.at(-1)!).includes("<turn_state>"))
  assert.ok(!text(onlyTold.at(-1)!).includes("<stage_directions>"))

  assert.equal(roles(request(c({ text: "x" }), { ...bareNarrate, fiction })), "system system user")
})

test("off-stage stage-specific sections, omissions, and readStage compatibility", () => {
  const line = allStages(drawn)

  // lookup: recalled_context with revision metadata, catalog after resident context, player note, <input> + task
  const lookupRef = text(line.lookup[2])
  assert.ok(lookupRef.includes('[card:friend revision=v1]\n<entry title="Friend">\nLi\'s friend.\n</entry>'))
  assert.ok(lookupRef.indexOf("</recalled_context>") < lookupRef.indexOf("Available (1, complete):"))
  assert.ok(lookupRef.includes("Player note: 虚晃一招"))
  assert.match(text(line.lookup[3]), /^<input>\n我拔剑。\n<\/input>\n\n\S/)

  // decide: ledger + state/actions; summary leads ledger as <story_summary>
  assert.equal(
    text(line.decide[2]),
    '<ledger>\nhello → -\n</ledger>\n\n<state>\nState: {"hp":40}\nActions: strike: attack B | talk: talk\n</state>',
  )
  assert.match(text(line.decide[3]), /^<input>\n我拔剑。\n<\/input>\n\n\S/)
  const withSummary = request(c({ text: "x" }), {
    stage: "decide",
    ledger: [
      { role: "system", text: "Summary: N1", summaryRange: { from: 1, to: 2 } },
      { role: "system", text: "hello → -" },
    ],
    state: "{}",
    menu: [],
  })
  assert.ok(text(withSummary[2]).startsWith("<story_summary>\nSummary: N1\n</story_summary>\n\n<ledger>"))

  // direct: rules, open/events state, player note, <input> + task
  assert.equal(
    text(line.direct[2]),
    "<rules>\nB does not die\n</rules>\n\n<state>\nOpen: li=B is Li. | echo=E2, with a comma\nEvents: strike:hit\n</state>\n\nPlayer note: 虚晃一招",
  )
  assert.match(text(line.direct[3]), /^<input>\n我拔剑。\n<\/input>\n\n\S/)

  // check: rules + open/must state; guard-only turn omits <state> and Open/Must labels
  assert.equal(
    text(line.check[2]),
    "<rules>\nB does not die\n</rules>\n\n<state>\nOpen: li=B is Li. | echo=E2, with a comma\nMust: li\n</state>",
  )
  assert.match(text(line.check[3]), /^<draft>\nPROSE#2\n<\/draft>\n\n\S/)
  const guardOnly = request(c({ text: "我拔剑。" }), {
    ...(asks.check as Extract<Ask, { stage: "check" }>),
    open: [],
    must: [],
  })
  assert.equal(text(guardOnly[2]), "<rules>\nB does not die\n</rules>")
  assert.ok(!doc(guardOnly).includes("Open:") && !doc(guardOnly).includes("Must:"))

  // polish: <guide> omitted when empty, marked <draft> + task
  assert.equal(text(line.polish[2]), "<guide>\n- cliche: stock image\n</guide>")
  assert.match(text(line.polish[3]), /^<draft>\nA\. <target id="hit-1"[^>]*>指节发白。<\/target>B\.\n<\/draft>\n\n\S/)
  const noGuide = request(c({ text: "x" }), { ...(asks.polish as Extract<Ask, { stage: "polish" }>), guide: [] })
  assert.equal(noGuide.length, 3)
  assert.ok(!doc(noGuide).includes("<guide>\n"))

  // record: state above, <scene> with player line + prose, asks, optional tool/readout guidance, no <invoked_context>
  assert.equal(text(line.record[2]), "<state>\nKnown: N1\nCurrent: scene=place: P\n</state>")
  const recordUser = text(line.record[3])
  assert.ok(recordUser.startsWith("<scene>\nPlayer's line: 我拔剑。\n\nPROSE#2\n</scene>\n\n"))
  assert.ok(recordUser.includes("notes: Notes are the record\noptions: Four things"))
  assert.ok(recordUser.includes("Questions: warmth: how A treated the player [cold: cold | flat: indifferent]"))
  assert.ok(recordUser.includes("finish_record"), "record with tools: true includes finish_record tool guidance")
  assert.ok(!doc(line.record).includes("<invoked_context>"))

  // record with tools: false omits tool-calling guidance while preserving asks and questions.
  const noToolsRecord = request(c({ text: "我拔剑。" }), {
    ...(asks.record as Extract<Ask, { stage: "record" }>),
    tools: false,
  })
  assert.ok(!text(noToolsRecord.at(-1)!).includes("finish_record"))
  assert.ok(text(noToolsRecord.at(-1)!).includes("notes: Notes are the record\noptions: Four things"))

  // record without tools or questions appends nothing after asks; quiet record omits Questions.
  const quietRecord = request(c({ text: "x" }), { ...asks.record, questions: undefined, current: undefined } as Ask)
  assert.equal(quietRecord.length, 4)
  assert.ok(!doc(quietRecord).includes("Questions:"))
  for (const h of [undefined, [{ role: "assistant", text: "Earlier scene" }] as const]) {
    const plainRecord = request(c({ text: "go" }), {
      stage: "record",
      known: "",
      history: h,
      asks: ["options: Imagine what the player could do next."],
      prose: "Scene",
    })
    assert.equal(
      text(plainRecord.at(-1)!).split("</scene>\n\n").at(-1),
      "options: Imagine what the player could do next.",
    )
  }

  // support/script.ts readStage parses structured data lines back for every stage.
  const read = (s: Ask["stage"]) =>
    readStage({ prompt: line[s], responseFormat: s === "narrate" ? undefined : { type: "json", name: s } } as FakeCall)
  assert.equal(read("narrate").phase, "narrate")
  assert.equal(read("record").phase, "record")
  assert.equal(read("lookup").phase, "lookup")
  for (const s of ["lookup", "decide", "direct"] as const) assert.equal(read(s).subject, "我拔剑。", s)
  assert.equal(read("check").subject, "PROSE#2")
  assert.equal(read("record").subject, "Player's line: 我拔剑。\n\nPROSE#2")
  for (const s of ["direct", "check"] as const) {
    assert.deepEqual(read(s).open, ["li", "echo"], s)
    assert.deepEqual(read(s).rules, ["B does not die"], s)
  }
  assert.deepEqual(read("record").known, ["N1"])
  assert.deepEqual(read("record").asked, ["notes", "options"])
  assert.deepEqual(read("record").questions, [{ id: "warmth", options: ["cold", "flat"] }])
  assert.deepEqual(read("polish").targets, [["hit-1", "指节发白。"]])
})

test("player note routing and note-only input across stages", () => {
  const withBoth = allStages(drawn)
  for (const s of stages) {
    assert.equal(doc(withBoth[s]).includes("Player note:"), s === "lookup" || s === "direct" || s === "narrate", s)
  }

  const noteOnly = allStages({ text: "", note: "继续。" })
  for (const s of ["lookup", "decide", "direct"] as const) {
    assert.match(text(noteOnly[s].at(-1)!), /^<input>\n继续。\n<\/input>\n\n/, s)
  }
  assert.equal(text(noteOnly.narrate[4]), "继续。")
  assert.ok(!doc(noteOnly.narrate).includes("Player note:"))
  assert.match(text(noteOnly.record.at(-1)!), /^<scene>\nPROSE#2\n<\/scene>\n\n/)
})

test("no empty XML containers or bare comment messages in any stage", () => {
  const emptyTag = /<([a-z_]+)[^>]*>\n(?:<!--[^\n]*-->\n)?\n?<\/\1>/
  const bareComment = /^<!--[^\n]*-->$/
  const bareAsks: Ask[] = [
    { stage: "lookup", ledger: [], context: [], catalog: "Available (0, complete):" },
    { stage: "decide", ledger: [], state: "{}", menu: [] },
    { stage: "direct", ledger: [], rules: [], open: [], events: [] },
    bareNarrate,
    { stage: "check", rules: [], open: [], must: [], prose: "P" },
    { stage: "polish", guide: [], prose: "P" },
    { stage: "record", known: "", asks: [], prose: "P" },
  ]
  for (const common of [c(drawn), { frame: [], tail: [], input: { text: "x" } }]) {
    for (const a of [...stages.map((s) => asks[s]), ...bareAsks]) {
      for (const m of request(common, a)) {
        assert.ok(!emptyTag.test(text(m)), `${a.stage}: ${text(m)}`)
        assert.ok(!bareComment.test(text(m).trim()), `${a.stage}: bare comment`)
      }
    }
  }
})

test("cache breakpoints, head TTL, and reasoningBack", () => {
  const line = allStages(drawn)
  for (const s of offStages) assert.deepEqual(marks(line[s]), [1], s)
  assert.deepEqual(marks(line.narrate), [1, 3])

  const summarized = request(c({ text: "x" }), {
    ...asks.narrate,
    history: [{ role: "system", text: "Summary: N1" }, ...history],
    summarized: true,
  } as Ask)
  assert.deepEqual(marks(summarized), [1, 2, 4])
  assert.equal(text(summarized[2]), "<story_summary>\nSummary: N1\n</story_summary>")

  const wired = request(c({ text: "x" }), asks.narrate, { ttl: "1h", reasoningBack: true })
  assert.deepEqual([cc(wired[1]).ttl, cc(wired[3]).ttl], ["1h", undefined])
  assert.deepEqual(wired[3].content, reply.parts)
  assert.equal(line.narrate[3].content, "PROSE#1")
})

test("hats and player tail: slot ordering, stage isolation, blank omission, and structured entries", () => {
  // Empty hat and empty tail leave every stage identical.
  for (const s of stages) {
    assert.deepEqual(
      request({ ...c(drawn), tail: [] }, asks[s], { hat: { id: HatId.make("bare"), name: "bare" }, ttl: "1h" }),
      request(c(drawn), asks[s], { ttl: "1h" }),
      s,
    )
  }

  const hat: Hat = {
    id: HatId.make("h"),
    name: "continuation",
    narrate: {
      head: [
        { role: "user", text: "HS-U" },
        { role: "system", text: "HAT-SYS" },
        { role: "assistant", text: "HS-A" },
      ],
      tail: [
        { role: "assistant", text: "TAIL-A" },
        { role: "user", text: "TAIL-U" },
      ],
    },
    review: { head: [{ role: "system", text: "REVIEW" }] },
  }
  const worn = (s: Ask["stage"]) =>
    request({ ...c(drawn), tail: [{ role: "system", text: "PLAYER-TAIL" }] }, asks[s], { hat })
  const line = allStages(drawn)

  // narrate places hat.head after fiction (breakpoint on last head message) and player tail + hat.tail at the end.
  const n = worn("narrate")
  assert.deepEqual(n.slice(2, 7).map(text), ["HS-U", "HAT-SYS", "HS-A", "hello", "PROSE#1"])
  assert.deepEqual(n.slice(-3).map(text), [
    "<writing_tail>\n<item>\nPLAYER-TAIL\n</item>\n</writing_tail>",
    "TAIL-A",
    "TAIL-U",
  ])
  assert.deepEqual(marks(n), [4, 6])

  // review.head applies only to check, polish, record (with breakpoint on it); lookup/decide/direct ignore hat & tail.
  for (const s of ["check", "polish", "record"] as const) {
    assert.equal(text(worn(s)[2]), "REVIEW", s)
    assert.deepEqual(marks(worn(s)), [2], s)
  }
  for (const s of stages) assert.equal(/HAT-SYS|HS-|TAIL-/.test(doc(worn(s))), s === "narrate", s)
  for (const s of ["lookup", "decide", "direct"] as const) assert.deepEqual(worn(s), line[s], s)
  for (const s of ["check", "record"] as const) assert.ok(!doc(worn(s)).includes("PLAYER-TAIL"), s)
  assert.ok(doc(worn("polish")).includes("<writing_tail>") && doc(worn("polish")).includes("PLAYER-TAIL"))

  // Blank hat rows are ignored in every slot and stage.
  const blank = { role: "system", text: "  " } as const
  const padded: Hat = {
    ...hat,
    narrate: {
      head: [blank, ...hat.narrate!.head!, blank],
      tail: [{ ...blank, role: "assistant" }, ...hat.narrate!.tail!],
    },
    review: { head: [blank, ...hat.review!.head!] },
  }
  for (const s of stages) {
    assert.deepEqual(
      request({ ...c(drawn), tail: [{ role: "system", text: "PLAYER-TAIL" }] }, asks[s], { hat: padded }),
      worn(s),
      s,
    )
  }

  // Structured hat slots: lead/head/turn/tail, tool handshakes, reasoning parts, fallback JSON, and omitted blanks.
  const shellHat: Hat = {
    id: HatId.make("shell"),
    name: "Protocol Shell",
    narrate: {
      lead: [
        { role: "user", text: "LEAD-U" },
        { role: "system", text: "LEAD-SYS" },
        { role: "tool", toolName: "boot", toolInput: '{"v":2}', text: "BOOT-OK", reasoning: "Booting" },
        { role: "tool", toolName: "   ", text: "SKIPPED-BLANK-TOOL" },
      ],
      head: [
        { role: "user", text: "HEAD-U" },
        { role: "system", text: "HEAD-SYS" },
        { role: "tool", toolName: "handshake", toolInput: "not-valid-json", text: "", toolCallId: "custom_id_1" },
      ],
      turn: [
        { role: "system", text: "TURN-BEFORE-INPUT" },
        { role: "assistant", text: "TURN-ACK", reasoning: "Ready for input" },
      ],
      tail: [
        { role: "assistant", text: "   ", reasoning: "   " },
        { role: "assistant", text: "", reasoning: "TAIL-REASONING-ONLY" },
      ],
    },
    review: {
      head: [
        { role: "tool", toolName: "audit_init", toolInput: "[1,2]", text: "AUDIT-READY" },
        { role: "assistant", text: "Understood.", reasoning: "Review mode" },
      ],
    },
  }

  const detailed = requestDetailed({ ...c(drawn), tail: [{ role: "system", text: "PLAYER-TAIL" }] }, asks.narrate, {
    hat: shellHat,
    ttl: "1h",
  })

  assert.deepEqual(
    detailed.traces.slice(0, 6).map((t) => [t.zone, t.subzone, t.role]),
    [
      ["head", "hat-lead", "user"],
      ["head", "hat-lead", "system"],
      ["head", "hat-lead", "assistant"],
      ["head", "hat-lead", "tool"],
      ["head", "standing_context", "system"],
      ["head", "fiction", "system"],
    ],
  )
  assert.deepEqual(detailed.messages[2], {
    role: "assistant",
    content: [
      { type: "reasoning", text: "Booting" },
      { type: "tool-call", toolCallId: "hat_call_lead_2", toolName: "boot", input: { v: 2 } },
    ],
  })
  assert.deepEqual(detailed.messages[3], {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "hat_call_lead_2",
        toolName: "boot",
        output: { type: "text", value: "BOOT-OK" },
      },
    ],
  })
  assert.deepEqual(detailed.traces[2]?.partSummary, {
    textCount: 0,
    reasoningCount: 1,
    reasoningChars: 7,
    toolCallCount: 1,
  })
  assert.deepEqual(detailed.traces[3]?.partSummary, {
    textCount: 0,
    reasoningCount: 0,
    reasoningChars: 0,
    toolResultCount: 1,
  })

  const hatHeadTraces = detailed.traces.filter((t) => t.subzone === "hat-head")
  assert.deepEqual(
    hatHeadTraces.map((t) => t.role),
    ["user", "system", "assistant", "tool"],
  )
  const lastHead = hatHeadTraces.at(-1)!
  assert.deepEqual(lastHead.breakpoint, { zone: "head", ttl: "1h" })
  assert.deepEqual(detailed.messages[hatHeadTraces[2].index].content, [
    { type: "tool-call", toolCallId: "custom_id_1", toolName: "handshake", input: { raw: "not-valid-json" } },
  ])
  assert.deepEqual(cc(detailed.messages[lastHead.index]), { type: "ephemeral", ttl: "1h" })

  // hat-turn sits immediately after history's breakpoint and before player input.
  const lastHistory = detailed.traces.filter((t) => t.zone === "history").at(-1)!
  assert.deepEqual(lastHistory.breakpoint, { zone: "history" })
  const turnIdx = lastHistory.index + 1
  assert.deepEqual(
    detailed.traces.slice(turnIdx, turnIdx + 3).map((t) => [t.zone, t.subzone, t.role, t.source?.hatSlot]),
    [
      ["input", "hat-turn", "system", "turn"],
      ["input", "hat-turn", "assistant", "turn"],
      ["input", "input", "user", undefined],
    ],
  )
  assert.deepEqual(detailed.messages[turnIdx + 1], {
    role: "assistant",
    content: [
      { type: "reasoning", text: "Ready for input" },
      { type: "text", text: "TURN-ACK" },
    ],
  })
  assert.equal(detailed.messages[turnIdx + 2]?.content, "我拔剑。")

  // Reasoning-only tail message is preserved; blank lead/tail entries are recorded in omitted.
  assert.deepEqual(detailed.messages.at(-1), {
    role: "assistant",
    content: [{ type: "reasoning", text: "TAIL-REASONING-ONLY" }],
  })
  assert.deepEqual(
    detailed.omitted.map((o) => [o.id, o.reason]),
    [
      ["narrate.lead[3]", "empty_text"],
      ["narrate.tail[0]", "empty_text"],
    ],
  )

  // review.head compiles tool handshakes + reasoning inside the cached prefix on review stages.
  for (const s of ["check", "polish", "record"] as const) {
    const rev = request(c(drawn), asks[s], { hat: shellHat, ttl: "5m" })
    assert.deepEqual(
      rev.slice(2, 5).map((m) => m.role),
      ["assistant", "tool", "assistant"],
      s,
    )
    assert.deepEqual(marks(rev), [4], s)
  }
})

test("requestDetailed trace spans, turn placement, and XML attribute escaping", () => {
  const hat: Hat = {
    id: HatId.make("h"),
    name: "H",
    deliver: "tool",
    narrate: {
      head: [{ role: "system", text: "HAT-SYS" }],
      turn: [{ role: "system", text: "TURN" }],
      tail: [{ role: "user", text: "TAIL-U" }],
    },
  }
  const rich = requestDetailed(
    {
      ...c(drawn),
      cardId: CardId.make("card"),
      tail: [
        { role: "system", text: "TAIL-1" },
        { role: "system", text: "TAIL-2" },
      ],
    },
    {
      ...(asks.narrate as Extract<Ask, { stage: "narrate" }>),
      history: [{ role: "system", text: "Summary: N1" }, ...history],
      summarized: true,
      known: "Known: N1",
    },
    { hat, ttl: "1h" },
  )

  // Breakpoints in traces match message cacheControl marks.
  assert.deepEqual(
    rich.traces.flatMap((t) => (t.breakpoint ? [[t.index, t.breakpoint.zone]] : [])),
    [
      [rich.traces.filter((t) => t.zone === "head").at(-1)!.index, "head"],
      [rich.traces.find((t) => t.subzone === "summary")!.index, "summary"],
      [rich.traces.filter((t) => t.zone === "history").at(-1)!.index, "history"],
    ],
  )
  assert.deepEqual(
    marks(rich.messages),
    rich.traces.filter((t) => t.breakpoint).map((t) => t.index),
  )

  // Every byte of a text message is either covered by a non-overlapping span or is XML shell/comment/whitespace.
  const shell = /^(?:\s|<\/?[a-z_]+(?: (?:role|title)="[^"]*")?>|<!--[^\n]*-->)*$/
  for (const tr of rich.traces) {
    const body = rich.messages[tr.index].content
    if (typeof body !== "string") continue
    let rest = ""
    let at = 0
    for (const sp of tr.spans) {
      assert.ok(sp.start >= at && sp.end > sp.start && sp.end <= body.length, `#${tr.index} ${tr.subzone}`)
      rest += body.slice(at, sp.start)
      at = sp.end
      if (["fragment", "persona", "switch", "fiction", "tail"].includes(sp.kind)) {
        assert.equal(body.slice(sp.start, sp.end), sp.source.rawText, `#${tr.index} ${tr.subzone}`)
      }
    }
    assert.match(rest + body.slice(at), shell, `#${tr.index} ${tr.subzone}`)
  }

  const slice = (subzone: string) => {
    const tr = rich.traces.find((t) => t.subzone === subzone)!
    return tr.spans.map((sp) => text(rich.messages[tr.index]).slice(sp.start, sp.end))
  }
  assert.deepEqual(slice("summary"), ["Summary: N1"])
  assert.deepEqual(slice("standing_context"), ["Write in Chinese.", "张三", "边境小镇。", "用第二人称写玩家。"])
  assert.equal(slice("correction").at(-1), "rule")
  assert.deepEqual(slice("tail"), ["TAIL-1", "TAIL-2"])
  assert.equal(rich.traces[rich.traces.find((t) => t.subzone === "turn")!.index - 1].subzone, "input")

  // XML attribute escaping preserves exact body spans and never leaks internal fragment IDs.
  const escaped = requestDetailed(
    {
      frame: [
        { id: "req-internal", role: "system", text: "unnamed" },
        { id: "ref-internal", label: 'A & "B"', role: "system", text: "标点。" },
      ],
      input: { text: "x" },
    },
    { ...asks.narrate, told: [{ title: "X < Y", text: "正文。" }] } as Ask,
  )
  const document = doc(escaped.messages)
  assert.ok(document.includes("<item>\nunnamed\n</item>"))
  assert.ok(document.includes('<item title="A &amp; &quot;B&quot;">\n标点。\n</item>'))
  assert.ok(document.includes('<entry title="X &lt; Y">\n正文。\n</entry>'))
  assert.doesNotMatch(document, /req-internal|ref-internal/)
  const bodies = new Set(
    escaped.traces.flatMap((tr) => tr.spans.map((sp) => text(escaped.messages[tr.index]).slice(sp.start, sp.end))),
  )
  for (const body of ["unnamed", "标点。", "正文。"]) assert.ok(bodies.has(body))
})

test("delivery tool and wrap mode: resolution, partitioning, offsets, reasoning stripping, and handshakes", () => {
  const c0: Common = { frame: [], input: { text: "hi" } }
  const toolHat = (extra: Partial<Hat> = {}): Hat => ({ id: HatId.make("w"), name: "W", deliver: "tool", ...extra })

  // Non-tool delivery ignores wrap and tool settings; non-narrate stages ignore deliver: "tool".
  const textOnly = requestDetailed(c0, bareNarrate, {
    hat: { id: HatId.make("t"), name: "T", deliver: "text", wrap: true, tool: { name: "x" } },
  })
  assert.equal(textOnly.tool, undefined)
  assert.equal(textOnly.wrap, undefined)
  assert.equal(text(textOnly.messages[0]), "hi")

  const baseHat = toolHat({ narrate: { head: [{ role: "system", text: "H" }] } })
  for (const s of offStages) {
    assert.deepEqual(
      request(c(drawn), asks[s], { hat: baseHat }),
      request(c(drawn), asks[s], { hat: { ...baseHat, deliver: "text" } }),
      s,
    )
  }

  // Tool delivery puts lead instruction in head/lead with harness.narrate.deliver span, expands {{tool}}, and falls back for blank fields.
  const named = requestDetailed(c0, bareNarrate, { hat: toolHat({ tool: { name: "actual_content" } }) })
  assert.equal(named.traces[0]?.zone, "head")
  assert.equal(named.traces[0]?.subzone, "lead")
  assert.ok(text(named.messages[0]).includes("actual_content"))
  const deliverSpan = named.traces[0].spans.find((sp) => sp.source.path === "harness.narrate.deliver")
  assert.ok(deliverSpan && deliverSpan.kind === "lead")
  assert.equal(named.tool?.name, "actual_content")
  assert.equal(named.tool?.sources.name.kind, "hat")
  assert.equal(named.tool?.sources.description.builtIn, true)
  assert.equal(named.tool?.sources.param.builtIn, true)

  const own = requestDetailed(c0, bareNarrate, {
    hat: toolHat({ tool: { description: "Call {{tool}}.", param: "  " } }),
  })
  assert.equal(own.tool?.name, "narrative")
  assert.equal(own.tool?.description, "Call narrative.")
  assert.equal(own.tool?.sources.description.path, "tool.description")
  assert.equal(own.tool?.sources.param.builtIn, true)

  // Outside wrap, {{context}} in tool.description is rejected and recorded as invalid.
  const holed = requestDetailed(c0, bareNarrate, {
    hat: toolHat({ tool: { description: "Story follows. {{context}} End." } }),
  })
  assert.ok(!holed.tool?.description.includes("{{context}}"))
  assert.deepEqual(
    holed.omitted.map((o) => [o.id, o.reason, o.missingHoles]),
    [["tool.description", "invalid", ["context"]]],
  )

  // Under wrap: {{context}} is filled once and any extra hole is stripped.
  const twice = requestDetailed(c0, bareNarrate, {
    hat: toolHat({ wrap: true, tool: { description: "A {{context}} B {{ context }} C" } }),
  })
  assert.ok(twice.tool!.description.startsWith('A <message role="system">'))
  assert.ok(twice.tool!.description.endsWith("</message> B  C"))
  assert.ok(!twice.tool!.description.includes("{{"))
  assert.equal(twice.tool!.description.split("<message ").length - 1, twice.wrap?.sections.length)

  // Wrap with only a system lead appends a fallback user message (harness.narrate.wrap); breakpoints are disabled.
  const leadOnly = requestDetailed(c0, bareNarrate, {
    hat: toolHat({
      wrap: true,
      tool: { name: "actual_content", description: "Story follows. {{context}} End." },
      narrate: { lead: [{ role: "system", text: "SHELL" }] },
    }),
    ttl: "1h",
  })
  assert.deepEqual(
    leadOnly.messages.map((m) => m.role),
    ["system", "user"],
  )
  assert.equal(text(leadOnly.messages[0]), "SHELL")
  assert.ok(text(leadOnly.messages[1]).includes("actual_content"))
  assert.equal(leadOnly.traces[1].subzone, "wrap")
  assert.equal(leadOnly.traces[1].spans[0].source.path, "harness.narrate.wrap")
  assert.deepEqual(marks(leadOnly.messages), [])
  assert.ok([...leadOnly.traces, ...leadOnly.wrap!.traces].every((t) => t.breakpoint === undefined))

  // Wrap section and context offsets slice accurately into tool.description.
  const d = leadOnly.tool!.description
  for (const s of leadOnly.wrap!.sections) {
    const body = d.slice(s.body.start, s.body.end)
    assert.equal(body, text(leadOnly.wrap!.messages[leadOnly.wrap!.traces[s.trace].index]))
    for (const sp of leadOnly.wrap!.traces[s.trace].spans) assert.ok(sp.end <= body.length)
  }
  assert.ok(d.slice(leadOnly.wrap!.context.start, leadOnly.wrap!.context.end).startsWith('<message role="system">'))
  assert.ok(d.slice(leadOnly.wrap!.context.end).startsWith(" End."))

  // Without a {{context}} hole, wrapped sections append after the description with a blank line.
  const appended = requestDetailed(c0, bareNarrate, {
    hat: toolHat({ wrap: true, tool: { name: "actual_content", description: "Desc." } }),
  })
  assert.ok(appended.tool!.description.startsWith('Desc.\n\n<message role="system">\n'))
  assert.equal(appended.wrap!.context.start, "Desc.\n\n".length)

  // Wrap partitions hat-lead + hat-tail into messages[] (no fallback when a user message exists) and strips history reasoning silently.
  const hatLT = toolHat({
    wrap: true,
    narrate: {
      lead: [
        { role: "system", text: "SYS" },
        { role: "user", text: "U1" },
      ],
      head: [{ role: "system", text: "HEAD-SYS" }],
      turn: [{ role: "system", text: "TURN-SYS" }],
      tail: [
        { role: "assistant", text: "A1" },
        { role: "user", text: "U2" },
      ],
    },
  })
  const full = { ...c(drawn), tail: [{ role: "system" as const, text: "PLAYER-TAIL" }] }
  const wrapped = requestDetailed(full, asks.narrate, { hat: hatLT, ttl: "1h", reasoningBack: true })
  assert.deepEqual(wrapped.messages.map(text), ["SYS", "U1", "A1", "U2"])
  const unwrapped = requestDetailed(full, asks.narrate, { hat: { ...hatLT, wrap: undefined }, reasoningBack: true })
  const inner = unwrapped.traces.filter((t) => t.subzone !== "hat-lead" && t.subzone !== "hat-tail")
  assert.deepEqual(
    wrapped.wrap!.traces.map((t) => t.subzone),
    inner.map((t) => t.subzone),
  )
  assert.ok(!wrapped.tool!.description.includes(">\nR\n"))
  assert.ok(wrapped.tool!.description.includes('<message role="assistant">\nPROSE#1\n</message>'))
  assert.ok(!wrapped.omitted.some((o) => o.reason === "not_wrapped"))

  // Neither lead nor tail -> fallback user message alone.
  const neither = requestDetailed(c0, bareNarrate, { hat: toolHat({ wrap: true }) })
  assert.equal(neither.messages.length, 1)
  assert.equal(neither.messages[0].role, "user")
  assert.ok(text(neither.messages[0]).includes("narrative"))

  // Wrapped handshakes serialize as tool_call/tool_result; hat-authored reasoning is stripped and recorded as not_wrapped.
  const hatH = toolHat({
    wrap: true,
    narrate: {
      head: [{ role: "tool", toolName: "boot", toolInput: '{"v":2}', text: "BOOT-OK", reasoning: "Booting" }],
      turn: [
        { role: "assistant", text: "TURN-ACK", reasoning: "Ready" },
        { role: "assistant", text: "", reasoning: "ONLY-THOUGHT" },
      ],
      tail: [{ role: "user", text: "GO" }],
    },
  })
  const hand = requestDetailed(c0, bareNarrate, { hat: hatH })
  assert.ok(hand.tool!.description.includes('<message role="assistant" tool_call="boot">\n{"v":2}\n</message>'))
  assert.ok(hand.tool!.description.includes('<message role="tool" tool_result="boot">\nBOOT-OK\n</message>'))
  assert.ok(hand.tool!.description.includes('<message role="assistant">\nTURN-ACK\n</message>'))
  assert.ok(!/Booting|Ready|ONLY-THOUGHT/.test(hand.tool!.description))
  assert.deepEqual(
    hand.omitted.filter((o) => o.reason === "not_wrapped").map((o) => o.id),
    ["narrate.head[0]", "narrate.turn[0]", "narrate.turn[1]"],
  )
  assert.deepEqual(hand.messages.map(text), ["GO"])

  // Wrapped tail ending on assistant still ends with role "assistant".
  const prefill = requestDetailed(c0, bareNarrate, {
    hat: toolHat({
      wrap: true,
      narrate: { lead: [{ role: "user", text: "U" }], tail: [{ role: "assistant", text: "A" }] },
    }),
  })
  assert.equal(prefill.messages.at(-1)?.role, "assistant")
})
