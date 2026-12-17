// The capabilities' doors (runtime capabilities/doors.ts) over HTTP and on the command line: each capability alone, on
// the host's models, with no story, row or session; the same answer through every door.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fake, type FakeReply } from "@effect-tavern/provider"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { doorNames } from "@effect-tavern/runtime/src/capabilities/doors.ts"
import { polish } from "@effect-tavern/runtime/src/capabilities/polish.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import { run as tavernCli } from "../bin/tavern.ts"
import { open } from "../src/data.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { app, listen } from "../src/serve.ts"
import { tavern } from "../src/tavern.ts"
import { withServer, withTempDir } from "./helpers.ts"

const scripted = fake((call) => defaultAnswer(readStage(call), { options: [] }))
const prose = `${"雨".repeat(240)}。他的指节攥得发白。`
const polishInput = { prose, lexicon: [{ id: "k", pattern: "指节.{0,18}?白" }] }
const stateSpec = {
  schema: { type: "object", properties: { hp: { type: "integer", minimum: 0 } }, required: ["hp"] },
  initial: { hp: 3 },
}

const post = (wire: (r: Request) => Promise<Response>, name: string, body: unknown, init: RequestInit = {}) =>
  wire(
    new Request(`http://127.0.0.1:7777/capabilities/${name}`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
    }),
  )

const cli = async (argv: string[], env: Record<string, string>, stdin = "") => {
  let out = ""
  let err = ""
  const code = await tavernCli(argv, {
    env: { MODEL: "fake", ...env },
    home: env.DATA,
    cwd: env.DATA,
    out: { write: (s) => void (out += s) },
    err: { write: (s) => void (err += s) },
    stdin: async () => stdin,
  })
  return { code, out, err }
}

test("a capability that needs no model answers on a host with no connection; one that needs one says so", async () => {
  const { handler } = tavern({ data: open(":memory:") })
  const holds = await post(handler, "world/holds", {
    stateSpec,
    state: { hp: 0 },
    when: { path: "state.hp", op: "lte", value: 0 },
  })
  assert.equal(holds.status, 200)
  assert.deepEqual(await holds.json(), { holds: true })
  const doc = await post(handler, "prompt/narrate", { card: chat, input: { text: "Knock." } })
  assert.equal(doc.status, 200)
  const compiled = (await doc.json()) as { messages: unknown[]; traces: unknown[]; cache?: string }
  assert.ok(compiled.messages.length > 0 && compiled.traces.length === compiled.messages.length)
  assert.equal(compiled.cache, "off") // a lone call writes no cache
  const unrouted = await post(handler, "polish", polishInput)
  assert.equal(unrouted.status, 400)
  assert.deepEqual(await unrouted.json(), {
    code: "no-model",
    message: (await polishMessage()) ?? "",
    capability: "polish",
  })
  // a streaming door says it in its stream
  const narrated = await post(handler, "narrate", { card: chat, input: { text: "Knock." } })
  assert.equal(narrated.headers.get("content-type"), "text/event-stream")
  const frames: { kind: string; code?: string; capability?: string }[] = []
  await readTurnEvents(narrated.body!, (f: { kind: string }) => void frames.push(f))
  assert.deepEqual(
    frames.map((f) => [f.kind, f.code, f.capability]),
    [["error", "no-model", "narrate"]],
  )
})

/** NoModel's own words, as the no-model answer carries them. */
const polishMessage = async () => {
  const { NoModel } = await import("@effect-tavern/provider/src/providers.ts")
  return new NoModel().message
}

test("the same input through the Promise, HTTP and CLI doors gets the same answer", async () => {
  await withTempDir("tavern-capability-", async (dir) => {
    const inProcess = await polish(polishInput, { model: scripted })
    assert.equal(inProcess.callsMade, 1) // a model call was made: the routing reaches the scripted model
    const { handler } = tavern({ data: open(":memory:"), model: () => scripted, pinned: true })
    const http = await (await post(handler, "polish", polishInput)).json()
    const file = join(dir, "in.json")
    writeFileSync(file, JSON.stringify(polishInput))
    const env = { DATA: join(dir, "library") }
    const fromFile = await cli(["capability", "polish", "--file", file], env)
    assert.equal(fromFile.code, 0, fromFile.err)
    const fromStdin = await cli(["capability", "polish"], env, JSON.stringify(polishInput))
    assert.equal(fromStdin.code, 0, fromStdin.err)
    // and against a running tavern, over the network
    const running = tavern({ data: open(":memory:"), model: () => scripted, pinned: true, scripted: true })
    const server = listen(app(running.handler), "127.0.0.1", 0)
    const remote = await cli(
      ["capability", "polish", "--server", `http://127.0.0.1:${server.port}`, "--file", file],
      env,
    )
    await server.stop(true)
    assert.equal(remote.code, 0, remote.err)
    const wired = JSON.parse(JSON.stringify(inProcess))
    assert.deepEqual(http, wired)
    assert.deepEqual(JSON.parse(fromFile.out), wired)
    assert.deepEqual(JSON.parse(fromStdin.out), wired)
    assert.deepEqual(JSON.parse(remote.out), wired)
  })
})

