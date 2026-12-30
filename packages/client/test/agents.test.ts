// The agent roles as the client reads and edits them (src/agents.ts, #380), over the runtime's own definitions: what
// each task of a role lets the player set, that an edit reaches that task alone and undoing it leaves nothing behind, one
// model over many tasks, what a model lacks, what a template meets where it is worn, and whose task a stage is.
import assert from "node:assert/strict"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import {
  type AgentDefinition,
  type AgentDelta,
  BUILTIN_AGENTS,
  cardAgents,
  resolveAgents,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { COMPANION_AGENTS, HOUSE_AGENTS } from "@effect-tavern/runtime/src/agents/companions.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import { ExternalMcpId } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { test } from "vite-plus/test"
import {
  AUTHOR,
  BUILTIN,
  builtinPacks,
  builtinRoles,
  COMPANIONS,
  demandsOf,
  type Edit,
  facesOf,
  hatTasks,
  isChanged,
  isFaulty,
  isWorkChanged,
  KNOWLEDGE,
  lacksModel,
  mediaLack,
  mediaMakers,
  mediaRoles,
  modelsOf,
  NARRATOR,
  notesOn,
  optionalPacks,
  PACKS,
  packName,
  packOn,
  reachOf,
  resetRole,
  resetWork,
  roleName,
  roleOf,
  settingsOf,
  stageTask,
  SWEEP,
  takesExternal,
  taskConflicts,
  templateConflicts,
  theaterTask,
  wearing,
  withAdditions,
  withEffort,
  withGrant,
  withHat,
  withKnowledge,
  withModel,
  withModels,
  withPack,
  WORKS,
  worksOf,
  WORLDKEEPER,
} from "../src/agents.ts"
import { rolesOn, running } from "./fixtures.ts"

const relay = ProviderId.make("relay")
const pair = (model: string) => ({ provider: relay, model: ModelId.make(model) })
const providers: readonly Provider[] = [
  {
    id: relay,
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "https://relay.example/v1" } },
    models: [
      { id: ModelId.make("able") },
      { id: ModelId.make("plain"), capabilities: { tools: false, structured: "json", prefill: false } },
      { id: ModelId.make("flash"), format: "gemini" },
    ],
  },
]
const role = (id: string, deltas: Record<string, AgentDelta> = {}) => roleOf(rolesOn(deltas), id)!
const pack = (id: string, at: string) => role(at).definition.capabilities.find((p) => p.id === id)!

test("every built-in role, pack, task and page has words of its own", () => {
  assert.deepEqual(new Set(Object.keys(BUILTIN)), new Set(BUILTIN_AGENTS.map((d) => d.id)))
  assert.deepEqual(new Set(Object.keys(COMPANIONS)), new Set(COMPANION_AGENTS.map((d) => d.id)))
  for (const r of rolesOn()) {
    for (const p of builtinPacks(r)) assert.ok(Object.hasOwn(PACKS, p.id), `pack ${p.id}`)
    for (const w of worksOf(r)) assert.ok(Object.hasOwn(WORKS, w), `work ${w}`)
    for (const k of r.definition.knowledge) {
      assert.ok(Object.hasOwn(KNOWLEDGE, k.id), `page ${k.id}`)
      assert.ok(
        PAGES.some((p) => p.id === k.id),
        `no page ${k.id}`,
      )
    }
  }
})

