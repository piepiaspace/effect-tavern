// The catalog's doors (runtime catalog/registry.ts) over HTTP and on the command line: each operation alone, on
// the host's models, with no story, row or session; the same answer through every door.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fake, type FakeReply } from "@effect-tavern/provider"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { opsFor } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse.ts"
import { tavern as at } from "@effect-tavern/sdk"
import { polish } from "@effect-tavern/sdk/polish"
import { createStorySession, type StoryEvent } from "@effect-tavern/sdk/story"
import { chat } from "../../runtime/test/cards/index.ts"
import { run as tavernCli } from "../bin/tavern.ts"
import { open } from "../src/data.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { shelf } from "../src/shelf.ts"
import { app, listen } from "../src/listener.ts"
import { tavern } from "../src/tavern.ts"
import { withServer, withTempDir } from "./helpers.ts"

const doorNames = opsFor(catalog, { surface: "http" }).map((op) => op.name)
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
  const holds = await post(handler, "world.holds", {
    stateSpec,
    state: { hp: 0 },
    when: { path: "state.hp", op: "lte", value: 0 },
  })
  assert.equal(holds.status, 200)
  assert.deepEqual(await holds.json(), { holds: true })
  const doc = await post(handler, "prompt.narrate", { card: chat, input: { text: "Knock." } })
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
    agent: "builtin:narrator",
    work: "polish",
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

test("a door takes a card-sized body, and its calls come at the cadence the caller names", async () => {
  const { handler } = tavern({ data: open(":memory:") })
  // a state over the 1 MiB other routes take: a card's world is as large as a card
  const big = await post(handler, "world.holds", {
    stateSpec: {
      ...stateSpec,
      schema: { ...stateSpec.schema, properties: { ...stateSpec.schema.properties, notes: { type: "string" } } },
    },
    state: { hp: 0, notes: "x".repeat(2 << 20) },
    when: { path: "state.hp", op: "lte", value: 0 },
  })
  assert.equal(big.status, 200, await big.clone().text())
  const at = (q: string) =>
    handler(
      new Request(`http://127.0.0.1:7777/capabilities/prompt.narrate${q}`, {
        method: "POST",
        body: JSON.stringify({ card: chat, input: { text: "Knock." }, wire: { format: "anthropic" } }),
      }),
    )
  const lone = (await (await at("")).json()) as { cache?: string }
  const session = (await (await at("?cadence=session")).json()) as { cache?: string }
  assert.equal(lone.cache, "off")
  assert.notEqual(session.cache, "off")
  assert.equal((await at("?cadence=often")).status, 400)
})

test("on the command line, --cadence names how the capability's calls come", async () => {
  await withTempDir("tavern-cadence-", async (dir) => {
    const env = { DATA: join(dir, "library") }
    const input = JSON.stringify({ card: chat, input: { text: "Knock." }, wire: { format: "anthropic" } })
    const lone = await cli(["capability", "prompt.narrate", "--json"], env, input)
    const session = await cli(["capability", "prompt.narrate", "--json", "--cadence", "session"], env, input)
    assert.equal(lone.code, 0, lone.err)
    assert.equal(session.code, 0, session.err)
    assert.equal((JSON.parse(lone.out) as { cache?: string }).cache, "off")
    assert.equal((JSON.parse(session.out) as { cache?: string }).cache, undefined)
    assert.notEqual((await cli(["capability", "prompt.narrate", "--cadence", "often"], env, input)).code, 0)
  })
})

/** NoModel's own words, as the no-model answer carries them. */
const polishMessage = async () => {
  const { NoModel } = await import("@effect-tavern/provider/src/providers.ts")
  return new NoModel({ agent: "builtin:narrator", work: "polish" }).message
}

