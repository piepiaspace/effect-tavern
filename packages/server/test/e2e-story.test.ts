// A story's turn over real wires, every stage an Agent: narrate wears a hat whose tail ends in a prefill, record looks
// at the state to its last step and settles there. Read back afterwards by `tavern inspect`, from the file and from the
// story's backup: where each message of each request came from, and what was left out of it.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "vite-plus/test"
import type { MessageTrace, OmittedItem } from "@effect-tavern/runtime/src/trace.ts"
import { HatId } from "@effect-tavern/runtime/src/ids.ts"
import { Effect, Stream } from "effect"
import { outline } from "./wire-contract.ts"
import { pair, withLab } from "./wire-lab.ts"

const HAT = {
  id: HatId.make("stage"),
  name: "Stage",
  narrate: {
    lead: [{ role: "system", text: "HAT_LEAD" }],
    head: [
      { role: "user", text: "HAT_HEAD_ASK" },
      { role: "assistant", text: "HAT_HEAD_ANSWER" },
    ],
    tail: [
      { role: "user", text: "HAT_TAIL_KEPT" },
      { role: "assistant", text: "HAT_PREFILL" },
    ],
  },
  review: { head: [{ role: "system", text: "HAT_REVIEW" }] },
} as const
const PROSE = "她在观星台收了伞。"
const keptHat = ["HAT_LEAD", "HAT_HEAD_ASK", "HAT_HEAD_ANSWER", "HAT_TAIL_KEPT", "CARD_SETTING"]
const inspect = (id: string) => ({
  id,
  name: "code_run",
  arguments: { code: "return { kind: 'inspect', value: host.state.get() }" },
})

interface Filed {
  phase: string
  trace: MessageTrace[]
  omitted: OmittedItem[]
}
/** Where a request's messages came from, each source by its path or its label. */
const sources = (call: Filed): string[] =>
  call.trace.flatMap((t) => [t.source, ...t.spans.map((s) => s.source)]).flatMap((s) => s?.path ?? s?.label ?? [])
const marks = (value: unknown): number[] =>
  (value as object[]).flatMap((m, i) => (JSON.stringify(m).includes('"cache_control"') ? [i] : []))

