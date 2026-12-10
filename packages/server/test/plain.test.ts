// A fresh standalone installation through its HTTP API and the real SDKs, with a local model gateway.
import { test, vi } from "vite-plus/test"
import { FREE_CHAT_ID } from "@effect-tavern/runtime/src/library.ts"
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
  mock.on({ userMessage: /<draft>/ }, { content: "{}" })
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
      await api("/routing", "PUT", { default: { provider: "mock", model } })
      story = (await api("/stories", "POST", { card: FREE_CHAT_ID })).current
      const transcript: { who: string; texts: string[] }[] = []
      for (const input of ["你好", "再见", "继续"]) {
        if (input === "继续") {
          await api("/packs/language", "PUT", {
            name: "language",
            entries: [{ activation: "always" as const, id: "language", title: "language", text: "请用中文。" }],
          })
          await api(`/stories/${story}`, "PATCH", { pack: "language" })
        }
        requests.length = 0
        const events = await api("/", "POST", { kind: "act", input: { text: input } })
        if (input === "继续") {
          // Three scenes start an independent motifs-only pass. Wait for its trace before changing providers.
          await vi.waitFor(async () => {
            const listing = await api("/stories", "GET")
            assert.equal(listing.stories.find((s: { id: number }) => s.id === story)?.preparing, undefined)
            assert.equal(requests.length, 2)
          })
          assert.match(requests[1], /motifs/)
        } else assert.equal(requests.length, 1, format + " " + events)
        assert.equal(events.match(/^event: change$/gm)?.length, 1, events)
        assert.match(events, /"end":"end"/)
        const body = requests[0]
        transcript.push({ who: "user", texts: [input] })
        if (input !== "继续") {
          assert.ok(!Object.hasOwn(JSON.parse(body), "system"), body)
          assert.ok(!Object.hasOwn(JSON.parse(body), "systemInstruction"), body)
        }
        assert.deepEqual(
          readRequest(body)!.said.map(({ who, texts }) => ({ who, texts })),
          [
            ...(input === "继续" ? [{ who: "system", texts: [standing("language", "请用中文。")] }] : []),
            ...transcript,
          ],
          format,
        )
        transcript.push({ who: format === "gemini" ? "model" : "assistant", texts: ["收到"] })
      }
    }
    const turns = readFileSync(join(dir, "log", "turns.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s))
    const acts = turns.filter((t) => t.action === "act")
    const reviews = turns.filter((t) => t.action === "sleepDirect")
    assert.deepEqual([turns.length, acts.length, reviews.length], [12, 9, 3])
    assert.ok(acts.every((t) => t.end === "landed" && t.calls.length === 1 && t.calls[0].phase === "narrate"))
    assert.ok(reviews.every((t) => t.calls.length === 1 && t.calls[0].phase === "direct"))

    // Reload each saved row through the host. Fresh stories isolate the effective head from prior turns.
    const { card } = await api("/cards/new", "POST", {})
    const local = `/cards/${card.id}/local/pack`
    const head = async () => {
      story = (await api("/stories", "POST", { card: card.id })).current
      requests.length = 0
      await api("/", "POST", { kind: "act", input: { text: "你好" } })
      assert.equal(requests.length, 1)
      return readRequest(requests[0])!
        .said.filter((m) => m.who === "system")
        .flatMap((m) => m.texts)
    }
    await api("/packs/frame", "PUT", {
      name: "Frame",
      entries: [{ activation: "always" as const, id: "style", title: "style", text: "Pack style" }],
    })
    await api(local, "PUT", { pack: "frame" })
    assert.deepEqual(await head(), [standing("style", "Pack style")])
    await api(local, "PUT", { pack: null })
    assert.deepEqual(await head(), [])
    await api(local, "PUT", { pack: "frame" })
    assert.deepEqual(await head(), [standing("style", "Pack style")])
    // A pre-game preview and its dynamic opening read the same selected pack at turn zero.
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
    assert.match(opening[2].texts.join(""), /<stage_directions>\nPlayer note: 写开场\n<\/stage_directions>/)
  } finally {
    host.kill()
    await host.exited
    await gateway.stop(true)
    await mock.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