test("narrate streams its prose over SSE and on the command line", async () => {
  await withTempDir("tavern-capability-", async (dir) => {
    const { handler } = tavern({ data: open(":memory:"), model: () => scripted, pinned: true })
    const input = { card: chat, input: { text: "Knock." } }
    const response = await post(handler, "narrate", input)
    assert.equal(response.status, 200)
    const frames: {
      kind: string
      part?: { type: string; text: string }
      output?: { kind: string; parts: { text: string }[] }
    }[] = []
    assert.equal(await readTurnEvents(response.body!, (f: (typeof frames)[number]) => void frames.push(f)), true)
    const output = frames.at(-1)!
    assert.equal(output.kind, "output")
    assert.equal(output.output!.kind, "prose")
    const streamed = frames
      .filter((f) => f.kind === "delta")
      .map((f) => f.part!.text)
      .join("")
    assert.ok(streamed.length > 0)
    assert.equal(streamed, output.output!.parts.map((p) => p.text).join(""))
    const env = { DATA: join(dir, "library") }
    const text = await cli(["capability", "narrate"], env, JSON.stringify(input))
    assert.equal(text.code, 0, text.err)
    assert.equal(text.out, `${streamed}\n`)
    const lines = await cli(["capability", "narrate", "--jsonl"], env, JSON.stringify(input))
    const read = lines.out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string })
    assert.deepEqual(read, JSON.parse(JSON.stringify(frames)))
    const only = await cli(["capability", "narrate", "--json"], env, JSON.stringify(input))
    assert.deepEqual(JSON.parse(only.out), output.output)
  })
})

test("on the command line, a capability's refusal is worded like any other, and is one JSON line under --json", async () => {
  await withTempDir("tavern-capability-", async (dir) => {
    const env = { DATA: join(dir, "library"), MODEL: "" }
    const unrouted = await cli(["capability", "polish", "--json"], env, JSON.stringify(polishInput))
    assert.equal(unrouted.code, 1)
    assert.equal((JSON.parse(unrouted.err) as { error: { code: string } }).error.code, "no-model")
    const unknown = await cli(["capability", "nothing"], env, "{}")
    assert.equal(unknown.code, 1)
    assert.match(unknown.err, /tavern capability --list/)
  })
})

test("--list names every door, reaching no tavern", async () => {
  await withTempDir("tavern-capability-", async (dir) => {
    const listed = await cli(["capability", "--list", "--json"], { DATA: join(dir, "nowhere") })
    assert.equal(listed.code, 0, listed.err)
    assert.deepEqual(
      (JSON.parse(listed.out) as { name: string }[]).map((d) => d.name),
      doorNames,
    )
    const plain = await cli(["capability", "--list"], { DATA: join(dir, "nowhere") })
    for (const name of doorNames) assert.ok(plain.out.includes(name))
  })
})

test("every door answers over HTTP, and refuses an input that is not its own", async () => {
  const { handler } = tavern({ data: open(":memory:"), model: () => scripted, pinned: true })
  for (const name of doorNames) {
    const r = await post(handler, name, { nothing: true })
    assert.equal(r.status, 400, name)
    const body = (await r.json()) as { code: string; message: string }
    assert.equal(body.code, "rejected", name)
    assert.ok(body.message.startsWith(`${name}: `), body.message)
  }
  const typo = await post(handler, "polish", { ...polishInput, recentprose: [] })
  assert.match(((await typo.json()) as { message: string }).message, /recentprose/)
  assert.equal((await post(handler, "nothing", {})).status, 404)
  // a model the host does not have is named, never reached
  const elsewhere = await post(
    handler,
    "world/holds",
    { stateSpec, state: { hp: 1 }, when: { path: "state.hp", op: "lte", value: 0 } },
    {},
  )
  assert.deepEqual(await elsewhere.json(), { holds: false })
  const unpinned = tavern({ data: open(":memory:") }).handler
  const missing = await unpinned(
    new Request("http://127.0.0.1/capabilities/polish?provider=none&model=x", {
      method: "POST",
      body: JSON.stringify(polishInput),
    }),
  )
  assert.deepEqual(await missing.json(), { code: "no-model", message: "no provider none", capability: "polish" })
  const half = await unpinned(
    new Request("http://127.0.0.1/capabilities/polish?provider=none", {
      method: "POST",
      body: JSON.stringify(polishInput),
    }),
  )
  assert.equal(half.status, 400)
})