test("a task shows only what it has a place for, and a role what it may be given", () => {
  const faces = (id: string, work: string) => facesOf({ role: role(id), work })
  const both = { hat: true, additions: true }
  for (const work of ["narrate", "polish"]) assert.deepEqual(faces(NARRATOR, work), both, work)
  assert.deepEqual(
    faces(AUTHOR, "chat"),
    { hat: false, additions: true },
    "a chat wears its own conversation's template",
  )
  assert.deepEqual(faces(AUTHOR, "review"), both)
  assert.deepEqual(faces(SWEEP, "title"), { hat: false, additions: true })
  assert.deepEqual(
    [NARRATOR, WORLDKEEPER, AUTHOR, SWEEP].map((id) => takesExternal(role(id))),
    [false, true, true, false],
  )
  assert.deepEqual(worksOf(role(SWEEP)), ["title", "motifs", "product"], "the decision model's are not set here")
  assert.deepEqual(
    optionalPacks(role(WORLDKEEPER)).map((p) => p.id),
    ["recall", "settlement", "memory", "inspect"],
    "external tools are granted one by one",
  )
  assert.deepEqual(optionalPacks(role(AUTHOR)), [], "Author's workshop and external packs are always required")
  assert.deepEqual(
    builtinPacks(role(AUTHOR)).map((p) => p.id),
    ["workshop"],
    "the harness's own tools are listed with nothing to turn, the servers' apart",
  )
})

test("a companion can make a turn's media once it has a model and a tool, one of a card's only in that card", () => {
  const [illustrator, voice] = COMPANION_AGENTS
  const muralist: AgentDefinition = { ...illustrator, id: "muralist", name: "壁画师", description: "画码头" }
  const ready: AgentDelta = {
    ...running(pair("able"), "media"),
    externalMcp: [{ serverId: ExternalMcpId.make("art"), tools: ["paint"] }],
  }
  const makers = (deltas: Record<string, AgentDelta>, card?: string) =>
    mediaMakers(
      Object.values(
        resolveAgents(deltas, [
          ...HOUSE_AGENTS,
          ...cardAgents("ferry", [
            { ...muralist, capabilities: muralist.capabilities.map((p) => ({ ...p, enabled: "default" as const })) },
          ]),
        ]),
      ),
      card,
    ).map(roleName)
  assert.deepEqual(makers({}), [])
  assert.deepEqual(makers({ [voice.id]: running(pair("able"), "media") }), [], "no tool to make it with")
  assert.deepEqual(makers({ [voice.id]: { externalMcp: ready.externalMcp } }), [], "no model")
  assert.deepEqual(makers({ [voice.id]: ready, "card:ferry:muralist": ready }, "harbour"), ["配音师"])
  assert.deepEqual(makers({ [voice.id]: ready, "card:ferry:muralist": ready }, "ferry"), ["配音师", "壁画师"])
  assert.deepEqual(
    [{}, running(pair("able"), "media"), ready].map((delta) => mediaLack(role(voice.id, { [voice.id]: delta }))),
    ["model", "tool", undefined],
    "what it still wants, the model first",
  )
  assert.deepEqual(
    mediaRoles(rolesOn(), undefined).map(roleName),
    ["插画师", "配音师"],
    "one not set up is still listed",
  )
  const own = role(illustrator.id)
  assert.deepEqual([packName(own, builtinPacks(own)[0]), takesExternal(own)], ["读取工具", true])
})

const arbiter: AgentDefinition = {
  id: "arbiter",
  name: "裁判",
  description: "裁定争议",
  knowledge: [],
  capabilities: [],
  works: {
    product: {
      prompt: {
        parts: [
          { kind: "literal", text: "Rule.", role: "system", zone: "static" },
          { kind: "input", slot: "task" },
        ],
      },
      packs: [],
      completion: { kind: "json" },
      cadence: "oneshot",
      budget: {},
      demands: { needs: ["structured"] },
    },
  },
}
const ARBITER = "card:ferry:arbiter"
const withCard = (deltas: Record<string, AgentDelta> = {}) =>
  Object.values(resolveAgents(deltas, [...HOUSE_AGENTS, ...cardAgents("ferry", [arbiter])]))

