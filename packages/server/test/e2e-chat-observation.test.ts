// What Sweep writes down of a chat, over real wires (library-chat-observations.ts): beside the turns, told once those turns
// have left the window, and never into a request already under way. Claude holds each thinking block to every byte before
// it, and aimock, strict, answers 400 to one whose prefix moved: so what is told late may cost old thinking, never a turn.
// Then what one chat came to, looked up from another by a script, over another vendor's wire.
import assert from "node:assert/strict"
import { describe, test } from "vite-plus/test"
import { breakpoints, outline } from "./wire-contract.ts"
import { chatOf, pair, say, withLab } from "./wire-lab.ts"

/** Some 17,500 tokens under a name of its own: one such turn is enough to be observed. */
const long = (name: string) => `${name}：${"雪".repeat(14_000)}`
const THINK = { works: { chat: { model: pair("anthropic"), effort: "high" } } } as const

const observed = async (base: string, chat: number, node: number) => {
  for (let i = 0; i < 400; i++) {
    const found = (await chatOf(base, chat)).nodes.find((n) => n.id === node)?.observation
    if (found) return found
    await new Promise((r) => setTimeout(r, 5))
  }
  return assert.fail(`#${node} was never written down`)
}
const send = async (base: string, chat: number, text: string) =>
  (await say(`${base}/chats/${chat}/commands`, { kind: "send", input: { text } })).rest()

/** A Claude request without what may differ between two that share a prefix: its cache marks, and past thinking. */
const bare = (body: any) => {
  const strip = (v: any): any =>
    Array.isArray(v)
      ? v.filter((x) => x?.type !== "thinking").map(strip)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (k === "cache_control" ? [] : [[k, strip(x)]])))
        : v
  return { head: strip([body.system, body.tools]), messages: strip(body.messages) as unknown[] }
}
const thoughts = (body: any): { thinking: string; signature: string }[] =>
  body.messages.flatMap((m: any) =>
    Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "thinking") : [],
  )
const signed = (body: any) => thoughts(body).map((b) => b.signature)
const told = (body: any) => JSON.stringify(body).includes("<observations>")
/** Whether everything `then` sent still stands at the front of `now`. */
const continues = (now: any, then: any) => {
  const [a, b] = [bare(now), bare(then)]
  return JSON.stringify([a.head, a.messages.slice(0, b.messages.length)]) === JSON.stringify([b.head, b.messages])
}

test("Claude's thinking comes back byte for byte while what stood before it stands, and is left out once it does not", () =>
  withLab("observe", async (lab) => {
    const NAMES = ["甲", "乙", "丙", "丁"]
    // nothing worth writing of the first
    lab.observe((raw) => {
      const seen = NAMES.filter((n) => raw.includes(`${n}：`))
      return seen.includes("甲") ? "" : `记录：${seen.join("、")}。`
    })
    const thought = (n: number) => `想第 ${n} 句。\n\t「${n}」`
    let said = 0
    lab.mock.on({ predicate: () => true }, () => {
      const n = said++
      return { reasoning: thought(n), reasoningSignature: `sig_${n}`, content: `答 ${n}。` }
    })
    const LINES = [...NAMES.flatMap((name) => [long(name), `${name}之后`]), "最后"]
    await lab.boot(undefined, async (base, lib) => {
      lib.agents.set("builtin:author", THINK)
      const first = await say(`${base}/chats`, {
        input: { text: LINES[0] },
        settings: { mode: "agent", window: { ceiling: 40_000 } },
      })
      const chat = (await first.until("created")).conversation
      await first.rest()
      for (const [i, text] of LINES.entries()) {
        if (i) await send(base, chat, text)
        // a long line is written down before the next one leaves
        if (text.length > 99) await observed(base, chat, i)
      }
      assert.deepEqual(
        (await chatOf(base, chat)).nodes.map((n) => [n.status, n.fault]),
        LINES.map(() => ["generated", undefined]),
      )
    })

    assert.ok(lab.received().every((r) => r.status === 200))
    const sent = lab.turns().map((r) => r.body)
    assert.equal(sent.length, LINES.length)
    for (const [i, body] of sent.entries()) {
      assert.ok(breakpoints(body) > 0 && breakpoints(body) <= 4, `line ${i}: ${breakpoints(body)} breakpoints`)
      const stand = sent.slice(0, i).flatMap((then, n) => (continues(body, then) ? [n] : []))
      assert.deepEqual(
        thoughts(body),
        stand.map((n) => ({ type: "thinking", thinking: thought(n), signature: `sig_${n}` })),
        `line ${i}`,
      )
      // a long line is read whole or as it was written down, never both
      const text = JSON.stringify(body)
      const [record = ""] = /记录：[^<]*/.exec(text) ?? []
      for (const name of NAMES)
        assert.ok(!(text.includes(`${name}：雪`) && record.includes(name)), `line ${i}: ${name}`)
    }
    // it all came about: a record made of a line still in sight, a cut that moved alone, and one a record came in with
    assert.deepEqual([told(sent[3]), signed(sent[3])], [false, ["sig_0", "sig_1", "sig_2"]])
    assert.ok(sent.some((body) => !told(body) && !JSON.stringify(body).includes("甲：雪")))
    assert.ok(told(sent.at(-1)) && signed(sent.at(-1)).length > 0 && !signed(sent.at(-1)).includes("sig_0"))
  }))

