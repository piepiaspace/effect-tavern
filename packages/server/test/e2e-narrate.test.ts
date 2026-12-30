// A story's narration, one request a turn, over each vendor's real wire: a hat's tool handshakes in every slot it has, the
// reply delivered through the hat's own tool, a reply that goes on from its prefill, and a story handed from model to
// model with its past reasoning. wire-lab.ts holds every request to its vendor's rules when a lab closes; what stands
// here is what the player asked for, and that the story reads as it was told.
import assert from "node:assert/strict"
import { describe, test } from "vite-plus/test"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { HatId } from "@effect-tavern/runtime/src/ids.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { collect } from "./helpers.ts"
import { EFFORTS, FORMATS, thought, thoughtAt, type Effort, type Reply } from "./topology.ts"
import { breakpoints, outline } from "./wire-contract.ts"
import { pair, withLab, type Lab } from "./wire-lab.ts"

interface Line {
  readonly text: string
  readonly format: Format
  readonly hat?: Omit<Hat, "id" | "name">
  readonly effort?: Effort
  /** Whether each model is sent its own past reasoning. */
  readonly back?: boolean
}
interface Told {
  readonly deltas: readonly string[]
  readonly turn: any
}

/** Plays `lines` in one story whose narrator, one request a turn, is each line's model in its hat at its effort. */
const play = async (lab: Lab, lines: readonly Line[], record = false): Promise<Told[]> => {
  let story = ""
  const heard: string[][] = []
  await lab.boot(undefined, async (_base, lib, data) => {
    const connections = lib.providers.list()
    const { id } = lib.cards.create()
    lib.cards.save(id, {
      ...lib.cards.get(id),
      title: "观星台",
      fiction: [{ id: "setting", text: "CARD_SETTING" }],
      state: {
        schema: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
        initial: { place: "山门" },
      },
      pipeline: { lookup: false, narrate: true, record, theater: false, polish: false, offstage: false },
    })
    const s = lib.stories.create(id)
    story = String(s)
    for (const { text, format, hat, effort, back = true } of lines) {
      for (const known of connections)
        lib.providers.put({
          ...known,
          models: known.models.map((m) => ({ ...m, capabilities: { prefill: true, reasoningBack: back } })),
        })
      const worn = HatId.make("worn")
      if (hat) data.hats.put({ id: worn, name: "Worn", ...hat })
      const wears = { model: pair(format), ...(hat && { hat: worn }) }
      lib.agents.set("builtin:narrator", {
        works: { narrate: { ...wears, ...(effort && { effort }) } },
        packs: { narrate: false },
      })
      lib.agents.set("builtin:worldkeeper", { works: { record: wears }, packs: { settlement: false } })
      const events = await collect(lib.submit(s, { kind: "advance", input: { text } }))
      assert.deepEqual(
        events.filter((e) => e.kind === "error"),
        [],
      )
      heard.push(events.flatMap((e) => (e.kind === "delta" && e.part.type === "text-delta" ? [e.part.text] : [])))
    }
  })
  const told: Told[] = []
  await heard.reduce(async (before, deltas, node) => {
    await before
    told.push({ deltas, turn: await lab.inspect("t.db", "turn", String(node), "--story", story, "--full") })
  }, Promise.resolve())
  return told
}

/** A lab where every request is one of its own, no loop's step. */
const inLab = (name: string, run: (lab: Lab) => Promise<void>) => withLab(name, run, () => true)

/** What a request says, its schema and tools apart, in the order it says it. */
const saidIn = (body: any) => JSON.stringify([body.system ?? body.systemInstruction, body.messages ?? body.contents])