test("a card's role reads by its own words, is drawn from its definition and runs on nobody else's model", () => {
  const r = roleOf(withCard({ [NARRATOR]: running(pair("plain"), "narrate", "polish") }), ARBITER)!
  const task = { role: r, work: "product" }
  assert.deepEqual([roleName(r), settingsOf(r, "product")], ["裁判", {}])
  assert.deepEqual(facesOf(task), { hat: false, additions: false })
  assert.deepEqual(demandsOf(providers, task), [{ feature: "structured", needed: true, met: undefined }])
  const own = roleOf(withCard({ [ARBITER]: running(pair("plain"), "product") }), ARBITER)!
  assert.deepEqual(demandsOf(providers, { role: own, work: "product" }), [
    { feature: "structured", needed: true, met: false },
  ])
})

test("an edit reaches its own task, and one back to what the role comes with leaves nothing behind", () => {
  const page = "handbook/runtime"
  const art = ExternalMcpId.make("art")
  const h = HatId.make("h")
  const there: [string, Edit, Edit, AgentDelta][] = [
    [
      NARRATOR,
      withModel("polish", pair("able")),
      withModel("polish", undefined),
      { works: { polish: { model: pair("able") } } },
    ],
    [NARRATOR, withHat("narrate", h), withHat("narrate", undefined), { works: { narrate: { hat: h } } }],
    [
      WORLDKEEPER,
      withEffort("lookup", "high"),
      withEffort("lookup", undefined),
      { works: { lookup: { effort: "high" } } },
    ],
    [
      NARRATOR,
      withAdditions("polish", "Keep it short."),
      withAdditions("polish", "  \n"),
      { works: { polish: { userAdditions: "Keep it short." } } },
    ],
    [
      NARRATOR,
      withPack(pack("narrate", NARRATOR), true),
      withPack(pack("narrate", NARRATOR), false),
      { packs: { narrate: true } },
    ],
    [
      WORLDKEEPER,
      withPack(pack("recall", WORLDKEEPER), false),
      withPack(pack("recall", WORLDKEEPER), true),
      { packs: { recall: false } },
    ],
    [AUTHOR, withKnowledge(page, "always"), withKnowledge(page, "on-demand"), { knowledge: { [page]: "always" } }],
    [
      WORLDKEEPER,
      withGrant(art, ["paint", "scene"], true),
      withGrant(art, ["paint", "scene"], false),
      { externalMcp: [{ serverId: art, tools: ["paint", "scene"] }] },
    ],
  ]
  for (const [id, on, off, delta] of there) {
    assert.deepEqual(on(role(id)), delta)
    assert.deepEqual(off(role(id, { [id]: delta })), {})
    assert.deepEqual(off(role(id)), {}, "nothing to take out")
  }
  assert.equal(packOn(role(NARRATOR), pack("narrate", NARRATOR)), false)
  assert.equal(packOn(role(WORLDKEEPER), pack("recall", WORLDKEEPER)), true)
})

test("the tasks of one role are set apart: what one is given the other keeps none of", () => {
  const start: AgentDelta = {
    works: { narrate: { model: pair("able"), effort: "max", userAdditions: "慢一点。" } },
    packs: { revision: true },
  }
  const after = [
    withModel("polish", pair("flash")),
    withEffort("polish", "low"),
    withAdditions("polish", "少改。"),
  ].reduce((delta, edit) => edit(role(NARRATOR, { [NARRATOR]: delta })), start)
  assert.deepEqual(after, {
    works: { ...start.works, polish: { model: pair("flash"), effort: "low", userAdditions: "少改。" } },
    packs: { revision: true },
  })
})

test("tools are granted by name: another server's stay, and one granted twice is held once", () => {
  const [art, voice] = [ExternalMcpId.make("art"), ExternalMcpId.make("voice")]
  const on = (delta: AgentDelta) => role(WORLDKEEPER, { [WORLDKEEPER]: delta })
  const works = { lookup: { effort: "low" as const } }
  let d = withGrant(art, ["paint"], true)(on({ works }))
  d = withGrant(voice, ["speak"], true)(on(d))
  d = withGrant(art, ["paint", "scene"], true)(on(d))
  assert.deepEqual(d.externalMcp?.find((m) => m.serverId === art)?.tools, ["paint", "scene"])
  assert.deepEqual(d.externalMcp?.find((m) => m.serverId === voice)?.tools, ["speak"])
  assert.deepEqual(withGrant(art, ["paint", "scene"], false)(on(d)), {
    works,
    externalMcp: [{ serverId: voice, tools: ["speak"] }],
  })
})

