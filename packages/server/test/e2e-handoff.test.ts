// One Agent conversation handed from vendor to vendor over real wires: Claude (signed thinking, a tool, a steer and a
// follow-up sent while it writes), a relay whose tool ids no other vendor takes, Gemini, and Claude again. Each vendor
// reads the others' past as plain history of its own shape; back on Claude, its own signed thinking is where it was.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { defineOp, type AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { PackId } from "@effect-tavern/runtime/src/ids.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { Effect, Schema } from "effect"
import { post } from "./chat-driver.ts"
import { outline } from "./wire-contract.ts"
import { chatOf, pair, say, withLab, type Lab } from "./wire-lab.ts"

const probe = defineOp({
  name: "docs.probe",
  title: "Probe",
  description: "Look at a place.",
  input: Schema.Struct({ at: Schema.String }),
  output: Schema.Struct({ seen: Schema.String }),
  effects: {},
  tier: "direct",
  run: ({ at }) => Effect.succeed({ seen: `${at}：灯亮着` }),
})

/** The replies one model gives, in order. */
const script = (lab: Lab, model: string, replies: readonly Record<string, unknown>[]) =>
  replies.forEach(({ hold, ...reply }, sequenceIndex) =>
    lab.mock.on({ model, sequenceIndex }, reply, hold ? { hold: { afterFrames: hold as number } } : {}),
  )
const probed = (id: string, at: string) => ({ toolCalls: [{ id, name: "docs_probe", arguments: { at } }] })
const thinking = (body: any): string[] =>
  body.messages.flatMap((m: any) =>
    m.role === "assistant" && Array.isArray(m.content)
      ? m.content.flatMap((b: any) => (b.type === "thinking" ? [`${b.thinking}/${b.signature}`] : []))
      : [],
  )

/** The messages without their cache breakpoints, which move on with each request. */
const unmarked = (messages: unknown) =>
  JSON.parse(JSON.stringify(messages, (key, value) => (key === "cache_control" ? undefined : value)))

test("Claude to a relay to Gemini and back: foreign signatures stay home, Claude's own thinking returns whole", () =>
  withLab("handoff", async (lab) => {
    const letter = `信：${"潮水 and lanterns.\n".repeat(400)}` // whole on an Agent's line
    const ledger = `账：${"一盏灯，两文钱。\n".repeat(900)}` // over the line's 16 KiB, so its opening and hash
    script(lab, "claude-opus-5-5", [
      { reasoning: "先看灯塔。", reasoningSignature: "sig_lamp", ...probed("toolu_lamp", "灯塔"), hold: 3 },
      { reasoning: "灯亮着，说一声。", reasoningSignature: "sig_tide", content: "灯塔亮着，潮在涨。", hold: 3 },
      { reasoning: "信里有话。", reasoningSignature: "sig_letter", content: "信读完了。" },
      { reasoning: "我又回来了。", reasoningSignature: "sig_back", content: "还是我。" },
    ])
    script(lab, "deepseek-chat", [
      { reasoning: "看桥。", ...probed("call:relay.01|chunk", "桥头") },
      { content: "桥头也亮。" },
    ])
    script(lab, "gemini-2.5-flash", [probed("fc_well", "井边"), { content: "井边也亮。" }])

    let chat = 0
    await lab.boot([probe as AnyOp], async (base, lib) => {
      lib.agents.set("builtin:author", { works: { chat: { effort: "high" } } })
      const s = await say(`${base}/chats`, {
        input: { text: "看看灯塔" },
        settings: { mode: "agent", model: pair("anthropic") },
      })
      chat = (await s.until("created")).conversation
      const during = async (command: object) => {
        const { id } = await lab.mock.waitForHeld()
        const res = await post(`${base}/chats/${chat}/commands`, command)
        assert.ok(res.ok, await res.text())
        lab.mock.releaseStream(id, { all: true })
      }
      await during({ kind: "steer", input: { text: "顺便看潮汐" } })
      const file = (name: string, text: string) => ({ name, mediaType: "text/plain", text })
      await during({
        kind: "followUp",
        input: { text: "再读这封信", attachments: [file("letter.txt", letter), file("ledger.txt", ledger)] },
      })
      await s.rest()
      const turn = async (format: Parameters<typeof pair>[0], text: string) => {
        const res = await post(`${base}/chats/${chat}`, { settings: { model: pair(format) } }, "PATCH")
        assert.ok(res.ok, await res.text())
        await (await say(`${base}/chats/${chat}/commands`, { kind: "send", input: { text } })).rest()
      }
      await turn("openai-compatible", "换你来，看桥头")
      await turn("gemini", "再换你，看井边")
      await turn("anthropic", "你回来了吗")
      const view = await chatOf(base, chat)
      assert.deepEqual(
        view.nodes.map((n) => [n.status, n.run?.format, n.fault]),
        [
          ["generated", "anthropic", undefined],
          ["generated", "openai-compatible", undefined],
          ["generated", "gemini", undefined],
          ["generated", "anthropic", undefined],
        ],
      )
    })

    const sent = lab.turns()
    assert.deepEqual(
      sent.map((r) => [r.format, r.status]),
      [
        ...Array(3).fill(["anthropic", 200]),
        ...Array(2).fill(["openai-compatible", 200]),
        ...Array(2).fill(["gemini", 200]),
        ["anthropic", 200],
      ],
    )
    lab.check()
    // the follow-up stands between the two replies, its letter whole and its ledger by hash, live and as history alike
    const [, , followed, relayed, relayed2, , gemini2, back] = sent.map((r) => r.body)
    assert.deepEqual(outline("openai-compatible", relayed), [
      "system: text",
      "user: text",
      "assistant: call",
      "tool: result",
      "user: text",
      "assistant: text",
      "user: text",
      "assistant: text",
      "user: text",
    ])
    const live = followed.messages.at(-1).content.at(-1).text
    assert.equal(relayed.messages[6].content, live)
    assert.ok(live.includes(letter) && live.includes(hashUtf8(ledger)) && !live.includes(ledger))
    assert.equal(relayed.prompt_cache_key, relayed2.prompt_cache_key)
    // the relay's id is one id from its own next step on, on every wire after it
    const [id] = relayed2.messages
      .flatMap((m: any) => m.tool_calls ?? [])
      .slice(-1)
      .map((c: any) => c.id)
    assert.match(id, /^call_relay_01_[0-9a-f]{8}$/)
    assert.ok(back.messages.some((m: any) => m.content.some?.((b: any) => b.type === "tool_use" && b.id === id)))
    assert.equal(outline("gemini", gemini2).at(-1), "user: result")
    // Claude's own thinking, as it signed it; nothing of the turns between
    assert.deepEqual(thinking(back), ["先看灯塔。/sig_lamp", "灯亮着，说一声。/sig_tide", "信里有话。/sig_letter"])
    const before = (body: any) => unmarked(body.messages.slice(0, followed.messages.length - 1))
    assert.deepEqual(before(back), before(followed))

    const tree = await lab.inspect("t.db", "tree", "--chat", String(chat))
    assert.ok(JSON.stringify(tree).includes("你回来了吗"))
    const node = await lab.inspect("t.db", "turn", "0", "--chat", String(chat), "--full")
    assert.equal(node.calls.length, 3)
    // each request's own account of what it left out: whose reasoning, and the ledger only its opening went of
    const left = async (n: number) =>
      (await lab.inspect("t.db", "turn", String(n), "--chat", String(chat))).calls[0].omitted.map((o: any) => [
        o.reason,
        o.label,
      ])
    assert.deepEqual(await left(1), [["cross_model_reasoning", "#0"]])
    assert.deepEqual(await left(3), [["cross_model_reasoning", "#1"]])
  }))

