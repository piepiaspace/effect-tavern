import { it } from "@effect/vitest"
import { fake } from "@effect-tavern/provider/src/fake.ts"
import { CallCadenceRef, compileCache, zoned, zoneOf } from "@effect-tavern/provider/src/cache.ts"
import { Effect, Schema } from "effect"
import assert from "node:assert/strict"
import {
  AgentDefinition,
  AgentDelta,
  BUILTIN_AGENTS,
  CapabilityPack,
  cardAgents,
  languageWorks,
  makeEvidenceLedger,
  openHandle,
  resolveAgents,
  resolveWork,
  type AnswerCodec,
} from "../src/agents/index.ts"
import { NARRATE_AGENT } from "../src/context-engine/prompts.ts"
import { requestDetailed } from "../src/request.ts"
import { HatId } from "../src/ids.ts"
import { revisionHash } from "../src/storage.ts"
import { onWorks } from "../support/wearing.ts"

const decode = Schema.decodeUnknownSync(AgentDefinition, { onExcessProperty: "error" })
const delta = Schema.decodeUnknownSync(AgentDelta, { onExcessProperty: "error" })
const defaults = resolveAgents({})
const narrator = defaults["builtin:narrator"]
const world = defaults["builtin:worldkeeper"]
const author = defaults["builtin:author"]
const sweep = defaults["builtin:sweep"]
const role = (value: AgentDelta) => resolveAgents({ [world.definition.id]: value })[world.definition.id]

it("round trips every contract without a registry and rejects an unbound pack or missing cadence", () => {
  for (const definition of BUILTIN_AGENTS) assert.deepEqual(decode(JSON.parse(JSON.stringify(definition))), definition)
  const { record } = world.definition.works
  for (const change of [
    { cadence: undefined },
    { packs: ["undeclared"] },
    { completion: { kind: "registered" } },
    { completion: { ...record.completion, exploration: { maxSteps: 0 } } },
  ])
    assert.throws(() => decode({ ...world.definition, works: { settle: { ...record, ...change } } }))
  assert.throws(() => delta({ externalMcp: [{ serverId: "ref" }] }))
  assert.throws(() => delta({ works: { narrate: { model: null } } }))
  assert.throws(() => openHandle(world).prepare("toString"))
})

it("a work has what is set on it and nothing else: no other work, role or default fills it in", () => {
  const settings = { model: { provider: "a", model: "b" }, hat: "cap", effort: "max", userAdditions: "A" }
  const roles = resolveAgents({ "builtin:narrator": delta({ works: { narrate: settings } }) })
  assert.deepEqual(resolveWork(roles["builtin:narrator"], "narrate").settings, settings)
  for (const { definition, revision } of Object.values(roles)) {
    if (definition.id !== "builtin:narrator") assert.equal(revision, revisionHash({}))
    for (const work of Object.keys(definition.works))
      if (work !== "narrate") assert.deepEqual(resolveWork(roles[definition.id], work).settings, {}, work)
  }
  // a settings map is data, not an object to read names off
  for (const work of ["toString", "cue ", "record"])
    assert.throws(() => resolveWork(roles["builtin:narrator"], work), /Unknown work/)
  // a role with an emptied work is the role that never set one
  const emptied = delta({ works: { narrate: { userAdditions: "" }, polish: {} }, packs: {} })
  const [bare] = Object.values(resolveAgents({ "builtin:narrator": emptied }))
  assert.deepEqual([bare.delta, bare.revision], [{}, revisionHash({})])
})

it("a card's file with the retired role-level keys is refused by name", () => {
  for (const retired of [{ follows: "builtin:worldkeeper" }, { model: { needs: [], prefers: [], cost: "economy" } }])
    assert.throws(() => decode({ ...narrator.definition, ...retired }), new RegExp(Object.keys(retired)[0]))
  for (const retired of [{ effort: "low" }, { hat: "cap" }, { userAdditions: "A" }])
    assert.throws(() => delta(retired), new RegExp(Object.keys(retired)[0]))
})

it("uses the minimum effort on Sweep only where a work has none of its own", () => {
  const model = fake(() => ({ text: "" }), { format: "anthropic" })
  const changed = resolveAgents({ "builtin:sweep": onWorks("builtin:sweep", { effort: "high" }) })["builtin:sweep"]
  for (const task of languageWorks(sweep.definition)) {
    assert.equal(openHandle(sweep).prepare(task, { model }).effort, "off")
    assert.equal(openHandle(changed).prepare(task, { model }).effort, "high")
  }
  assert.equal(openHandle(world).prepare("product", { model }).effort, undefined)
})

