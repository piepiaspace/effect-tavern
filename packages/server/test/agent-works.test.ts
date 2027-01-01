// Each work of a role is on its own model, from the wire up: two upstreams told apart by which was asked, a work with
// no model named in its refusal and borrowing none, the background passes that wait for one without a word, and the
// player's writes of many works, one step each, undone by the receipts they leave.
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import { fake } from "@effect-tavern/provider"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import type { AgentDelta, InstructionProjection, ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import type { AgentsWritten } from "@effect-tavern/runtime/src/api.ts"
import { HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { onWorks } from "@effect-tavern/runtime/support/wearing.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import { run } from "../bin/tavern.ts"
import { libraryFile } from "../src/announce.ts"
import { open } from "../src/data.ts"
import { agentLibrary } from "../src/library-agents.ts"
import { library, type PublicEvent } from "../src/library.ts"
import { post, sse } from "./chat-driver.ts"
import { collect, withServer, withTempDir } from "./helpers.ts"

const NARRATOR = "builtin:narrator"
const WORLDKEEPER = "builtin:worldkeeper"
const SWEEP = "builtin:sweep"
const pair = (provider: string, model = "m") => ({ provider: ProviderId.make(provider), model: ModelId.make(model) })
const listed = (id: string, url = "http://localhost:1") => ({
  id: ProviderId.make(id),
  name: id,
  enabled: true,
  defaultFormat: "openai-compatible" as const,
  endpoints: { "openai-compatible": { url } },
  models: ["m", "n"].map((model) => ({ id: ModelId.make(model) })),
})

interface Body {
  readonly model: string
  readonly stream?: boolean
  readonly reasoning_effort?: string
  readonly messages: readonly { readonly role: string; readonly content: unknown }[]
}
/** An upstream at an address of its own, every request it is sent kept. */
const upstream = (answer: (body: Body) => string) => {
  const asked: Body[] = []
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as Body
      asked.push(body)
      const content = answer(body)
      const base = { id: "c", created: 0, model: body.model }
      if (!body.stream)
        return Response.json({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        })
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(chunk({ role: "assistant", content }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  return { asked, url: server.url.origin, stop: () => server.stop(true) }
}
const faults = (events: readonly PublicEvent[]) =>
  events.flatMap((e) => (e.kind === "error" ? [{ code: e.code, message: e.message }] : []))

const cliche = "城门不是开着而是关着。"
const gate = {
  ...chat,
  lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" as const }],
  pipeline: { lookup: false, record: false, theater: false, offstage: false, dream: false, polish: true },
}

test("narrate and polish each ask their own upstream; with polish on none, the prose stands and polish is named", async () => {
  const pen = upstream(() => cliche.repeat(30))
  const file = upstream(({ messages }) => {
    const ids = [...new Set(JSON.stringify(messages).match(/\bhit-\d+\b/g))]
    return JSON.stringify(Object.fromEntries(ids.map((id) => [id, "城门紧闭。"])))
  })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const { id: secret } = lib.secrets.add({ name: "k", value: "mock-key" })
    lib.providers.put({ ...listed("pen", pen.url), secret })
    lib.providers.put({ ...listed("file", file.url), secret })
    const narrate = { model: pair("pen"), effort: "high" as const }
    const settings: AgentDelta = { packs: { narrate: false, revision: false } }
    lib.agents.set(NARRATOR, {
      ...settings,
      works: { narrate, polish: { model: pair("file", "n"), userAdditions: "KEEP_IT_PLAIN" } },
    })
    lib.cards.install(gate, { via: "file" })
    const story = lib.stories.create(gate.id)
    await collect(lib.submit(story, { kind: "greet" }))
    const turn = async (text: string) => {
      const events = await collect(lib.submit(story, { kind: "advance", input: { text } }))
      const { log } = lib.session(story)
      return { errors: faults(events), node: log.nodes.get(log.head!)! }
    }

    const first = await turn("Knock.")
    assert.deepEqual(first.errors, [])
    assert.deepEqual(first.node.stages?.polish, { status: "committed" })
    assert.match(first.node.polished!.text, /城门紧闭/)
    const sent = ({ asked }: typeof pen) =>
      asked.map((b) => [b.model, b.reasoning_effort, JSON.stringify(b.messages).includes("KEEP_IT_PLAIN")])
    assert.deepEqual([sent(pen), sent(file)], [[["m", "high", false]], [["n", undefined, true]]])

    lib.agents.set(NARRATOR, { ...settings, works: { narrate } })
    const second = await turn("Knock again.")
    const polish = second.node.stages?.polish
    assert.deepEqual([polish?.status, polish?.code], ["failed", "no-model"])
    assert.match(polish?.error ?? "", /no model for polish on builtin:narrator/)
    assert.equal(second.node.proseStatus, "generated")
    assert.deepEqual([pen.asked.length, file.asked.length], [2, 1], "nothing else was asked in its place")

    lib.agents.set(NARRATOR, { ...settings, works: { polish: { model: pair("file") } } })
    const third = await turn("And again.")
    assert.match(third.errors[0].message, /no model for narrate on builtin:narrator/)
    assert.deepEqual([pen.asked.length, file.asked.length], [2, 1])
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
    await Promise.all([pen.stop(), file.stop()])
  }
})

test("a story's own dream waits for its model and has then lost nothing; the player's says what is missing", async () => {
  let prose = "雾港的夜里，她数着出口。".repeat(1400)
  const pen = upstream(({ model }) => (model === "n" ? "{}" : prose))
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const { id: secret } = lib.secrets.add({ name: "k", value: "mock-key" })
    lib.providers.put({ ...listed("pen", pen.url), secret })
    lib.agents.set(NARRATOR, { works: { narrate: { model: pair("pen") } }, packs: { narrate: false } })
    lib.cards.install(
      { ...gate, pipeline: { ...gate.pipeline, polish: false, offstage: true, dream: true } },
      { via: "file" },
    )
    const story = lib.stories.create(gate.id)
    await collect(lib.submit(story, { kind: "greet" }))
    const turn = async (text: string) => {
      const events = await collect(lib.submit(story, { kind: "advance", input: { text } }))
      await Effect.runPromise(lib.drain)
      const { log } = lib.session(story)
      return { errors: faults(events), node: log.nodes.get(log.head!)! }
    }
    // past what starts a dream, and nothing said of it on the turn or the node
    const first = await turn("Wait.")
    assert.deepEqual([first.errors, first.node.dreamt, pen.asked.length], [[], undefined, 1])
    assert.throws(
      () => lib.submit(story, { kind: "dream", node: first.node.id }),
      (e) => e instanceof NoModel && e.agent === WORLDKEEPER && e.work === "dream",
    )

    // the turn after the model is there dreams at once: the wait was no failed try
    lib.agents.set(WORLDKEEPER, { works: { dream: { model: pair("pen", "n") } }, packs: { memory: false } })
    prose = "短。"
    const second = await turn("Go on.")
    assert.deepEqual(second.errors, [])
    assert.equal(pen.asked.filter((b) => b.model === "n").length, 1)
    const { nodes } = lib.session(story).log
    assert.ok([...nodes.values()].some((n) => n.dreamt))
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
    await pen.stop()
  }
})

test("a chat with no model for titles goes untitled in silence, and is told so when the player asks; a playground borrows none", async () => {
  const pen = upstream(() => "好的。")
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const { id: secret } = lib.secrets.add({ name: "k", value: "mock-key" })
    lib.providers.put({ ...listed("pen", pen.url), secret })
    lib.agents.set("builtin:author", { works: { chat: { model: pair("pen") } } })
    lib.agents.set(NARRATOR, onWorks(NARRATOR, { model: pair("pen") }))
    await withServer(lib, async (base) => {
      const opened = sse(await post(`${base}/chats`, { input: { text: "写一座灯塔" }, settings: { mode: "agent" } }))
      const { conversation } = await opened.until("created")
      assert.deepEqual(
        (await opened.rest()).filter((f) => f.kind === "error"),
        [],
      )
      const title = (body: object) => post(`${base}/chats/${conversation}/title`, body)
      const auto = await title({ auto: true })
      assert.deepEqual([auto.status, await auto.json()], [200, { title: null }])
      const asked = await title({})
      const refused = (await asked.json()) as { code: string; agent: string; work: string }
      assert.deepEqual([asked.status, refused.code, refused.agent, refused.work], [400, "no-model", SWEEP, "title"])
      assert.equal(pen.asked.length, 1, "the turn's own request")

      // every one of the Narrator's works has a model, and none of them is the playground's
      const settings = { mode: "playground" }
      const bare = await post(`${base}/chats`, { input: { text: "玉门暗号" }, settings })
      assert.deepEqual([bare.status, ((await bare.json()) as { code: string }).code], [400, "no-model"])
      const picked = { ...settings, model: pair("pen", "n") }
      await sse(await post(`${base}/chats`, { input: { text: "玉门暗号" }, settings: picked })).rest()
      assert.equal(pen.asked.find((b) => JSON.stringify(b.messages).includes("玉门暗号"))?.model, "n")
    })
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
    await pen.stop()
  }
})

test("many roles are written in one step: a stale one leaves all as they were, and each is undone on its own", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  lib.providers.put(listed("pen"))
  await withServer(lib, async (base) => {
    const roles = async () =>
      new Map(((await (await fetch(`${base}/agents`)).json()) as ResolvedAgent[]).map((r) => [r.definition.id, r]))
    const batch = (writes: { id: string; delta: AgentDelta; rev: string }[]) => post(`${base}/agents/batch`, { writes })
    const receipts = async () =>
      ((await (await fetch(`${base}/receipts`)).json()) as { receipts: { receipt: { id: string } }[] }).receipts
    const before = await roles()
    const revOf = (id: string) => before.get(id)!.revision
    const model = pair("pen")
    const writes = [NARRATOR, SWEEP].map((id) => ({ id, delta: onWorks(id, { model }), rev: revOf(id) }))

    const [narrator, sweep] = writes
    for (const [last, status] of [
      [{ ...sweep, rev: revOf(NARRATOR) + "0" }, 409],
      [{ ...sweep, delta: onWorks(SWEEP, { model: pair("pen", "gone") }) }, 400],
      [{ ...sweep, delta: { works: { cue: { model } } } }, 400],
      [{ ...narrator, delta: {} }, 400], // one role twice
    ] as const) {
      const refused = await batch([narrator, last])
      assert.equal(refused.status, status, await refused.text())
      assert.deepEqual([data.agents.list(), await receipts()], [{}, []])
    }
    assert.equal((await batch([])).status, 400)

    const version = data.configVersion()
    const done = await batch(writes)
    const written = (await done.json()) as AgentsWritten
    assert.equal(done.status, 200, JSON.stringify(written))
    assert.equal(data.configVersion(), version + 1, "one write")
    assert.deepEqual(
      written.receipts.map((r) => [r.targetId, r.summary]),
      [
        [NARRATOR, "Narrator: narrate model, polish model"],
        [SWEEP, "Sweep: title model, observe model, motifs model"],
      ],
    )

    // another work's setting made since stands when the write that opened `works` is undone
    const now = await roles()
    const polish = { ...now.get(NARRATOR)!.delta.works!.polish, effort: "low" as const }
    const later = await post(
      `${base}/agents/${NARRATOR}`,
      { delta: { works: { narrate: { model }, polish } }, rev: now.get(NARRATOR)!.revision },
      "PUT",
    )
    assert.equal(later.status, 200, await later.text())
    const undone = await post(`${base}/receipts/${written.receipts[0].id}/undo`, {})
    assert.equal(undone.status, 200, await undone.text())
    assert.deepEqual(data.agents.read(NARRATOR), { works: { polish: { effort: "low" } } })
    assert.deepEqual(data.agents.read(SWEEP), sweep.delta)

    // a role already as asked is still held to its revision, and leaves nothing to undo
    const same = { id: SWEEP, delta: sweep.delta, rev: (await roles()).get(SWEEP)!.revision }
    assert.deepEqual(((await (await batch([same])).json()) as AgentsWritten).receipts, [])
    assert.equal((await batch([{ ...same, rev: revOf(SWEEP) }])).status, 409)
  })
  await Effect.runPromise(lib.close)
  data.close()
})