test("a past that reads otherwise than it was signed for goes back without its thinking, never as a 400", () =>
  withLab("bound", async (lab) => {
    const file = (text: string) => ({ name: "logbook.txt", mediaType: "text/plain", text })
    const long = "潮汐簿 tide book\n".repeat(2_000) // two of them are over what the past sends whole
    script(
      lab,
      "claude-opus-5-5",
      ["一", "二", "三", "四", "五"].map((n) => ({
        reasoning: `想${n}。`,
        reasoningSignature: `sig_${n}`,
        content: `答${n}。`,
      })),
    )
    await lab.boot(undefined, async (base, lib) => {
      const s = await say(`${base}/chats`, {
        input: { text: "读一", attachments: [file(long)] },
        settings: { effort: "high", model: pair("anthropic") },
      })
      const chat = (await s.until("created")).conversation
      await s.rest()
      const send = async (input: object) =>
        (await say(`${base}/chats/${chat}/commands`, { kind: "send", input })).rest()
      await send({ text: "读二", attachments: [file(`${long}二`)] })
      await send({ text: "读三" }) // the first logbook no longer goes whole
      // a pack's tail stands after the line and is no part of the past
      lib.packs.put({
        id: PackId.make("tail"),
        name: "Tail",
        entries: [{ id: "tail", text: "Keep it short.", activation: "always", at: "tail" }],
      })
      const res = await post(`${base}/chats/${chat}`, { settings: { pack: "tail" } }, "PATCH")
      assert.ok(res.ok, await res.text())
      await send({ text: "读四" })
      await send({ text: "读五" })
      assert.deepEqual(
        (await chatOf(base, chat)).nodes.map((n) => [n.input.text, n.fault]),
        ["一", "二", "三", "四", "五"].map((n) => [`读${n}`, undefined]),
      )
    })
    assert.deepEqual(
      lab.turns().map((r) => [r.status, thinking(r.body)]),
      [
        [200, []],
        [200, ["想一。/sig_一"]],
        [200, []],
        [200, []],
        [200, []],
      ],
    )
  }))