it("a renamed work and a card companion use the same preparation and cannot gain library authority", () => {
  const nonRequired = (caps: typeof world.definition.capabilities) => caps.filter((p) => p.enabled !== "required")
  const arbiter = decode({
    ...world.definition,
    id: "arbiter",
    name: "Arbiter",
    capabilities: nonRequired(world.definition.capabilities),
    works: { product: { ...world.definition.works.product, packs: ["settlement"] } },
  })
  const other = decode({
    ...author.definition,
    id: "helper",
    knowledge: [],
    capabilities: author.definition.capabilities.map((p) => ({ ...p, enabled: "optional" })),
    works: { product: { ...world.definition.works.product, packs: ["workshop", "external"] } },
  })
  const companions = cardAgents("game", [arbiter, other])
  const grants = delta({ externalMcp: [{ serverId: "ref", tools: ["peek"] }] })
  const all = resolveAgents({ "card:game:helper": grants }, [...BUILTIN_AGENTS, ...companions])
  const builtIn = openHandle(resolveAgents({}, [arbiter]).arbiter).prepare("product")
  const card = openHandle(all["card:game:arbiter"]).prepare("product")
  assert.deepEqual(card.contract, builtIn.contract)
  assert.deepEqual(card.capabilities, builtIn.capabilities)
  assert.equal(card.execution, builtIn.execution)
  const helper = all["card:game:helper"]
  assert.deepEqual(helper.externalMcp, grants.externalMcp, "what the player granted it, and only that")
  assert.deepEqual(resolveAgents({}, companions)["card:game:helper"].externalMcp, [], "a card grants nothing")
  assert.deepEqual(
    [...openHandle(helper).prepare("product").capabilities],
    ["external"],
    "its grant opens the outside tools; the library stays shut",
  )
  assert.throws(() => cardAgents("game", [world.definition]))
  assert.throws(() => cardAgents("game", [arbiter, arbiter]))
  const { demands: _, ...keeper } = world.definition.works.product
  const { demands, ...swept } = sweep.definition.works.product
  assert.deepEqual(keeper, swept, "one contract, each role's own asks of its model")
  assert.equal(demands?.cost, "economy")
})

it.prop(
  "a smaller grant can only remove capabilities",
  {
    available: Schema.Array(CapabilityPack),
    retained: Schema.Array(CapabilityPack),
  },
  ({ available, retained }) => {
    const get = (kinds: readonly CapabilityPack[]) =>
      openHandle(world, { capabilities: new Set(kinds) }).prepare("record").capabilities
    const before = get(available)
    const after = get(available.filter((kind) => retained.includes(kind)))
    for (const kind of after) {
      assert.ok(before.has(kind))
      assert.ok(available.includes(kind))
      assert.ok(retained.includes(kind))
    }
    assert.equal(before.has("external"), false)
  },
)

it("an external whitelist reaches only declared work and grants nothing when empty", () => {
  const writable = delta({ externalMcp: [{ serverId: "server", tools: ["peek"] }] })
  assert.ok(!openHandle(world).prepare("lookup").capabilities.has("external"))
  const enabled = openHandle(role(writable))
  assert.ok(enabled.prepare("lookup").capabilities.has("external"))
  for (const task of ["record", "dream", "product"]) assert.ok(!enabled.prepare(task).capabilities.has("external"))
  assert.ok(
    openHandle(resolveAgents({ "builtin:author": writable })["builtin:author"])
      .prepare("chat")
      .capabilities.has("external"),
  )
  assert.ok(!openHandle(author).prepare("chat").capabilities.has("external"))
  assert.deepEqual(resolveAgents({ "builtin:narrator": writable })["builtin:narrator"].externalMcp, [])
})

it("selects the three-step Record contract only with probes and native tools", () => {
  const handle = openHandle(world)
  const model = fake(() => ({ text: "" }))
  const prepared = handle.prepare("record", { model })
  assert.equal(prepared.execution, "agent")
  assert.ok(prepared.capabilities.has("validate"))
  assert.equal(prepared.contract.completion.kind, "json")
  if (prepared.contract.completion.kind === "json") assert.equal(prepared.contract.completion.exploration?.maxSteps, 3)
  const direct = handle.prepare("record", { model: { ...model, tools: false } })
  assert.equal(direct.execution, "direct")
  assert.equal(direct.capabilities.size, 0)
  assert.equal(openHandle(role({ packs: { settlement: false } })).prepare("record").execution, "direct")
  assert.equal(openHandle(world, { capabilities: new Set() }).prepare("record").execution, "direct")
  assert.equal(handle.prepare("record", { execution: "direct" }).execution, "direct")
})

