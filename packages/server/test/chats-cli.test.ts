import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { terminalAnswer } from "../src/cli/chat-answer.ts"
import { run } from "../bin/tavern.ts"
import { withTempDir } from "./helpers.ts"

test("chat CLI opens, continues and removes one conversation and validates answers", () =>
  withTempDir("tavern-chat-cli-", async (dir) => {
    const chat = async (...args: string[]) => {
      let out = "",
        err = ""
      const code = await run(["--json", "chat", ...args], {
        env: { DATA: dir, MODEL: "fake" },
        cwd: dir,
        home: dir,
        out: { write: (s) => void (out += s) },
        err: { write: (s) => void (err += s) },
      })
      return { out, err, code }
    }
    const ok = async (...args: string[]) => {
      const { code, out, err } = await chat(...args)
      assert.equal(code, 0, err)
      return out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    }
    const opened = await ok("new", "--mode", "agent", "--window", "8192", "hello")
    const id = opened.find((frame) => frame.kind === "created").conversation
    assert.deepEqual((await ok("settings", String(id)))[0].settings, { mode: "agent", window: { ceiling: 8192 } })
    assert.notEqual((await chat("settings", String(id), "mode=playground")).code, 0)
    assert.deepEqual((await ok("settings", String(id), "window=default"))[0].settings, { mode: "agent" })
    // what an Agent chat does not take is refused, not dropped
    for (const refused of [
      await chat("settings", String(id), "effort=high"),
      await chat("new", "--mode", "agent", "--top-p", "0.5", "hi"),
    ])
      assert.match(refused.err, /takes model and window.*tavern agent set builtin:author/)
    const play = await ok("new", "--temperature", "0", "--top-p", "0.5", "--max-output-tokens", "1024", "hello")
    const playId = String(play.find((frame) => frame.kind === "created").conversation)
    assert.deepEqual((await ok("settings", playId))[0].settings, {
      sampling: { temperature: 0, topP: 0.5, maxOutputTokens: 1024 },
    })
    assert.deepEqual(
      (await ok("settings", playId, "system=shorter", "temperature=0.4", "max-output-tokens=default"))[0].settings,
      { systemPrompt: "shorter", sampling: { temperature: 0.4, topP: 0.5 } },
    )
    await ok("remove", playId)
    assert.notEqual((await chat("settings", String(id), "top-p=2")).code, 0)
    await ok("send", String(id), "again")
    const [rows] = await ok("list")
    assert.equal(rows[0].id, id)
    assert.equal(rows[0].turns, 2)
    assert.equal((await chat("answer", String(id), "run", "ask", "maybe")).code, 2)
    assert.deepEqual(await ok("answer", String(id), "run", "ask", "dismiss"), [{ answered: false }])
    assert.equal((await chat("answer", String(id), "run", "ask", '{"kind":"choice","answers":{"x":{}}}')).code, 2)
    await ok("remove", String(id))
    assert.deepEqual(await ok("list"), [[]])
  }))

test("a terminal approval takes one call at a time", async () => {
  const q = { kind: "approval", toolCallId: "a", op: "x", title: "X", because: "mutatesAsset", input: {} } as const
  const typed = (line: string) =>
    terminalAnswer(
      q,
      async () => line,
      () => {},
    )
  assert.deepEqual(await typed("y"), { kind: "approval", approve: true })
  assert.deepEqual(await typed("auto"), { kind: "approval", approve: false })
})

test("terminal questions retry invalid choices and support multi-select, free text and skips", async () => {
  const options = [
    { id: "a", label: "A", recommended: true },
    { id: "b", label: "B" },
  ]
  const q = {
    kind: "choice",
    toolCallId: "q",
    items: [
      { id: "one", question: "One?", options },
      { id: "many", question: "Many?", options, multiSelect: true },
      { id: "write", question: "Anything?", options: [] },
    ],
  } as const
  const lines = ["1,2", "2", "1,2", ":Keep This"]
  let output = ""
  const answer = await terminalAnswer(
    q,
    async () => lines.shift(),
    (s) => void (output += s),
  )
  assert.match(output, /"A" [*]/)
  assert.deepEqual(answer, {
    kind: "choice",
    answers: {
      one: { selected: ["b"] },
      many: { selected: ["a", "b"] },
      write: { selected: [], freeText: "Keep This" },
    },
  })
  assert.deepEqual(
    await terminalAnswer(
      q,
      async () => undefined,
      () => {},
    ),
    { kind: "choice", answers: {} },
  )
  // a blank line skips its question alone; the end of input leaves out the rest
  const some = ["", "1"]
  assert.deepEqual(
    await terminalAnswer(
      q,
      async () => some.shift(),
      () => {},
    ),
    { kind: "choice", answers: { many: { selected: ["a"] } } },
  )
})