test("a change that says what the default says is none", () => {
  const at = (id: string, delta: AgentDelta) => isChanged(role(id, { [id]: delta }))
  const blank = { lookup: { userAdditions: " " } }
  assert.equal(at(WORLDKEEPER, { packs: { recall: true, inspect: false }, externalMcp: [], works: blank }), false)
  assert.equal(at(WORLDKEEPER, { packs: { inspect: true } }), true)
  assert.equal(at(AUTHOR, { knowledge: { "handbook/runtime": "on-demand" } }), false)
  assert.equal(at(AUTHOR, { knowledge: { "handbook/runtime": "off" } }), true)
})

test("a task's reset is its own, a role's is every task's and what it may use; both keep the models", () => {
  const narrate = { model: pair("able"), effort: "high", userAdditions: "x" } as const
  const polish = { model: pair("flash"), hat: HatId.make("h") }
  const changed: AgentDelta = { works: { narrate, polish }, packs: { narrate: true } }
  const on = (delta: AgentDelta) => role(NARRATOR, { [NARRATOR]: delta })
  assert.deepEqual(resetWork("narrate")(on(changed)), {
    works: { narrate: { model: pair("able") }, polish },
    packs: { narrate: true },
  })
  const kept = { works: { narrate: { model: pair("able") }, polish: { model: pair("flash") } } }
  assert.deepEqual(resetRole(on(changed)), kept)
  assert.deepEqual(resetRole(on({ packs: { narrate: true } })), {})
  assert.deepEqual(
    ["narrate", "polish"].map((work) => isWorkChanged({ role: on({ works: { narrate } }), work })),
    [true, false],
  )
  assert.deepEqual([isChanged(on(changed)), isChanged(on(kept))], [true, false])
})

test("one model fills the tasks that have none, or is set over them all, and touches nothing beside it", () => {
  const start: AgentDelta = {
    works: { lookup: { model: pair("able"), effort: "high" }, dream: { userAdditions: "记细一点。" } },
    packs: { inspect: true },
  }
  const keeper = role(WORLDKEEPER, { [WORLDKEEPER]: start })
  const model = pair("flash")
  assert.equal(reachOf([keeper], "fill", model), 4)
  assert.equal(reachOf([keeper], "fill", undefined), 4, "how many wait is known before a model is picked")
  assert.equal(reachOf([keeper], "assign", model), 5)
  const others = {
    record: { model },
    dreamPick: { model },
    dream: { userAdditions: "记细一点。", model },
    product: { model },
  }
  const filled = withModels("fill", model)(keeper)
  assert.deepEqual(filled, {
    works: { lookup: { model: pair("able"), effort: "high" }, ...others },
    packs: start.packs,
  })
  const assigned = withModels("assign", model)(keeper)
  assert.deepEqual(assigned, { works: { lookup: { model, effort: "high" }, ...others }, packs: start.packs })
  const done = role(WORLDKEEPER, { [WORLDKEEPER]: assigned })
  assert.deepEqual([reachOf([done], "fill", model), reachOf([done], "assign", model)], [0, 0])
  assert.equal(reachOf(rolesOn(), "fill", model), rolesOn().flatMap(worksOf).length)
})

test("the roles a verb over every task means are the four built in: no companion, none of a card's", () => {
  assert.deepEqual(
    builtinRoles(withCard()).map((r) => r.definition.id),
    BUILTIN_AGENTS.map((d) => d.id),
  )
  assert.equal(BUILTIN_AGENTS.length, 4)
})