it("keeps compatible Hat text, reports incompatible parts and preserves prompt provenance", () => {
  const hat = {
    id: HatId.make("h"),
    name: "h",
    deliver: "tool",
    wrap: true,
    narrate: { head: [{ role: "system", text: "voice" }], tail: [{ role: "assistant", text: "prefill" }] },
  } as const
  const direct = openHandle(narrator).prepare("narrate", { hat })
  assert.equal(direct.hat, hat)
  assert.equal(direct.execution, "direct")
  const custom = resolveAgents({
    "builtin:narrator": { packs: { narrate: true }, works: { narrate: { userAdditions: "extra" } } },
  })
  const loop = openHandle(custom["builtin:narrator"]).prepare("narrate", { hat })
  assert.equal(loop.execution, "agent")
  assert.equal(loop.hat?.deliver, undefined)
  assert.equal(loop.hat?.narrate?.head?.[0].text, "voice")
  assert.deepEqual(loop.hat?.narrate?.tail, [])
  const projected = requestDetailed(
    { frame: [{ role: "system", text: "The gate" }], input: { text: "scene" } },
    { stage: "narrate", agent: true, fiction: [], history: [], told: [] },
    { hat: loop.hat, layout: loop.layout, omitted: loop.omitted },
  )
  assert.deepEqual(
    projected.messages.map((m) => [m.content, zoneOf(m)]),
    [
      [NARRATE_AGENT, undefined],
      ["<user_additions>\nextra\n</user_additions>", undefined],
      ["<standing_context>\n<item>\nThe gate\n</item>\n</standing_context>", undefined],
      ["voice", "static"],
      ["<input>\nscene\n</input>", undefined],
    ],
  )
  assert.deepEqual(
    projected.traces.map((t) => t.index),
    [0, 1, 2, 3, 4],
  )
  assert.deepEqual(
    projected.omitted.map((o) => o.id),
    ["hat.deliver", "hat.wrap", "narrate.tail[0]"],
  )
  assert.equal(hat.narrate.tail.length, 1)
})

it.effect("keeps a loop cacheable even around a one-shot caller and respects explicit cache off", () =>
  Effect.gen(function* () {
    const cadence = Effect.service(CallCadenceRef)
    const loops = Object.values(defaults).flatMap((role) =>
      Object.keys(role.definition.works)
        .map((task) => openHandle(role).prepare(task))
        .filter((invocation) => invocation.execution === "agent"),
    )
    assert.ok(loops.length)
    const cadences = yield* Effect.forEach(loops, (invocation) => invocation.run(cadence))
    for (const actual of cadences) {
      assert.equal(actual, "burst")
      const messages = [zoned({ role: "user" as const, content: "test" }, "prefix")]
      for (const setting of ["off", "5m", "1h"] as const)
        assert.equal(compileCache({ format: "anthropic", setting, cadence: actual }, messages).off, setting === "off")
    }
    const session = (role: typeof author, work: string) =>
      openHandle(role).prepare(work).run(cadence).pipe(Effect.provideService(CallCadenceRef, "session"))
    const lookup = yield* session(world, "lookup")
    const dream = yield* session(world, "dream")
    const title = yield* session(sweep, "title")
    const compile = yield* session(author, "compile")
    const restored = yield* cadence
    assert.deepEqual([lookup, dream, title, compile, restored], ["session", "burst", "oneshot", "oneshot", "oneshot"])
  }),
)

it("checks both direct and loop answers against only the accepted evidence of that invocation", () => {
  const codec: AnswerCodec<string, number> = {
    schema: { type: "string" },
    check: (key, evidence) =>
      evidence.fullyReadNotes.has(key) ? { ok: true, value: key.length } : { ok: false, message: "read the note" },
  }
  for (const execution of ["direct", "agent"] as const) {
    const evidence = makeEvidenceLedger()
    const before = evidence.snapshot()
    const invocation = openHandle(world).prepare("dream", { execution, evidence, codec })
    assert.equal(invocation.answer?.check("key").ok, false)
    evidence.acceptNote("key")
    assert.deepEqual(invocation.answer?.check("key"), { ok: true, value: 3 })
    assert.equal(before.fullyReadNotes.has("key"), false)
    assert.equal(openHandle(world).prepare("dream", { codec }).answer?.check("key").ok, false)
  }
})
