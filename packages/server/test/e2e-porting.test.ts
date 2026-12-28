// A SillyTavern card ported in one Agent conversation over real wires, as a player does it: their notes go in as a text
// file, then the card; Agent unrolls it, drafts the port, and asks what it should change in one batch of questions. The
// model here reads its answers off the request it is sent, so a draft that follows them proves they arrived.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import type { ChoiceAnswer, ChoiceItem } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { post } from "./chat-driver.ts"
import { chatOf, pair, say, withLab, type Lab } from "./wire-lab.ts"

type Answers = ChoiceAnswer["answers"]
type Told = { kind: "choice"; answers: Answers; skipped?: string[] }
type Replies = Parameters<Lab["mock"]["on"]>[1]

/** What the model says, request by request; the last word of a conversation's own requests only. */
const script = (lab: Lab, replies: readonly Replies[]) =>
  replies.forEach((reply, sequenceIndex) => lab.mock.on({ model: "claude-opus-5-5", sequenceIndex }, reply))
const call = (id: string, name: string, input: unknown) => ({
  toolCalls: [{ id, name, arguments: JSON.stringify(input) }],
})

/** What the wire carried back for each call, by its id. */
const results = (body: any): Record<string, { ok: boolean; value: any }> =>
  Object.fromEntries(
    body.messages.flatMap((m: any) =>
      Array.isArray(m.content)
        ? m.content.flatMap((b: any) => {
            if (b.type !== "tool_result") return []
            const text = typeof b.content === "string" ? b.content : b.content.map((c: any) => c.text).join("")
            return [[b.tool_use_id, JSON.parse(text)]]
          })
        : [],
    ),
  )
/** The result the model was just handed, as the mock reads the request. */
const handed = (req: { messages: readonly { content?: unknown }[] }) => {
  const content = req.messages.at(-1)!.content
  return JSON.parse(typeof content === "string" ? content : (content as { text: string }[])[0].text).value
}

const NOTES = "移植要求：保留渡口的雨。\n不要数值面板。\n"
/** Over the 16 KiB an Agent's line carries whole, as a card with a lorebook is. */
const TAVERN = JSON.stringify({
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: {
    name: "阿渡",
    description: "{{char}}在渡口撑船，话很少。",
    personality: "",
    scenario: "雨夜，{{user}}来到渡口。",
    first_mes: "「上船吧。」",
    mes_example: "",
    character_book: {
      entries: [
        { id: 0, keys: ["灯"], comment: "船灯", content: "船头的灯从不熄。", insertion_order: 10, enabled: true },
        { id: 1, keys: ["河"], comment: "河志", content: "河水记得每一个渡客。".repeat(700), enabled: true },
      ],
    },
  },
})

const QUESTIONS: ChoiceItem[] = [
  {
    id: "pov",
    question: "用第几人称？",
    options: [
      { id: "second", label: "第二人称", recommended: true },
      { id: "third", label: "第三人称" },
    ],
  },
  {
    id: "keep",
    question: "保留哪些设定？",
    multiSelect: true,
    options: [
      { id: "lamp", label: "船灯" },
      { id: "river", label: "河志" },
      { id: "rain", label: "雨夜" },
    ],
  },
  { id: "voice", question: "阿渡怎么说话？", options: [{ id: "plain", label: "平实" }] },
  { id: "ending", question: "要写结局吗？", options: [{ id: "yes", label: "要" }] },
]
const VOICE = '每句不超过十个字，"别回头"只说一次。\n雨声大的时候不开口。'