describe("handshakes", () => {
  const shake = (slot: string, toolCallId?: string) =>
    ({
      role: "tool",
      toolName: `see_${slot}`,
      toolInput: '{"at":"台"}',
      text: `SEEN_${slot}`,
      ...(toolCallId && { toolCallId }),
    }) as const
  /** One in every slot, each beside the roles it may stand between; two under one id no vendor but one would take. */
  const HAT: Line["hat"] = {
    narrate: {
      lead: [shake("lead", "call|x.1"), { role: "system", text: "LEAD_RULE" }],
      head: [{ role: "assistant", text: "HEAD_SAID" }, shake("head", "call|x.1")],
      turn: [shake("turn"), { role: "assistant", text: "TURN_SAID" }],
      tail: [{ role: "assistant", text: "TAIL_SAID" }, shake("tail_a"), shake("tail_b")],
    },
    review: { head: [shake("review", "call|x.1"), { role: "assistant", text: "REVIEW_SAID" }] },
  }
  const byParts = (model: string) => [
    [
      "user: text",
      `${model}: call`,
      "user: result text×3",
      `${model}: text call`,
      "user: result text",
      `${model}: text call`,
      "user: result",
      `${model}: text`,
      "user: text×2",
      `${model}: text call`,
      "user: result",
      `${model}: call`,
      "user: result",
    ],
    ["user: text", `${model}: call`, "user: result", `${model}: text`, "user: text×2"],
  ]
  /** The second turn's narration and record. */
  const SAID: Record<Format, string[][]> = {
    anthropic: byParts("assistant"),
    gemini: byParts("model"),
    "openai-compatible": [
      [
        "assistant: call",
        "tool: result",
        "system: text",
        "system: text",
        "system: text",
        "assistant: text call",
        "tool: result",
        "user: text",
        "assistant: text call",
        "tool: result",
        "assistant: text",
        "user: text",
        "system: text",
        "assistant: text call",
        "tool: result",
        "assistant: call",
        "tool: result",
      ],
      [
        "system: text",
        "system: text",
        "assistant: call",
        "tool: result",
        "assistant: text",
        "system: text",
        "user: text",
      ],
    ],
  }
  for (const format of FORMATS)
    test(format, () =>
      inLab("hat", async (lab) => {
        lab.mock.on({ predicate: () => true }, (_req, sent) =>
          sent!.raw.includes("<state_schema>")
            ? { content: JSON.stringify({ state: { place: "观星台" }, events: [] }) }
            : { content: "她收了伞。" },
        )
        const told = await play(
          lab,
          [
            { text: "上山", format, hat: HAT },
            { text: "再上一层", format, hat: HAT },
          ],
          true,
        )
        for (const { turn } of told) assert.deepEqual([turn.status, turn.troubles], ["generated", []])
        const [, , narrate, record] = lab.received().map((r) => r.body)
        assert.deepEqual([outline(format, narrate), outline(format, record)], SAID[format])
        const words = [
          "SEEN_lead",
          "LEAD_RULE",
          "HEAD_SAID",
          "SEEN_head",
          "上山",
          "她收了伞。",
          "SEEN_turn",
          "TURN_SAID",
        ]
        const at = [...words, "再上一层", "TAIL_SAID", "SEEN_tail_a", "SEEN_tail_b"].map((w) =>
          saidIn(narrate).indexOf(w),
        )
        assert.ok(!at.includes(-1), String(at))
        assert.deepEqual(
          at,
          at.toSorted((x, y) => x - y),
        )
        // what it shows as called is there to be read, not to be called again
        for (const body of [narrate, record])
          assert.deepEqual(body.tool_choice, format === "anthropic" ? { type: "none" } : undefined)
      }),
    )
})