test("what a role runs on is one model, several, or some tasks with none", () => {
  const of = (works: AgentDelta["works"]) => modelsOf(role(NARRATOR, { [NARRATOR]: { works } }))
  const able = { model: pair("able") }
  assert.deepEqual(of({}), { models: [], unset: 2 })
  assert.deepEqual(of({ narrate: able }), { models: [pair("able")], unset: 1 })
  assert.deepEqual(of({ narrate: able, polish: able }), { models: [pair("able")], unset: 0 })
  assert.deepEqual(of({ narrate: able, polish: { model: pair("flash") } }), {
    models: [pair("able"), pair("flash")],
    unset: 0,
  })
})

test("what a task needs and prefers is its own, read off its own model", () => {
  const on = (id: string, work: string, model: string | undefined, delta: AgentDelta = {}) => {
    const works = model === undefined ? {} : running(pair(model), work)
    return demandsOf(providers, { role: role(id, { [id]: { ...works, ...delta } }), work }).map((d) => [
      d.feature,
      d.needed,
      d.met,
    ])
  }
  assert.deepEqual(on(NARRATOR, "narrate", "able"), [["prefill", false, true]])
  assert.deepEqual(on(NARRATOR, "narrate", "plain"), [["prefill", false, false]])
  // researching while it writes cannot go without tools; a revision is then answered in one request
  assert.deepEqual(on(NARRATOR, "narrate", "plain", { packs: { narrate: true } }), [
    ["tools", true, false],
    ["prefill", false, false],
  ])
  assert.deepEqual(on(NARRATOR, "polish", "plain", { packs: { narrate: true } }), [["prefill", false, false]])
  assert.deepEqual(on(NARRATOR, "polish", "plain", { packs: { revision: true } }), [
    ["tools", false, false],
    ["prefill", false, false],
  ])
  assert.deepEqual(on(WORLDKEEPER, "record", "plain"), [
    ["tools", false, false],
    ["structured", false, false],
  ])
  assert.deepEqual(
    on(AUTHOR, "chat", "plain"),
    [
      ["tools", true, false],
      ["structured", false, false],
    ],
    "a conversation cannot go without tools",
  )
  assert.deepEqual(on(AUTHOR, "review", undefined), [
    ["tools", false, undefined],
    ["structured", false, undefined],
  ])
})

const hat = (over: Partial<Hat>): Hat => ({ id: HatId.make("h"), name: "Wave", ...over })
const worn = (id: string, work: string, model: string, delta: AgentDelta = {}) =>
  rolesOn({ [id]: { works: { [work]: { model: pair(model), hat: HatId.make("h") } }, ...delta } })

test("a template's conflicts are those of the tasks wearing it, each by the part it sends on its own model", () => {
  const handshake = hat({ review: { head: [{ role: "tool", toolName: "ack", text: "ok" }] } })
  const prefill = hat({ narrate: { tail: [{ role: "assistant", text: "Sure," }] } })
  assert.deepEqual(templateConflicts(providers, rolesOn(), handshake), [], "worn by none")
  assert.deepEqual(templateConflicts(providers, worn(WORLDKEEPER, "record", "plain"), handshake), ["handshake_tools"])
  assert.deepEqual(templateConflicts(providers, worn(NARRATOR, "polish", "plain"), handshake), ["handshake_tools"])
  assert.deepEqual(templateConflicts(providers, worn(NARRATOR, "narrate", "plain"), handshake), [], "not its part")
  assert.deepEqual(templateConflicts(providers, worn(NARRATOR, "polish", "able"), handshake), [])
  assert.deepEqual(templateConflicts(providers, worn(NARRATOR, "narrate", "plain"), prefill), ["prefill"])
  assert.deepEqual(templateConflicts(providers, worn(NARRATOR, "polish", "plain"), prefill), [], "it never narrates")
  // the polish on a model that cannot take it is not the narration's to answer for
  const apart = rolesOn({
    [NARRATOR]: { works: { narrate: { model: pair("able"), hat: HatId.make("h") }, polish: { model: pair("plain") } } },
  })
  assert.deepEqual(templateConflicts(providers, apart, handshake), [])
  const narrate = { role: roleOf(worn(NARRATOR, "narrate", "plain"), NARRATOR)!, work: "narrate" }
  assert.deepEqual(taskConflicts(providers, [], narrate), [], "the template is gone")
  assert.deepEqual(
    wearing(worn(WORLDKEEPER, "dream", "able"), "h").map((x) => [x.role.definition.id, x.work]),
    [[WORLDKEEPER, "dream"]],
  )
  const slots = new Set(hatTasks(rolesOn()).map((x) => x.work))
  assert.deepEqual([slots.has("title"), slots.has("chat"), slots.has("polish")], [false, false, true])
})