test("a player's notes and a SillyTavern card become a draft that follows what they answered", () =>
  withLab("porting", async (lab) => {
    const hash = hashUtf8(TAVERN)
    const port = {
      id: "ferryman",
      title: "雨夜渡口",
      fiction: [{ id: "adu", text: "阿渡在渡口撑船，话很少。" }],
      greetings: [{ text: "「上船吧。」" }],
      lore: [],
      guard: [],
    }
    let draft = ""
    script(lab, [
      { content: "记下了：留雨，不要面板。" },
      call("outline", "cards_unroll", { hash }),
      call("lamp", "cards_unroll", { hash, paths: ["/data/character_book/entries/0"] }),
      { content: "这张卡有一个人物、两条世界书。船灯可以并进人物。" },
      call("first", "cards_draft", { card: port, summary: "照原卡搬过来" }),
      (req) => {
        draft = handed(req).draft.id
        return call("ask", "ask_user", { items: QUESTIONS })
      },
      (req) => {
        const { answers, skipped } = handed(req) as Told
        const set = [
          { path: "/fiction/-", value: { id: "voice", text: answers["voice"].freeText } },
          { path: "/fiction/-", value: { id: "keep", text: answers["keep"].selected.join("、") } },
          { path: "/fiction/-", value: { id: "also", text: answers["keep"].freeText } },
          { path: "/fiction/-", value: { id: "pov", text: answers["pov"].selected.join() } },
          { path: "/fiction/-", value: { id: "open", text: `未定：${skipped?.join()}` } },
        ]
        return call("second", "cards_draft", { edit: { draft, set }, summary: "按回答改过" })
      },
      { content: "改好了，结局先空着。" },
      { content: "结局那题你跳过了，我没有替你定。" },
    ])

    const answers: Answers = {
      pov: { selected: ["third"] },
      keep: { selected: ["rain", "lamp"], freeText: "渡钱是一句真话" },
      voice: { selected: [], freeText: VOICE },
    }
    await lab.boot(undefined, async (base, lib) => {
      const file = (name: string, mediaType: string, text: string) => ({ name, mediaType, text })
      const s = await say(`${base}/chats`, {
        input: { text: "先看我的移植要求", attachments: [file("要求.txt", "text/plain", NOTES)] },
        settings: { mode: "agent", model: pair("anthropic") },
      })
      const chat = (await s.until("created")).conversation
      await s.rest()
      const send = (input: object) => say(`${base}/chats/${chat}/commands`, { kind: "send", input })
      await (
        await send({ text: "再看这张酒馆卡，怎么拆？", attachments: [file("阿渡.json", "application/json", TAVERN)] })
      ).rest()
      const work = await send({ text: "就这么移植，拿不准的问我" })
      const { runId, ask, question } = await work.until("ask")
      assert.deepEqual(question, { kind: "choice", toolCallId: "ask", items: QUESTIONS })
      const res = await post(`${base}/chats/${chat}/answers`, { runId, ask, kind: "choice", answers })
      assert.deepEqual(await res.json(), { answered: true })
      await work.rest()
      await (await send({ text: "结局呢？" })).rest()
      const { nodes } = await chatOf(base, chat)
      assert.deepEqual(
        nodes.map((n) => [n.status, n.fault]),
        Array(4).fill(["generated", undefined]),
      )

      // only the player puts it on the shelf, and what they open is what they asked for
      assert.deepEqual(lib.cards.list(), [])
      const revised = nodes[2].steps
        .flatMap((step) => step.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])))
        .findLast((c) => c.name === "cards_draft")
      assert.ok(revised?.draftId, JSON.stringify(revised))
      const opened = await post(`${base}/drafts/${revised.draftId}/open`, {})
      assert.equal(opened.status, 200, await opened.text())
      const card = lib.cards.list().find((c) => c.id === port.id)
      assert.ok(card)
      const { card: made } = (await (await fetch(`${base}/drafts/${revised.draftId}`)).json()) as {
        card: { fiction: { id: string; text: string }[] }
      }
      assert.deepEqual(Object.fromEntries(made.fiction.map((f) => [f.id, f.text])), {
        adu: port.fiction[0].text,
        voice: VOICE,
        keep: "rain、lamp",
        also: "渡钱是一句真话",
        pov: "third",
        open: "未定：ending",
      })
    })

    const sent = lab.turns().map((r) => r.body)
    assert.equal(sent.length, 9)
    // the notes go whole and stay; the card goes by its hash, and is read through it
    for (const body of sent) assert.ok(JSON.stringify(body.messages).includes(JSON.stringify(NOTES).slice(1, -1)))
    assert.ok(JSON.stringify(sent[1].messages).includes(hash))
    assert.ok(!sent.some((body) => JSON.stringify(body.messages).includes("河水记得每一个渡客。".repeat(700))))
    const { outline, lamp } = results(sent[3])
    assert.deepEqual(
      [outline.value.name, outline.value.triggers.length, outline.value.macros],
      ["阿渡", 2, ["{{char}}", "{{user}}"]],
    )
    assert.deepEqual(
      lamp.value.blocks.map((b: { text: string }) => b.text),
      ["船头的灯从不熄。"],
    )
    // the answers, as given, in the step after them and in the turn after that
    const told = { ok: true, value: { kind: "choice", answers, skipped: ["ending"] } }
    assert.deepEqual([results(sent[6])["ask"], results(sent[8])["ask"]], [told, told])
  }))