describe("delivery through the hat's own tool", () => {
  // what a decoder reading JSON as it streams can trip on
  const PROSE = '她说："上来。"\n\n\\灯\t亮着\u{1F3EE}，风从栏杆间过。'
  const tool = { name: "actual_content", description: "交出{{tool}}的正文。", param: "全部正文" }
  const HATS: Line["hat"][] = [
    { deliver: "tool" },
    { deliver: "tool", toolChoice: "force", tool },
    {
      deliver: "tool",
      toolChoice: "force",
      wrap: true,
      tool: { ...tool, description: "读完再写：\n{{context}}\n完。" },
      narrate: { lead: [{ role: "system", text: "LEAD_RULE" }], tail: [{ role: "user", text: "TAIL_ASK" }] },
    },
  ]
  const lines = HATS.flatMap((hat) => EFFORTS.map((effort) => ({ text: `第 ${effort} 句`, hat, effort })))
  for (const format of FORMATS)
    test(format, () =>
      inLab("deliver", async (lab) => {
        let n = 0
        lab.mock.on({ predicate: () => true }, () => {
          const { hat, effort } = lines[n++]
          const call = { id: `tell_${n}`, name: hat?.tool?.name ?? "narrative", arguments: { text: `${n}${PROSE}` } }
          return thought({ toolCalls: [call] }, effort, n)
        })
        const told = await play(
          lab,
          lines.map((line) => ({ ...line, format })),
        )
        const sent = lab.received()
        assert.equal(sent.length, lines.length)
        for (const [i, { hat, effort }] of lines.entries()) {
          const what = `line ${i} ${JSON.stringify(hat)} ${effort}`
          const { body } = sent[i]
          thoughtAt(sent[i], format, effort, what)
          const [t] = body.tools
          const declared = t.functionDeclarations?.[0] ?? t.function ?? t
          const choice = body.tool_choice?.type ?? body.tool_choice ?? body.toolConfig?.functionCallingConfig?.mode
          // forced where the vendor has a word for it; this Claude takes no forced tool
          const forced = hat?.toolChoice === "force" && format !== "anthropic"
          assert.equal(String(choice).toLowerCase() !== "auto", forced, `${what}: ${choice}`)
          assert.equal(declared.name, hat?.tool?.name ?? "narrative", what)
          if (hat?.tool) {
            assert.ok(!/\{\{/.test(declared.description), what)
            assert.ok(JSON.stringify(declared).includes(tool.param), what)
          }
          const [said, described] = [saidIn(body), declared.description as string]
          if (hat?.wrap) {
            // the scene is told in the tool alone, turns before it included, and no cache is written of what never holds
            assert.match(said, /LEAD_RULE.*TAIL_ASK/)
            assert.doesNotMatch(said, /CARD_SETTING|栏杆/)
            assert.match(described, /^读完再写：[^]*CARD_SETTING[^]*栏杆[^]*完。$/)
            if (format === "gemini") assert.deepEqual(body.cache_control, { mode: "off" }, what)
            else assert.equal(breakpoints(body), 0, what)
          } else {
            assert.match(said, /CARD_SETTING/)
            assert.equal(breakpoints(body) > 0, format === "anthropic", what)
          }
          const { deltas, turn } = told[i]
          const prose = `${i + 1}${PROSE}`
          assert.equal(deltas.join(""), prose, what)
          // Gemini sends a call whole; the others' arguments are read as they come
          assert.ok(format === "gemini" || deltas.length > 1, what)
          assert.deepEqual([turn.status, turn.prose.text, turn.troubles], ["generated", prose, []], what)
        }
      }),
    )
})

describe("a reply cut off at its length goes on", () => {
  const REPLIES: Reply[] = [
    { content: "雨停了，她", finishReason: "length" },
    { content: "收了伞。", finishReason: "stop" },
  ]
  const PREFILL: Line["hat"] = {
    narrate: {
      tail: [
        { role: "user", text: "TAIL_ASK" },
        { role: "assistant", text: "「好。」" },
      ],
    },
  }
  for (const format of FORMATS)
    test(format, () =>
      inLab("goes-on", async (lab) => {
        let n = 0
        lab.mock.on({ predicate: () => true }, () => REPLIES[n++ % 2])
        const told = await play(lab, [
          { text: "上山", format, hat: PREFILL },
          { text: "再上一层", format },
        ])
        const last = (body: any) => {
          const { role, parts, content } = (body.messages ?? body.contents).at(-1)
          const texts = typeof content === "string" ? [content] : (parts ?? content).map((p: any) => p.text)
          return [role === "model" ? "assistant" : role, texts.join("|")]
        }
        const sent = lab.received().map((r) => last(r.body))
        assert.deepEqual(
          [sent[0], sent[1], sent[3]],
          [
            ["assistant", "「好。」"],
            ["assistant", "「好。」雨停了，她"],
            ["assistant", "雨停了，她"],
          ],
        )
        for (const [i, { deltas, turn }] of told.entries()) {
          assert.deepEqual([turn.status, turn.prose.text], ["generated", "雨停了，她收了伞。"])
          assert.equal(deltas.join(""), turn.prose.text)
          assert.deepEqual(
            turn.calls.map((c: any) => [c.phase, c.reply.text, c.trace.at(-1).chars]),
            [
              ["narrate", "雨停了，她", i === 0 ? 4 : turn.calls[0].trace.at(-1).chars],
              ["narrate", "收了伞。", i === 0 ? 9 : 5],
            ],
          )
        }
      }),
    )
})

test("a story handed from model to model sends each only the reasoning it wrote itself, and Claude none", () =>
  inLab("cast", async (lab) => {
    const cast: [Format, boolean?][] = [
      ["anthropic"],
      ["gemini"],
      ["openai-compatible"],
      ["gemini"],
      ["openai-compatible"],
      ["anthropic"],
      ["gemini", false],
      ["gemini"],
    ]
    let n = 0
    lab.mock.on({ predicate: () => true }, () => thought({ content: `第 ${n + 1} 段。` }, "high", ++n))
    const told = await play(
      lab,
      cast.map(([format, back], i) => ({ text: `第 ${i} 句`, format, effort: "high" as const, back })),
    )
    // whose thoughts each request brings back, by the turn that thought them (`thought` counts from one)
    assert.deepEqual(
      lab
        .received()
        .map(({ format, body }) => [
          format,
          [...JSON.stringify(body).matchAll(/想到第 (\d+) 步/g)].map(([, k]) => Number(k) - 1),
        ]),
      [
        ["anthropic", []],
        ["gemini", []],
        ["openai-compatible", []],
        ["gemini", [1]],
        ["openai-compatible", [2]],
        ["anthropic", []],
        ["gemini", []],
        ["gemini", [1, 3, 6]],
      ],
    )
    for (const [i, { turn }] of told.entries()) {
      assert.deepEqual([turn.status, turn.prose.text, turn.troubles], ["generated", `第 ${i + 1} 段。`, []])
      // what stayed behind is told of, once, wherever the player asked for the past to go back
      const left = turn.calls[0].omitted.filter((o: any) => o.reason === "cross_model_reasoning")
      assert.equal(left.length, i > 0 && cast[i][1] !== false ? 1 : 0, `turn ${i}`)
    }
  }))