test("an agent sets one work's model by its place in a role with nothing set, and its undo leaves the role bare", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  lib.providers.put(listed("pen"))
  await withServer(lib, async (base) => {
    const op = async (name: string, input: object) => {
      const res = await post(`${base}/capabilities/${name}`, input)
      const body = await res.json()
      assert.equal(res.status, 200, JSON.stringify(body))
      return body
    }
    const target = { kind: "agent", id: NARRATOR }
    const { targets } = await op("config.read", { ids: [NARRATOR] })
    const at = { path: "/works/polish/model", value: pair("pen") }
    const { problems, changes, proposal } = await op("config.propose", {
      target,
      revision: targets[0].revision,
      set: [at],
      summary: "Polish on pen",
    })
    assert.deepEqual([problems, changes], [[], [{ path: at.path, after: at.value }]])
    const { receipt } = await op("config.apply", proposal)
    assert.deepEqual(data.agents.read(NARRATOR), { works: { polish: { model: at.value } } })
    await op("receipts.undo", { id: receipt.id })
    assert.deepEqual(data.agents.list(), {})
  })
  await Effect.runPromise(lib.close)
  data.close()
})

test("what a role's models can do is read off the settings once: no query and no connection after", () => {
  const data = open(":memory:")
  data.providers.put({ ...listed("pen"), models: [{ id: ModelId.make("m"), capabilities: { tools: false } }] })
  data.agents.write(WORLDKEEPER, { works: { lookup: { model: pair("pen") } } })
  const roles = agentLibrary({ data, sandbox: true, env: undefined, pinned: false, hatOf: () => undefined })
  const read = () => {
    const agents = roles.agents()
    return [
      roles.execution().lookup,
      ...["lookup", "record"].map((work) => roles.route(agents[WORLDKEEPER], work)?.tools),
      roles.roles.instructions(WORLDKEEPER, "lookup").system.length > 0,
      roles.roles.list().length,
    ]
  }
  const expected = ["direct", false, undefined, true, 4]
  assert.deepEqual(read(), expected)
  const queries: string[] = []
  // oxlint-disable-next-line typescript/unbound-method -- saved to wrap Database.prototype.query in a temporary spy and restore it.
  const query = Database.prototype.query
  Database.prototype.query = new Proxy(query, {
    apply(target, db, [sql]: [string]) {
      queries.push(sql)
      return Reflect.apply(target, db, [sql])
    },
  })
  try {
    assert.deepEqual(read(), expected)
    assert.deepEqual(queries, [])
  } finally {
    Database.prototype.query = query
  }
  data.providers.put({ ...listed("pen"), models: [{ id: ModelId.make("m") }] })
  assert.deepEqual(read(), ["agent", true, undefined, true, 4], "a changed provider is read again")
  data.close()
})