const ASK = { items: [{ id: "key", question: "钥匙交给谁？", options: [{ id: "ferry", label: "船夫" }] }] }
const LATE = "迟到的记录：灯塔的钥匙有两把。"

test("a record landing while a question waits stays out of that run over two cold starts, and is told to the next line", () =>
  withLab("late", async (lab) => {
    const hold = Promise.withResolvers<void>()
    lab.observe(async () => (await hold.promise, LATE))
    const reply = (n: number, rest: object) => ({ reasoning: `想到 ${n}`, reasoningSignature: `sig_${n}`, ...rest })
    const ask = (id: string) => ({ toolCalls: [{ id, name: "ask_user", arguments: ASK }] })
    lab.mock.on({ userMessage: "最后一句" }, reply(5, { content: "完了。" }))
    lab.mock.on({ userMessage: "下一句" }, reply(4, { content: "好，下一句。" }))
    lab.mock.on({ toolCallId: "slot_2" }, reply(3, { content: "都交给船夫。" }))
    lab.mock.on({ toolCallId: "slot_1" }, reply(2, ask("slot_2")))
    lab.mock.on({ userMessage: "问我" }, reply(1, ask("slot_1")))
    lab.mock.on({ userMessage: "甲：" }, reply(0, { content: "记住了。" }))

    let chat = 0
    await lab.boot(undefined, async (base, lib) => {
      lib.agents.set("builtin:author", THINK)
      const first = await say(`${base}/chats`, {
        input: { text: long("甲") },
        settings: { mode: "agent", window: { ceiling: 4_000 } },
      })
      chat = (await first.until("created")).conversation
      await first.rest()
      const waiting = await say(`${base}/chats/${chat}/commands`, { kind: "send", input: { text: "问我" } })
      await waiting.until("ask")
      hold.resolve()
      assert.deepEqual(await observed(base, chat, 0), { text: LATE, nodeIds: [0] })
      assert.equal((await chatOf(base, chat)).nodes[1].status, "suspended")
      await waiting.close()
    })
    /** Answers the question `slot`, on an app started cold. */
    const answer = async (base: string, slot: string) => {
      const [open] = (await chatOf(base, chat)).resumable ?? []
      assert.equal(open?.ask, slot)
      return say(`${base}/chats/${chat}/resume`, {
        runId: open.runId,
        ask: slot,
        kind: "choice",
        answers: { key: { selected: ["ferry"] } },
      })
    }
    await lab.boot(undefined, async (base) => {
      const run = await answer(base, "slot_1")
      await run.until("ask")
      await run.close()
    })
    await lab.boot(undefined, async (base) => {
      await (await answer(base, "slot_2")).rest()
      await send(base, chat, "下一句")
      await send(base, chat, "最后一句")
      assert.deepEqual(
        (await chatOf(base, chat)).nodes.map((n) => [n.status, n.fault]),
        [0, 1, 2, 3].map(() => ["generated", undefined]),
      )
    })

    assert.ok(lab.received().every((r) => r.status === 200))
    const [, asked, second, third, next, last] = lab.turns().map((r) => r.body)
    assert.ok(!JSON.stringify(asked).includes("雪雪"), "the line written down had left the window already")
    for (const body of [asked, second, third]) assert.ok(!told(body))
    assert.ok(continues(second, asked) && continues(third, second), "it goes on from the very bytes it left with")
    assert.deepEqual([signed(second), signed(third)], [["sig_1"], ["sig_1", "sig_2"]])
    assert.deepEqual(outline("anthropic", third).slice(-4), [
      "assistant: thinking call",
      "user: result",
      "assistant: thinking call",
      "user: result",
    ])
    // the next line: the record opens the past, the turn that waited is there whole, its thinking left behind
    assert.equal(next.messages[0].role, "user")
    assert.match(JSON.stringify(next.messages[0]), new RegExp(`<observations>.*${LATE}`))
    assert.deepEqual(signed(next), [])
    assert.match(JSON.stringify(next), /问我.*ferry.*都交给船夫。.*下一句/)
    // and from there thinking comes back again, over the record
    assert.ok(continues(last, next))
    assert.deepEqual(signed(last), ["sig_4"])
  }))

