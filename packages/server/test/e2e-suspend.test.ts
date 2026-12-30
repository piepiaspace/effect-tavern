// One Agent turn over real wires, killed and resumed: the model asks for three tools at once, A an outside MCP server's
// (its output over the inline limit), B and C questions to the player (`ask_user`). The app dies at B's question;
// opened again on the same file, B and C are answered, and the model reads the rest of A, stamps directly with the
// player's chosen mark and ends. Claude's own thinking comes back byte for byte in every later request: aimock, strict,
// refuses it otherwise.
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { defineOp, type AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { PAGE_BYTES, pageOf } from "@effect-tavern/runtime/src/agent-core/tool-policy.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { Effect, Schema } from "effect"
import { post } from "./chat-driver.ts"
import { breakpoints, outline } from "./wire-contract.ts"
import { chatOf, pair, say, withLab } from "./wire-lab.ts"

const SIGNATURE = "sig_step0_immutable"
const THOUGHT = "三件事可以一起做：先查卷宗，再请教玩家两个取舍。"
const FEEDBACK = "改用朱砂小印。"
/** Over 16 KiB of UTF-8 in many lines, Chinese and Latin. */
const archive = Array.from(
  { length: 420 },
  (_, i) => `第 ${i + 1} 卷 · The lantern at the bridge went out ${i} times · 桥头的灯笼灭了`,
).join("\n")

const askB = { items: [{ id: "style", question: "用哪种印风？", options: [{ id: "big", label: "大印" }] }] }
const askC = { items: [{ id: "ink", question: "印泥怎么选？", options: [{ id: "heavy", label: "重墨" }] }] }

const stamps = () => {
  const run = { c: [] as string[] }
  const op = defineOp({
    name: "cards.stampc",
    title: "Stamp c",
    description: "Stamp a card.",
    input: Schema.Struct({ mark: Schema.String }),
    output: Schema.Struct({ stamped: Schema.String }),
    effects: { mutatesAsset: true },
    tier: "direct",
    run: ({ mark }) => Effect.sync(() => (run.c.push(mark), { stamped: mark })),
  })
  return { run, ops: [op as AnyOp] }
}

test("a parallel batch survives a cold restart, two questions and a paged output, its signed thinking untouched", () =>
  withLab("suspend", async (lab) => {
    const { run, ops } = stamps()
    const hash = hashUtf8(archive)
    const second = pageOf(archive, 0).nextOffset!
    lab.mcp.addTool({ name: "archive", description: "Read the archive.", inputSchema: { type: "object" } })
    lab.mcp.onToolCall("archive", () => archive)
    lab.mock.on(
      { toolCallId: "fix_c" },
      { content: "三件事都办妥了。", usage: { input_tokens: 40, output_tokens: 9, cache_read_input_tokens: 900 } },
    )
    lab.mock.on(
      { toolCallId: "slot_c", toolResultContains: FEEDBACK },
      {
        reasoning: "玩家要小印。先把卷宗读完。",
        toolCalls: [
          { id: "page_a", name: "read_output", arguments: { hash, offset: second } },
          { id: "fix_c", name: "cards_stampc", arguments: { mark: "朱砂小印" } },
        ],
      },
    )
    lab.mock.on(
      { userMessage: "办三件事", hasToolResult: false },
      {
        reasoning: THOUGHT,
        reasoningSignature: SIGNATURE,
        toolCalls: [
          { id: "slot_a", name: "mcp__archive__archive", arguments: {} },
          { id: "slot_b", name: "ask_user", arguments: askB },
          { id: "slot_c", name: "ask_user", arguments: askC },
        ],
      },
    )
    const ran = () =>
      lab.mock.getRequests().filter((r) => r.path.startsWith("/mcp") && JSON.stringify(r).includes('"tools/call"'))
        .length

    let chat = 0
    await lab.boot(ops, async (base) => {
      const saved = await post(`${base}/external-mcp/archive`, { url: lab.mcpUrl(), name: "Archive" }, "PUT")
      assert.ok(saved.ok, await saved.text())
      const grant = await post(
        `${base}/agents/builtin:author`,
        {
          delta: {
            works: { chat: { model: pair("anthropic"), effort: "high" } },
            externalMcp: [{ serverId: "archive", tools: ["archive"] }],
          },
        },
        "PUT",
      )
      assert.ok(grant.ok, await grant.text())
      const s = await say(`${base}/chats`, {
        input: { text: "办三件事" },
        settings: { mode: "agent" },
      })
      chat = (await s.until("created")).conversation
      assert.equal((await s.until("ask")).question.toolCallId, "slot_b")
      // the question is out, so what it stands on is already on the disk
      const db = new Database(lab.file, { readonly: true })
      try {
        assert.equal(db.query<{ n: number }, []>("select count(*) n from agent_checkpoint").get()?.n, 1)
        assert.equal(
          db.query<{ body: string }, [string]>("select body from blob where hash=?").get(hash)?.body,
          archive,
        )
      } finally {
        db.close()
      }
      await s.close()
    })
    assert.equal(ran(), 1)
    assert.deepEqual(run, { c: [] })

    await lab.boot(ops, async (base) => {
      const [open] = (await chatOf(base, chat)).resumable ?? []
      assert.equal(open.ask, "slot_b")
      const s = await say(`${base}/chats/${chat}/resume`, {
        runId: open.runId,
        ask: open.ask,
        kind: "choice",
        answers: { style: { selected: ["big"] } },
      })
      const { runId, ask, question } = await s.until("ask")
      assert.equal(question.toolCallId, "slot_c")
      const res = await post(`${base}/chats/${chat}/answers`, {
        runId,
        ask,
        kind: "choice",
        answers: { ink: { selected: [], freeText: FEEDBACK } },
      })
      assert.ok(res.ok, await res.text())
      await s.rest()
      const [turn] = (await chatOf(base, chat)).nodes
      assert.equal(turn.status, "generated", JSON.stringify(turn.fault))
    })
    assert.equal(ran(), 1, "A ran once across the restart")
    assert.deepEqual(run, { c: ["朱砂小印"] })

    // ── the wire ──
    const sent = lab.turns()
    assert.deepEqual(
      sent.map((r) => r.status),
      [200, 200, 200],
    )
    assert.deepEqual(outline("anthropic", sent[2].body), [
      "user: text",
      "assistant: thinking call×3",
      "user: result×3",
      "assistant: thinking call×2",
      "user: result×2",
    ])
    for (const { body } of sent.slice(1)) {
      assert.deepEqual(body.messages[1].content[0], { type: "thinking", thinking: THOUGHT, signature: SIGNATURE })
      assert.deepEqual([body.tools, body.system.length], [sent[0].body.tools, sent[0].body.system.length])
      assert.ok(breakpoints(body) > 1, "the prefix is still read back after the restart")
    }
    const [a, b, c] = sent[1].body.messages[2].content
    assert.deepEqual([a.is_error, b.is_error, c.is_error].map(Boolean), [false, false, false])
    const excerpt = JSON.stringify(a.content)
    assert.ok(excerpt.includes(hash) && excerpt.includes("第 1 卷") && excerpt.includes("第 420 卷"))
    assert.ok(Buffer.byteLength(excerpt) < PAGE_BYTES)
    assert.match(JSON.stringify(c.content), new RegExp(FEEDBACK))
    const page = JSON.parse(
      sent[2].body.messages[4].content[0].content[0]?.text ?? sent[2].body.messages[4].content[0].content,
    )
    assert.deepEqual(page, { ok: true, value: pageOf(archive, second) })
    assert.ok(Buffer.byteLength(page.value.text) <= PAGE_BYTES)
    assert.equal(archive.slice(second, second + page.value.text.length), page.value.text)

    // ── the file, offline ──
    const summary = await lab.inspect("t.db")
    assert.equal(summary.facts.rows.agent_checkpoint, 0)
    const node = await lab.inspect("t.db", "turn", "0", "--chat", String(chat), "--full")
    assert.equal(node.status, "generated")
    assert.deepEqual(
      node.steps.filter((s: { kind: string }) => s.kind === "tool").map((s: any) => [s.name, s.status]),
      [
        ["mcp__archive__archive", "completed"],
        ["ask_user", "completed"],
        ["ask_user", "completed"],
        ["read_output", "completed"],
        ["cards_stampc", "completed"],
      ],
    )
    assert.equal(node.steps.find((s: { hash: string | null }) => s.hash === hash).output.text, archive)
    const blobs = await lab.inspect("t.db", "blobs", "--limit", "0")
    assert.ok(JSON.stringify(blobs).includes(hash))
    // every request, before the restart and after it, says where each of its messages came from
    assert.deepEqual(
      node.calls.map((c: any) => [c.phase, c.troubles, c.trace.length > 0 && c.trace.every((t: any) => t.source)]),
      [0, 1, 2].map((step) => [`chat step ${step}`, [], true]),
    )
  }))