test("an outside web page cannot call a capability: another origin, another site, or a name rebound to this machine", async () => {
  let asked = 0
  const counted = fake((call) => (asked++, defaultAnswer(readStage(call), { options: [] })))
  const { handler } = tavern({ data: open(":memory:"), model: () => counted, pinned: true })
  const page = (url: string, headers: Record<string, string>) =>
    handler(
      new Request(url, {
        method: "POST",
        headers: { host: new URL(url).host, ...headers },
        body: JSON.stringify(polishInput),
      }),
    )
  const refused = [
    await page("http://127.0.0.1:7777/capabilities/polish", {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    }),
    // a no-cors POST from an older browser: its origin alone
    await page("http://127.0.0.1:7777/capabilities/polish", {
      origin: "https://evil.example",
      "content-type": "text/plain",
    }),
    await page("http://127.0.0.1:7777/capabilities/polish", { "sec-fetch-site": "same-site" }),
    // DNS rebinding: the page's own name, now pointing here, is same-origin to itself
    await page("http://evil.example:7777/capabilities/polish", {
      origin: "http://evil.example:7777",
      "sec-fetch-site": "same-origin",
    }),
  ]
  for (const r of refused) assert.equal(r.status, 403)
  assert.equal(asked, 0)
  // the tavern's own page, at its address, and any caller that is no page
  const own = await page("http://127.0.0.1:7777/capabilities/polish", {
    origin: "http://127.0.0.1:7777",
    "sec-fetch-site": "same-origin",
  })
  assert.equal(own.status, 200)
  const local = await page("http://localhost:7777/capabilities/polish", { origin: "http://localhost:7777" })
  assert.equal(local.status, 200)
  assert.equal((await page("http://tavern.example/capabilities/polish", {})).status, 200)
})

/** A model that waits until its request is cancelled, and says when it was. */
const hanging = () => {
  let called!: () => void
  let aborted!: () => void
  const asked = new Promise<void>((f) => (called = f))
  const cancelled = new Promise<void>((f) => (aborted = f))
  const model = fake(
    (o) =>
      new Promise<FakeReply>((_, reject) => {
        called()
        o.abortSignal?.addEventListener("abort", () => {
          aborted()
          reject(new Error("aborted"))
        })
      }),
  )
  return { model, asked, cancelled }
}

test("a caller that goes away stops the call: the model's request is cancelled", async () => {
  const json = hanging()
  await withServer(tavern({ data: open(":memory:"), model: () => json.model, pinned: true }).lib, async (base) => {
    const gone = new AbortController()
    const pending = fetch(`${base}/capabilities/polish`, {
      method: "POST",
      body: JSON.stringify(polishInput),
      signal: gone.signal,
    }).catch(() => undefined)
    await json.asked
    gone.abort()
    await pending
    await json.cancelled
  })
  const sse = hanging()
  await withServer(tavern({ data: open(":memory:"), model: () => sse.model, pinned: true }).lib, async (base) => {
    const response = await fetch(`${base}/capabilities/narrate`, {
      method: "POST",
      body: JSON.stringify({ card: chat, input: { text: "Knock." } }),
    })
    assert.equal(response.status, 200)
    await sse.asked
    await response.body!.cancel()
    await sse.cancelled
  })
})

test("card code a caller sends runs in the host's QuickJS sandbox, under its limits", async () => {
  const { preparePure, runCodeModeEffect } = await prepareBunSandbox()
  const { handler } = tavern({ data: open(":memory:"), preparePure, runCodeModeEffect })
  const act = (logic: string) =>
    post(handler, "world/act", { stateSpec, logic, state: { hp: 3 }, action: { type: "hit" }, node: 1 })
  const hit = await act(
    "export function act(state) { return { state: { hp: state.hp - 1 }, events: ['hit'], narrative: ['A blow lands.'] } }",
  )
  assert.equal(hit.status, 200)
  const out = (await hit.json()) as { state: unknown; events: string[]; narrative?: string[] }
  assert.deepEqual([out.state, out.events, out.narrative], [{ hp: 2 }, ["hit"], ["A blow lands."]])
  const forever = await act("export function act(state) { for (;;) {} }")
  assert.equal(forever.status, 400)
  assert.deepEqual(
    { ...((await forever.json()) as object), message: undefined },
    { code: "sandbox-fault", message: undefined, capability: "world" },
  )
  const escape = await act(
    "export function act(state) { return { state: { hp: typeof process === 'undefined' ? 0 : 9 } } }",
  )
  assert.deepEqual(((await escape.json()) as { state: unknown }).state, { hp: 0 })
})