describe("one chat's conclusion is found and read from another by one script, over another vendor's wire", () => {
  const VERDICT = "结论：灯塔的结局要冷，船夫不开口。"
  /** The reply it stands at the head of: many times what a tool's result may weigh inline. */
  const REPLY = `${VERDICT}\n${"她说：「再想想。」\n".repeat(3_000)}`
  const SECRET = "这句只是想想：其实想让船夫哭。"
  const script = `const { hits } = await host.conversation.search({ query: "灯塔的结局" })
const { turns, truncated } = await host.conversation.read({ conversation: hits[0].conversation, around: hits[0].node })
return { found: hits.map((h) => [h.node, h.role]), turns, truncated }`
  for (const format of ["gemini", "openai-compatible"] as const)
    test(format, () =>
      withLab("across", async (lab) => {
        // the script's result is the only way the first chat's words come to the second
        lab.mock.on(
          { predicate: (_req, sent) => ["上次怎么定的", VERDICT].every((s) => sent!.raw.includes(s)) },
          { content: "上次定的是冷结局。" },
        )
        lab.mock.on(
          { userMessage: "上次怎么定的" },
          { reasoning: "去翻翻。", toolCalls: [{ id: "look", name: "code_run", arguments: { script } }] },
        )
        lab.mock.on({ userMessage: "想要一个结局" }, { reasoning: SECRET, reasoningSignature: "sig", content: REPLY })
        lab.mock.on({ userMessage: "开个头" }, { content: "说吧。" })
        let kept: unknown
        await lab.boot(undefined, async (base, lib) => {
          lib.agents.set("builtin:author", { works: { chat: { effort: "high" } } })
          const begin = async (text: string, model: object) => {
            const s = await say(`${base}/chats`, { input: { text }, settings: { mode: "agent", model } })
            const { conversation } = await s.until("created")
            await s.rest()
            return conversation
          }
          await send(base, await begin("开个头", pair("anthropic")), "想要一个结局")
          const [turn] = (await chatOf(base, await begin("上次怎么定的", pair(format)))).nodes
          assert.deepEqual([turn.status, turn.fault], ["generated", undefined])
          const calls = turn.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])))
          assert.equal(calls.length, 1)
          const [{ output }] = calls
          assert.ok(output?.storage === "inline", "it stands in the turn, not in a file of its own")
          kept = output.value
          const ran = kept as { calls: { name: string; status: string }[]; value: unknown }
          assert.deepEqual(
            ran.calls.map((c) => [c.name, c.status]),
            [
              ["conversation.search", "ok"],
              ["conversation.read", "ok"],
            ],
          )
          const { found, turns, truncated } = ran.value as {
            found: unknown
            turns: { node: number; user: string; assistant: string }[]
            truncated: boolean
          }
          assert.deepEqual([found, truncated], [[[1, "assistant"]], true])
          const at = turns.find((t) => t.node === 1)!
          assert.equal(at.user, "想要一个结局")
          assert.ok(at.assistant.length > 1_000 && REPLY.startsWith(at.assistant.slice(0, -1)))
        })
        const [ask, read] = lab.turns().slice(-2)
        assert.deepEqual([ask.format, read.format, read.status], [format, format, 200])
        // the very next request reads all of what the turn keeps, and nothing the first chat kept to itself
        const result =
          format === "gemini"
            ? read.body.contents.at(-1).parts[0].functionResponse.response.content
            : read.body.messages.at(-1).content
        assert.deepEqual(JSON.parse(result), { ok: true, value: kept })
        assert.ok(!JSON.stringify(ask.body).includes(VERDICT) && !JSON.stringify(read.body).includes(SECRET))
      }),
    )
})
