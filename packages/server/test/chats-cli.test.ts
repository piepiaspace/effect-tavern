import { test } from "vite-plus/test"
import assert from "node:assert/strict"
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
    const opened = await ok("new", "--mode", "agent", "--agent-prompt", "brief", "--auto-apply", "hello")
    const id = opened.find((frame) => frame.kind === "created").conversation
    assert.deepEqual((await ok("settings", String(id)))[0].settings, {
      mode: "agent",
      agentPrompt: "brief",
      autoApply: true,
    })
    assert.deepEqual(
      (await ok("settings", String(id), "mode=playground", "system=short", "auto-apply=false"))[0].settings,
      {
        systemPrompt: "short",
        agentPrompt: "brief",
      },
    )
    await ok("send", String(id), "again")
    const [rows] = await ok("list")
    assert.equal(rows[0].id, id)
    assert.equal(rows[0].turns, 2)
    assert.equal((await chat("answer", String(id), "run", "ask", "maybe")).code, 2)
    await ok("remove", String(id))
    assert.deepEqual(await ok("list"), [[]])
  }))