/** Every way one question can be answered: skipped, picked, written, or both. */
const ways = (multi: boolean): (Answers[string] | undefined)[] => {
  const picks = multi ? [["a"], ["c", "a"]] : [["b"]]
  return [
    undefined,
    { selected: [], freeText: "自己写的" },
    ...picks.flatMap((selected) => [{ selected }, { selected, freeText: "再补一句" }]),
  ]
}

test("every mix of picks, own words and skips reaches the model as it was given", () =>
  withLab("answers", async (lab) => {
    const options = ["a", "b", "c"].map((id) => ({ id, label: id.toUpperCase() }))
    const mixes = ways(false).flatMap((one) =>
      ways(true).map((many): Told => {
        const answers = { ...(one && { one }), ...(many && { many }) }
        const skipped = [...(one ? [] : ["one"]), ...(many ? [] : ["many"])]
        return { kind: "choice", answers, ...(skipped.length && { skipped }) }
      }),
    )
    script(lab, [
      ...mixes.map((_, n) =>
        call(`ask_${n}`, "ask_user", {
          items: [
            { id: "one", question: `第 ${n} 问，选一个`, options },
            { id: "many", question: `第 ${n} 问，选几个`, options, multiSelect: true },
          ],
        }),
      ),
      { content: "都知道了。" },
    ])
    await lab.boot(undefined, async (base) => {
      const s = await say(`${base}/chats`, {
        input: { text: "问我" },
        settings: { mode: "agent", model: pair("anthropic") },
      })
      const chat = (await s.until("created")).conversation
      for (const [n, { answers }] of mixes.entries()) {
        const { runId, ask } = await s.until("ask")
        const reply = async (body: object) =>
          (await post(`${base}/chats/${chat}/answers`, { runId, ask, kind: "choice", answers: body })).json()
        // a reply that does not fit leaves the question open for one that does
        if (n === 0)
          for (const wrong of [
            { one: { selected: ["a", "b"] } },
            { one: { selected: ["z"] } },
            { one: { selected: [], freeText: "  " } },
            { other: { selected: ["a"] } },
            { many: { selected: ["a", "a"] } },
          ])
            assert.deepEqual(await reply(wrong), { answered: false }, JSON.stringify(wrong))
        assert.deepEqual(await reply(answers), { answered: true })
      }
      await s.rest()
      const [turn] = (await chatOf(base, chat)).nodes
      assert.equal(turn.status, "generated", JSON.stringify(turn.fault))
    })
    const last = results(lab.turns().at(-1)!.body)
    assert.deepEqual(
      mixes.map((_, n) => last[`ask_${n}`]),
      mixes.map((value) => ({ ok: true, value })),
    )
  }))