test("prose written between tool calls goes without the template's delivery, and without its conflicts", () => {
  const tool = hat({ deliver: "tool", narrate: { tail: [{ role: "assistant", text: "Sure," }] } })
  const reads = { packs: { narrate: true } }
  const on = (model: string, delta: AgentDelta = {}) => worn(NARRATOR, "narrate", model, delta)
  const of = (model: string, delta: AgentDelta = {}) =>
    taskConflicts(providers, [tool], { role: roleOf(on(model, delta), NARRATOR)!, work: "narrate" })
  assert.deepEqual(of("able"), ["deliver_prefill"])
  assert.deepEqual(of("able", reads), [])
  assert.deepEqual(of("plain", reads), [], "no tools: it is the task that conflicts there, not its template")
  assert.deepEqual(notesOn(providers, on("flash"), tool), ["gemini_unstreamed"])
  assert.deepEqual(notesOn(providers, on("flash", reads), tool), [])
})

test("a task is at fault on a model that is gone, short of what it needs or at odds with its template; not without one", () => {
  const at = (id: string, work: string, delta: AgentDelta = {}) =>
    isFaulty(providers, [hat({ narrate: { tail: [{ role: "assistant", text: "Sure," }] } })], {
      role: role(id, { [id]: delta }),
      work,
    })
  assert.equal(at(AUTHOR, "chat"), false)
  assert.equal(at(AUTHOR, "chat", running(pair("plain"), "chat")), true)
  assert.equal(at(AUTHOR, "review", running(pair("plain"), "chat")), false, "another task's fault is its own")
  assert.equal(at(NARRATOR, "narrate", running(pair("gone"), "narrate")), true)
  assert.equal(at(NARRATOR, "narrate", { works: { narrate: { model: pair("plain"), hat: HatId.make("h") } } }), true)
})

test("each stage is one task's, a theater its own companion's when its card names one", () => {
  assert.deepEqual(stageTask("passage"), { agent: NARRATOR, work: "narrate" })
  assert.deepEqual(stageTask("offstage"), { agent: SWEEP, work: "motifs" })
  assert.deepEqual(theaterTask({}, "ferry"), { agent: WORLDKEEPER, work: "product" })
  assert.deepEqual(theaterTask({ agentRef: "arbiter" }, "ferry"), { agent: ARBITER, work: "product" })
  assert.deepEqual(theaterTask({ agentRef: SWEEP }, "ferry"), { agent: SWEEP, work: "product" })
  const roles = withCard({ [NARRATOR]: running(pair("able"), "narrate") })
  assert.equal(lacksModel(roles, stageTask("narrate")), false)
  assert.equal(lacksModel(roles, stageTask("polish")), true)
  assert.equal(lacksModel(roles, theaterTask({ agentRef: "arbiter" }, "ferry")), true)
  assert.equal(lacksModel([], stageTask("narrate")), false, "nothing is said before the roles are read")
})