test("a hatted Agent turn settles in its reserve, and the file tells where each request came from", () =>
  withLab("story", async (lab) => {
    const commit = { id: "settle", name: "commit", arguments: { state: { place: "观星台" }, events: ["到了观星台"] } }
    lab.mock.on({ toolCallId: "rec_2" }, { reasoning: "再看一眼就交。", toolCalls: [inspect("rec_3"), commit] })
    lab.mock.on({ toolCallId: "rec_1" }, { reasoning: "再看一眼。", toolCalls: [inspect("rec_2")] })
    lab.mock.on(
      { predicate: (_req, sent) => !!sent?.raw.includes("<state_schema>") },
      { reasoning: "先看看。", toolCalls: [inspect("rec_1")] },
    )
    lab.mock.on(
      { userMessage: "HAT_TAIL_KEPT" },
      { reasoning: "写一场雨。", toolCalls: [{ id: "tell", name: "deliver", arguments: { text: PROSE } }] },
    )
    let story = ""
    await lab.boot(undefined, async (base, lib, data) => {
      data.hats.put(HAT)
      lib.agents.set("builtin:narrator", {
        works: { narrate: { model: pair("anthropic"), hat: HAT.id } },
        packs: { narrate: true },
      })
      lib.agents.set("builtin:worldkeeper", { works: { record: { model: pair("anthropic"), hat: HAT.id } } })
      const { id } = lib.cards.create()
      lib.cards.save(id, {
        ...lib.cards.get(id),
        title: "观星台",
        fiction: [{ id: "setting", text: "CARD_SETTING" }],
        state: {
          schema: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
          initial: { place: "山门" },
        },
        pipeline: {
          lookup: false,
          narrate: true,
          record: true,
          theater: false,
          polish: false,
          offstage: false,
        },
      })
      const s = lib.stories.create(id)
      story = String(s)
      const input = { text: "上山" }
      const preview = lib.preview({ facet: "story", storyId: s, input })
      assert.equal(preview.connection.execution, "agent")
      const projected = JSON.stringify(preview.messages)
      for (const kept of keptHat) assert.ok(projected.includes(kept), kept)
      assert.doesNotMatch(projected, /HAT_PREFILL|HAT_REVIEW/)
      assert.ok(preview.omitted.some((o) => o.id === "narrate.tail[1]" && o.reason === "agent_protocol_incompatible"))
      assert.equal(lab.turns().length, 0)
      await Effect.runPromise(Stream.runDrain(lib.turn(s).start({ kind: "advance", input })))
      const res = await fetch(`${base}/stories/${story}/export.json`)
      assert.equal(res.status, 200)
      writeFileSync(join(lab.dir, "backup.json"), await res.text())
    })

    // ── the wire ──
    const sent = lab.turns()
    assert.deepEqual(
      sent.map((r) => r.status),
      [200, 200, 200, 200],
    )
    const [narrate, look, again, reserve] = sent.map((r) => r.body)
    // the hat keeps every message of its own but the prefill no tool loop could go on from
    const told = JSON.stringify(narrate)
    for (const kept of keptHat) assert.ok(told.includes(kept), kept)
    assert.doesNotMatch(told, /HAT_PREFILL|HAT_REVIEW/)
    // every other stage wears its review
    for (const body of [look, again, reserve]) {
      assert.match(JSON.stringify(body.system), /HAT_REVIEW/)
      assert.doesNotMatch(JSON.stringify(body), /HAT_LEAD|HAT_TAIL_KEPT|HAT_PREFILL/)
    }
    // the reserve sends the same tools, byte for byte, reads the cached prefix and writes none past it
    for (const body of [again, reserve])
      assert.deepEqual(JSON.stringify([body.tools, body.tool_choice]), JSON.stringify([look.tools, look.tool_choice]))
    assert.deepEqual(outline("anthropic", reserve), [
      "user: text",
      "assistant: thinking call",
      "user: result",
      "assistant: thinking call",
      "user: result text",
    ])
    assert.equal(marks(again.messages).at(-1), again.messages.length - 1)
    assert.equal(marks(reserve.messages).at(-1), again.messages.length - 1)
    assert.match(reserve.messages.at(-1).content.at(-1).text, /last step/)

    // ── the file and the backup, offline ──
    const from = (file: string) =>
      lab.inspect(file, "turn", "0", ...(file === "t.db" ? ["--story", story] : []), "--full")
    const [filed, kept] = [await from("t.db"), await from("backup.json")]
    for (const node of [filed, kept]) {
      assert.deepEqual([node.status, node.prose.text, node.troubles], ["generated", PROSE, []])
      assert.match(JSON.stringify(node.fields), /到了观星台/)
    }
    assert.deepEqual({ ...kept, calls: [], conversation: null }, { ...filed, calls: [], conversation: null })
    const calls = filed.calls as Filed[]
    assert.deepEqual(
      calls.map((c) => c.phase),
      ["narrate", "record"],
    )
    const [narrated, recorded] = calls
    assert.ok(sources(narrated).includes("harness.narrate.agent"))
    assert.ok(sources(narrated).includes("fiction.setting"))
    assert.ok(sources(recorded).includes("agent.closing"))
    assert.ok(recorded.trace.some((t) => t.source?.hatStage === "review"))
    for (const c of calls)
      assert.deepEqual(
        c.omitted.map((o) => [o.id, o.reason, o.preview]),
        [["narrate.tail[1]", "agent_protocol_incompatible", "HAT_PREFILL"]],
        c.phase,
      )
    const [, , last] = (calls[1] as any).reply.text ? JSON.parse((calls[1] as any).reply.text).trace : []
    assert.deepEqual(
      last.calls.map((c: any) => [c.toolCallId, c.result.ok ? "ok" : c.result.code]),
      [
        ["rec_3", "finalize_only"],
        ["settle", "ok"],
      ],
    )
  }))