test("tavern agent fill, assign and set --work: a model where there was none, then everywhere, then on one work", () =>
  withTempDir("works-cli-", async (dir) => {
    const data = open(libraryFile(dir))
    data.providers.put(listed("pen"))
    data.hats.put({ id: HatId.make("h"), name: "H" })
    data.close()
    const cli = async (...args: string[]) => {
      let out = "",
        err = ""
      const code = await run(["--json", "agent", ...args], {
        env: { DATA: dir },
        cwd: dir,
        home: dir,
        out: { write: (s) => void (out += s) },
        err: { write: (s) => void (err += s) },
      })
      if (code) throw new Error(err)
      return JSON.parse(out)
    }
    const deltas = async () =>
      Object.fromEntries(((await cli("list")) as ResolvedAgent[]).map((r) => [r.definition.id, r.delta.works]))
    const on = (model: string) => ["--provider", "pen", "--model", model]

    const own = { model: pair("pen", "n"), effort: "low", hat: "h" }
    await cli("set", NARRATOR, "--work", "polish", JSON.stringify(own))
    assert.deepEqual(await deltas(), {
      ...Object.fromEntries((await cli("list")).map((r: ResolvedAgent) => [r.definition.id, undefined])),
      [NARRATOR]: { polish: own },
    })

    const filled: AgentsWritten = await cli("fill", ...on("m"))
    assert.equal(filled.receipts.length, 4)
    const models = async () =>
      Object.values(await deltas()).flatMap((works) => Object.values(works ?? {}).map((w) => w.model?.model))
    const given = await models()
    assert.deepEqual([given.length, given.filter((m) => m === "m").length], [14, 13])
    assert.deepEqual((await deltas())[NARRATOR]!.polish, own, "the one it had is kept")
    assert.deepEqual(((await cli("fill", ...on("m"))) as AgentsWritten).receipts, [], "none is left without one")

    await cli("assign", NARRATOR, ...on("m"))
    assert.deepEqual((await deltas())[NARRATOR], {
      narrate: { model: pair("pen") },
      polish: { ...own, model: pair("pen") },
    })
    await cli("assign", "--work", "product", ...on("n"))
    assert.equal((await models()).filter((m) => m === "n").length, 1, "the role that has the work")
    await assert.rejects(
      cli("assign", NARRATOR, "--work", "product", ...on("n")),
      /has no work product: narrate, polish/,
    )
    await assert.rejects(cli("assign", ...on("gone")), /gone/)

    const shown = (await cli("show", NARRATOR, "--work", "polish")) as {
      agent: string
      work: string
      settings: object
      instructions: InstructionProjection
    }
    assert.deepEqual([shown.agent, shown.work, shown.settings], [NARRATOR, "polish", { ...own, model: pair("pen") }])
    assert.ok(shown.instructions.system)
    await assert.rejects(cli("show", NARRATOR, "--work", "sort"), /has no work sort/)
  }))

test("a model handed in whole answers for every work that names none", async () => {
  const data = open(":memory:")
  const lib = library({ data, model: () => fake(() => ({ text: "好" })) })
  for (const { definition } of lib.agents.list())
    for (const work of Object.keys(definition.works)) assert.ok(lib.model(definition.id, work))
  await Effect.runPromise(lib.close)
  data.close()
})