test("the same input through the SDK (in process and on a tavern), HTTP and the CLI gets the same answer", async () => {
  await withTempDir("tavern-capability-", async (dir) => {
    const inProcess = await polish({ ...polishInput, model: scripted })
    assert.equal(inProcess.callsMade, 1)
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
    const server = listen(app(running.handler, { bind: "127.0.0.1", hosts: [], lang: "en" }), "127.0.0.1", 0)
    const remote = await cli(
      ["capability", "polish", "--server", `http://127.0.0.1:${server.port}`, "--file", file],
      env,
    )
    const sdk = await polish({ ...polishInput, model: at(`http://127.0.0.1:${server.port}`) })
    await server.stop(true)
    assert.equal(remote.code, 0, remote.err)
    const wired = JSON.parse(JSON.stringify(inProcess))
    assert.deepEqual(http, wired)
    assert.deepEqual(JSON.parse(fromFile.out), wired)
    assert.deepEqual(JSON.parse(fromStdin.out), wired)
    assert.deepEqual(JSON.parse(remote.out), wired)
    assert.deepEqual(sdk, wired)
  })
})

test("a story a tavern holds is the SDK's story session too: the same commands, the same events", async () => {
  const data = open(":memory:")
  shelf(data).install(chat, { via: "file" }, { replace: true })
  const running = tavern({ data, model: () => scripted, pinned: true })
  const story = running.lib.stories.create(chat.id)
  const server = listen(app(running.handler, { bind: "127.0.0.1", hosts: [], lang: "en" }), "127.0.0.1", 0)
  try {
    const session = await createStorySession({ tavern: at(`http://127.0.0.1:${server.port}`), story })
    const events: StoryEvent[] = []
    for await (const e of session.execute({ kind: "greet" })) events.push(e)
    assert.equal(events[0].kind, "run")
    assert.ok(events.some((e) => e.kind === "change" && e.node))
    const advanced: StoryEvent[] = []
    for await (const e of session.execute({ kind: "advance", input: { text: "Knock." } })) advanced.push(e)
    assert.ok(!advanced.some((e) => e.kind === "error"), JSON.stringify(advanced.filter((e) => e.kind === "error")))
    const plan = advanced.find((e) => e.kind === "plan")?.plan
    assert.equal(plan?.stages.record, "agent")
    assert.ok(advanced.some((e) => e.kind === "change" && e.node?.stages?.record?.status === "committed"))
    // a command the tavern refuses is the stream's one event, as a story run here words it
    const refused: StoryEvent[] = []
    for await (const e of session.execute({ kind: "swipe", node: 99 })) refused.push(e)
    const last = refused.at(-1)!
    assert.deepEqual([last.kind, last.kind === "error" && last.code], ["error", "rejected"])
    assert.equal((await session.timeline()).nodes.length, 2)
    assert.equal(await session.stop(), null)
    await session.close()
  } finally {
    await server.stop(true)
  }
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
    "world.holds",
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
    post(handler, "world.act", { stateSpec, logic, state: { hp: 3 }, action: { type: "hit" }, node: 1 })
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

test("an agent on a text-only connection keeps the protocol conflict over HTTP and SSE", async () => {
  const { handler } = tavern({ data: open(":memory:"), model: () => ({ ...scripted, tools: false }), pinned: true })
  const reply = await post(handler, "polish", { ...polishInput, execution: "agent" })
  assert.equal(reply.status, 409)
  type Failure = { code: string; conflicts: { code: string }[] }
  const check = (f: Failure) => {
    assert.equal(f.code, "protocol-conflict")
    assert.deepEqual(
      f.conflicts.map((c) => c.code),
      ["tools-unsupported"],
    )
  }
  check((await reply.json()) as Failure)
  const stream = await post(handler, "narrate", { card: chat, input: { text: "Knock." }, execution: "agent" })
  const failures: Failure[] = []
  await readTurnEvents(stream.body!, (frame: Failure & { kind: string }) => {
    if (frame.kind === "error") failures.push(frame)
  })
  assert.equal(failures.length, 1)
  check(failures[0])
})
