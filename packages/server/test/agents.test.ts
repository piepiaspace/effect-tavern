import assert from "node:assert/strict"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import { fake, type FakeCall } from "@effect-tavern/provider"
import {
  resolveAgents,
  type InstructionPartKind,
  type InstructionProjection,
  type ResolvedAgent,
  type WorkDelta,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import { withChatServer } from "./chat-driver.ts"
import { HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { run } from "../bin/tavern.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { post, sse, turns } from "./chat-driver.ts"
import { withServer, withTempDir } from "./helpers.ts"

const author = "builtin:author"
const roster = [
  "builtin:narrator",
  "builtin:worldkeeper",
  author,
  "builtin:sweep",
  "companion:illustrator",
  "companion:voice",
]
const ids = (roles: readonly ResolvedAgent[]) => roles.map((r) => r.definition.id)
const said = (told: InstructionProjection, of: InstructionPartKind) =>
  told.parts.flatMap((part) => (part.of === of ? [part.text] : [])).join("\n\n")
test("role edits and install budget use independent revisions and reject stale or invalid writes", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  data.providers.put({
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: {},
    models: [{ id: ModelId.make("m") }],
  })
  data.hats.put({ id: HatId.make("kept"), name: "Kept" })
  try {
    await withServer(lib, async (base) => {
      const roles = (await (await fetch(base + "/agents")).json()) as ResolvedAgent[]
      assert.deepEqual(ids(roles), roster)
      const url = base + "/agents/" + author
      const rev = roles.find((a) => a.definition.id === author)!.revision
      const change = (delta: unknown) => post(url, { delta, rev }, "PUT")
      for (const bad of [
        { extra: true },
        { permission: "admin" },
        { packs: { absent: true } },
        { packs: { workshop: false } },
        { packs: { external: false } },
        { knowledge: { missing: "off" } },
        { externalMcp: [{ serverId: "missing", tools: ["read"] }] },
        { works: { chat: { model: { provider: "gone", model: "m" } } } },
        { works: { chat: { model: { provider: "relay", model: "unlisted" } } } },
        { works: { compile: { hat: "gone" } } },
        { works: { chat: { hat: "kept" } } }, // a work with no place for one
        { works: { narrate: { effort: "low" } } }, // another role's
        { model: { provider: "relay", model: "m" } },
        { effort: "low" },
      ]) {
        assert.equal((await change(bad)).status, 400, JSON.stringify(bad))
      }
      assert.equal((await post(base + "/agents/builtin:unknown", { delta: {} }, "PUT")).status, 400)
      const decision = { delta: { works: { cue: { model: { provider: "relay", model: "m" } } } } }
      const refused = await post(base + "/agents/builtin:sweep", decision, "PUT")
      assert.equal(refused.status, 400)
      assert.match(await refused.text(), /runs on the decision model/)
      const budget = base + "/budget"
      const budgetRev = revisionHash({})
      assert.equal((await post(budget, { budget: { ceiling: 12000 }, rev: budgetRev }, "PUT")).status, 200)
      assert.equal((await change({ works: { chat: { effort: "low" } } })).status, 200)
      assert.equal((await change({ works: { chat: { effort: "high" } } })).status, 409)
      assert.equal((await post(budget, { rev: budgetRev }, "PUT")).status, 409)
      assert.deepEqual(lib.agents.get(author).delta, { works: { chat: { effort: "low" } } })
      assert.equal(lib.budget().ceiling, 12000)
      assert.equal((await post(budget, { rev: revisionHash({ ceiling: 12000 }) }, "PUT")).status, 200)
      assert.equal(lib.budget().from, "default")
      assert.equal((await fetch(url + "/instructions?work=narrate")).status, 400)
      assert.equal(
        (await post(base + "/chats", { input: { text: "ask" }, settings: { mode: "agent", externalMcp: ["lab"] } }))
          .status,
        400,
      )
    })
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("story instructions follow the execution available to the bound model", async () => {
  for (const tools of [true, false]) {
    const data = open(":memory:")
    const lib = library({ data, model: () => ({ ...fake(turns(() => ({ text: "" }))), tools }) })
    try {
      const narrator = "builtin:narrator"
      lib.agents.set(narrator, { packs: { narrate: true }, works: { narrate: { userAdditions: "Keep the wind." } } })
      const preview = lib.agents.instructions(narrator, "narrate")
      assert.ok(said(preview, "builtin"), "prose that looks things up stays that way on any model")
      assert.match(preview.system, /Keep the wind\./)
      const keeper = "builtin:worldkeeper"
      const record = lib.agents.instructions(keeper, "record")
      lib.agents.set(keeper, { packs: { settlement: false } })
      const direct = lib.agents.instructions(keeper, "record")
      assert.equal(said(record, "builtin") !== said(direct, "builtin"), tools)
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  }
})

test("a product's instructions take the form its own role's model runs it in, with the worn Hat where the request has it", async () => {
  const data = open(":memory:")
  data.providers.put({
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "http://localhost:1" } },
    models: [{ id: ModelId.make("plain"), capabilities: { tools: false } }, { id: ModelId.make("able") }],
  })
  const pair = (model: string) => ({ provider: ProviderId.make("relay"), model: ModelId.make(model) })
  const lib = library({ data })
  try {
    const works = resolveAgents({})["builtin:sweep"].definition.works
    const agents = [
      {
        id: "witness",
        name: "Witness",
        description: "Speaks for the witness.",
        knowledge: [],
        capabilities: [
          { id: "inspect", label: "Check the story", enabled: "default", capabilities: [{ kind: "history" }] },
        ],
        works: {
          product: {
            ...works.product,
            prompt: {
              parts: [
                { kind: "input", slot: "base", text: "Say what was seen.", withTools: "Read back, then say it." },
                { kind: "hat", slot: "review.head" },
                { kind: "input", slot: "scene" },
                { kind: "input", slot: "task" },
              ],
            },
          },
        },
      },
    ]
    lib.cards.install({ id: "bell", fiction: [], greetings: [], lore: [], guard: [], agents }, { via: "file" })
    const witness = "card:bell:witness"
    const hat = HatId.make("h")
    const text = () => lib.agents.instructions(witness, "product")
    const narrated = () => said(lib.agents.instructions("builtin:narrator", "narrate"), "hat")
    const product = (own: WorkDelta) => lib.agents.set(witness, { works: { product: own } })
    assert.equal(said(text(), "builtin"), "Read back, then say it.", "with no model yet, the form it asks for")
    lib.agents.set("builtin:worldkeeper", { works: { product: { model: pair("plain") } } })
    assert.equal(said(text(), "builtin"), "Read back, then say it.", "the Worldkeeper's model is not its own")
    product({ model: pair("able") })
    assert.equal(said(text(), "builtin"), "Read back, then say it.")
    product({ model: pair("plain") })
    assert.equal(said(text(), "builtin"), "Say what was seen.")

    data.hats.put({
      id: hat,
      name: "H",
      narrate: { head: [{ role: "system", text: "Plain words." }], tail: [{ role: "assistant", text: "Once" }] },
      review: { head: [{ role: "user", text: "Read closely." }] },
    })
    assert.equal(said(text(), "hat"), "")
    product({ model: pair("plain"), hat })
    const worn = text()
    assert.equal(said(worn, "hat"), "Read closely.")
    assert.ok(worn.system.includes("Read closely.") && !said(worn, "builtin").includes("Read closely."))
    const narrate = { model: pair("able"), hat }
    lib.agents.set("builtin:narrator", { works: { narrate }, packs: { narrate: true } })
    assert.equal(narrated(), "Plain words.", "a loop sends no prefill")
    lib.agents.set("builtin:narrator", { works: { narrate } })
    assert.match(narrated(), /Plain words\.[^]*Once/)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("the Author projection is the actual system prompt, and resident knowledge changes signed thinking reuse", async () => {
  const data = open(":memory:")
  const sent: FakeCall[] = []
  const model = {
    ...fake(
      turns((o) => {
        sent.push(o)
        return { text: "yes" }
      }),
      { format: "anthropic" },
    ),
    reasoningBack: true,
  }
  const lib = library({ data, model: () => model })
  try {
    await withServer(lib, async (base) => {
      const page = "handbook/storage"
      const view = async () =>
        (await (await fetch(base + "/agents/" + author + "/instructions?work=chat")).json()) as InstructionProjection
      const pointer = await view()
      assert.match(said(pointer, "knowledge"), /handbook\/storage/)
      const set = (mode: "always" | "off") =>
        lib.agents.set(author, {
          knowledge: { [page]: mode },
          works: { chat: { userAdditions: "Keep the salt wind." } },
        })
      set("always")
      const full = await view()
      assert.match(said(full, "knowledge"), /Branching play, deliberate checkpoints/)
      assert.doesNotMatch(said(full, "knowledge"), /- handbook\/storage —/)
      assert.match(full.system, /Keep the salt wind\./)
      const s = sse(await post(base + "/chats", { input: { text: "read" }, settings: { mode: "agent" } }))
      const { conversation } = await s.until("created")
      await s.rest()
      set("off")
      const omitted = await view()
      assert.doesNotMatch(said(omitted, "knowledge"), /Branching play, deliberate checkpoints|- handbook\/storage —/)
      await sse(
        await post(base + "/chats/" + conversation + "/commands", { kind: "send", input: { text: "again" } }),
      ).rest()
      assert.equal(sent[0].prompt[0].content, full.system)
      assert.equal(sent[1].prompt[0].content, omitted.system)
      const [first, second] = data.chatStore(conversation).read()!.nodes
      assert.ok(first.run?.thinkingPrefix)
      assert.ok(second.run?.thinkingPrefix)
      assert.notEqual(first.run.thinkingPrefix, second.run.thinkingPrefix)
      await sse(await post(base + "/chats", { input: { text: "fresh" }, settings: { mode: "playground" } })).rest()
      assert.doesNotMatch(JSON.stringify(sent[2].prompt), /Keep the salt wind/)
      assert.equal(sent[2].tools?.length ?? 0, 0)
    })
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("tavern agent list, show and set share persisted role deltas, instruction previews and revision checks", () =>
  withTempDir("roles-cli-", async (dir) => {
    const cli = async (...args: string[]) => {
      let out = "",
        err = ""
      const code = await run(["--json", "agent", ...args], {
        env: { DATA: dir, MODEL: "fake" },
        cwd: dir,
        home: dir,
        out: { write: (s) => void (out += s) },
        err: { write: (s) => void (err += s) },
      })
      if (code) throw new Error(err)
      return JSON.parse(out)
    }
    const listed: ResolvedAgent[] = await cli("list")
    assert.deepEqual(ids(listed), roster)
    const before: ResolvedAgent = await cli("show", author)
    const work = { userAdditions: "Prefer short titles." }
    const changed: ResolvedAgent = await cli(
      "set",
      author,
      "--work",
      "review",
      JSON.stringify(work),
      "--rev",
      before.revision,
    )
    assert.deepEqual(changed.delta, { works: { review: work } })
    const shown: ResolvedAgent & { instructions: InstructionProjection } = await cli("show", author, "--work", "review")
    assert.equal(shown.revision, changed.revision)
    assert.match(shown.instructions.system, /Report consistency warnings/)
    assert.match(shown.instructions.system, /Prefer short titles/)
    assert.deepEqual(
      shown.instructions.parts.map((part) => part.of),
      ["builtin", "additions"],
    )
    await assert.rejects(cli("set", author, "{}", "--rev", before.revision), /asset-changed/)
    for (const [bad, problem] of [
      [{ works: { review: { model: { provider: "gone", model: "m" } } } }, /no provider gone/],
      [{ works: { review: { hat: "gone" } } }, /no hat gone/],
      [{ works: { narrate: { effort: "low" } } }, /compile, sort, review/],
      [{ works: { chat: { hat: "gone" } } }, /chat/],
      [{ knowledge: { missing: "off" } }, /no knowledge page missing/],
    ] as const)
      await assert.rejects(cli("set", author, JSON.stringify(bad)), problem)
    assert.deepEqual((await cli("set", author, "{}")).delta, {})
  }))

test("tavern budget names the revision it read, so a ceiling set meanwhile stands", () =>
  withTempDir("budget-cli-", async (dir) => {
    const data = open(":memory:")
    const lib = library({ data })
    let meanwhile = false
    const raced = {
      ...lib,
      setBudget: (...[budget, rev]: Parameters<typeof lib.setBudget>) => {
        if (meanwhile) lib.setBudget({ ceiling: 9000 })
        return lib.setBudget(budget, rev)
      },
    }
    try {
      await withChatServer(raced, async (base) => {
        let err = ""
        const budget = (value: string) =>
          run(["--server", base, "budget", value], {
            env: { DATA: dir },
            cwd: dir,
            home: dir,
            out: { write: () => {} },
            err: { write: (s) => void (err += s) },
          })
        assert.equal(await budget("12000"), 0, err)
        assert.equal(lib.budget().ceiling, 12000)
        meanwhile = true
        assert.notEqual(await budget("16000"), 0)
        assert.match(err, /设置在别处被改过了/)
        assert.equal(lib.budget().ceiling, 9000)
      })
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  }))
