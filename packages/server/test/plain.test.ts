// A fresh standalone installation through its HTTP API and the real SDKs, with a local model gateway.
import { test } from "vite-plus/test"
import { LLMock } from "@copilotkit/aimock"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readRequest } from "../src/logbook/body.ts"

const standing = (title: string, body: string) =>
  `<standing_context>\n<item title="${title}">\n${body}\n</item>\n</standing_context>`

const requests: string[] = []

test("tavern start prints its exchanges in plain text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-plain-"))
  const mock = new LLMock({ port: 0 })
  mock.on({}, { content: "收到" })
  await mock.start()
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text()
      requests.push(body)
      const url = new URL(req.url)
      return fetch(mock.url + url.pathname + url.search, { method: "POST", headers: req.headers, body })
    },
  })
  const host = Bun.spawn(
    ["bun", new URL("../bin/tavern.ts", import.meta.url).pathname, "start", "--headless", "-p", "0"],
    {
      env: { ...process.env, TAVERN_DATA: dir, DATA: dir, MODEL: "" },
      stdout: "ignore",
      stderr: "ignore",
    },
  )

  try {
    const address = join(dir, "tavern.db.address")
    const deadline = performance.now() + 5000
    while (!existsSync(address)) {
      assert.ok(performance.now() < deadline && host.exitCode === null, "tavern start did not publish its address")
      await Bun.sleep(25)
    }
    const base = JSON.parse(readFileSync(address, "utf8")).url
    let story = 0
    const api = async (path: string, method: string, data?: unknown) => {
      const response = await fetch(new URL(base).origin + "/api" + path, {
        method,
        headers: { "x-tavern-story": String(story) },
        body: JSON.stringify(data),
      })
      const text = await response.text()
      assert.ok(response.ok, text)
      return path === "/" ? text : JSON.parse(text)
    }
    await api("/packs/starter", "DELETE") // nothing of the player's: a turn is narrate alone, its head empty
    const secret = await api("/secrets", "POST", { name: "mock", value: "test-key" })
    const models = [
      ["anthropic", "claude-haiku-5-5"],
      ["gemini", "gemini-2.5-flash"],
      ["openai-compatible", "gpt-5"],
    ] as const
    for (const [format, model] of models) {
      await api("/providers/mock", "PUT", {
        name: "Mock",
        enabled: true,
        defaultFormat: format,
        endpoints: { [format]: { url: gateway.url.origin } },
        secret: secret.id,
        models: [{ id: model }],
      })
      await api("/agents/builtin:narrator", "PUT", {
        delta: { works: { narrate: { model: { provider: "mock", model } } } },
      })
      const blank = (await api("/cards/new", "POST", {})).card.id
      story = (await api("/stories", "POST", { card: blank })).current
      await api(`/stories/${story}`, "PATCH", { pack: null })
      const transcript: { who: string; texts: string[] }[] = []
      let hasLanguagePack = false
      for (const input of ["你好", "再见", "继续", "晚安"]) {
        if (input === "继续") {
          await api("/packs/language", "PUT", {
            name: "language",
            entries: [{ activation: "always" as const, id: "language", title: "language", text: "请用中文。" }],
          })
          await api(`/stories/${story}`, "PATCH", { pack: "language" })
          hasLanguagePack = true
        }
        requests.length = 0
        const events = await api("/", "POST", { kind: "advance", input: { text: input } })
        assert.equal(requests.length, 1, format + " " + events)
        // the turn's node, written pending, then with what its lookup landed, then with its prose
        assert.equal(events.match(/^event: change$/gm)?.length, 3, events)
        assert.match(events, /"proseStatus":"generated"/)
        const body = requests[0]
        if (!hasLanguagePack) {
          assert.ok(!Object.hasOwn(JSON.parse(body), "system"), body)
          assert.ok(!Object.hasOwn(JSON.parse(body), "systemInstruction"), body)
        }
        assert.deepEqual(
          readRequest(body)!.said.map(({ who, texts }) => ({ who, texts })),
          [
            ...(hasLanguagePack ? [{ who: "system", texts: [standing("language", "请用中文。")] }] : []),
            ...transcript,
            { who: "user", texts: [`<input>\n${input}\n</input>`] },
          ],
          format,
        )
        transcript.push({ who: "user", texts: [input] })
        transcript.push({ who: format === "gemini" ? "model" : "assistant", texts: ["收到"] })
      }
    }
    const logFile = join(dir, "log", "turns.jsonl")
    const logDeadline = performance.now() + 5000
    let turns: { end: string; calls: { phase: string }[] }[] = []
    while (performance.now() < logDeadline) {
      if (existsSync(logFile)) {
        const raw = readFileSync(logFile, "utf8").trim()
        if (raw) {
          const lines = raw.split("\n")
          if (lines.length >= 12) {
            turns = lines.map((s) => JSON.parse(s))
            break
          }
        }
      }
      await Bun.sleep(25)
    }
    assert.equal(turns.length, 12)
    assert.ok(turns.every((t) => t.end === "landed" && t.calls.length === 1 && t.calls[0].phase === "narrate"))

    // Reload each saved row through the host. Fresh stories isolate the effective head from prior turns.
    const { card } = await api("/cards/new", "POST", {})
    const head = async (pack: string | null) => {
      story = (await api("/stories", "POST", { card: card.id })).current
      await api(`/stories/${story}`, "PATCH", { pack })
      requests.length = 0
      await api("/", "POST", { kind: "advance", input: { text: "你好" } })
      assert.equal(requests.length, 1)
      return readRequest(requests[0])!
        .said.filter((m) => m.who === "system")
        .flatMap((m) => m.texts)
    }
    await api("/packs/frame", "PUT", {
      name: "Frame",
      entries: [{ activation: "always" as const, id: "style", title: "style", text: "Pack style" }],
    })
    assert.deepEqual(await head("frame"), [standing("style", "Pack style")])
    assert.deepEqual(await head(null), [])
    // A pre-game preview and its dynamic opening read the same default pack at turn zero.
    const { name, entries } = (await api("/packs", "GET")).find((p: { id: string }) => p.id === "frame")
    await api("/packs/frame", "PUT", { name, entries, default: true })
    const whole = await api(`/cards/${card.id}/whole`, "GET")
    await api("/cards?replace=1", "POST", { ...whole.card, greetings: [{ note: "写开场" }] })
    const preview = await api("/preview", "POST", { facet: "card", cardId: card.id, greetingIndex: 0 })
    assert.ok(JSON.stringify(preview.messages).includes("Pack style"))
    story = (await api("/stories", "POST", { card: card.id })).current
    requests.length = 0
    await api("/", "POST", { kind: "greet", greeting: 0 })
    assert.equal(requests.length, 1)
    const opening = readRequest(requests[0])!.said
    assert.deepEqual(
      opening.slice(0, 2).map(({ who, texts }) => [who, texts]),
      [
        ["system", [standing("style", "Pack style")]],
        ["user", ["Continue."]],
      ],
    )
    assert.equal(opening[2].who, "system")
    assert.match(opening[2].texts.join(""), /<player_note>\nPlayer note: 写开场\n<\/player_note>/)
  } finally {
    host.kill()
    await host.exited
    await gateway.stop(true)
    await mock.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
