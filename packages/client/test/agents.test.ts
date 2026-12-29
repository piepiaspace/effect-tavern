// The agent roles as the client reads and edits them (src/agents.ts, #380), over the runtime's own definitions: what
// each role lets the player set, an edit's delta and that undoing it leaves nothing behind, what a model lacks, and
// what a template meets where it is worn.
import assert from "node:assert/strict"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import {
  type AgentDefinition,
  type AgentDelta,
  BUILTIN_AGENTS,
  cardAgents,
  resolveAgents,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import { ExternalMcpId } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { test } from "vite-plus/test"
import {
  AUTHOR,
  BUILTIN,
  builtinPacks,
  demandsOf,
  facesOf,
  followed,
  hatRoles,
  isChanged,
  KNOWLEDGE,
  NARRATOR,
  notesOn,
  optionalPacks,
  PACKS,
  packOn,
  reset,
  roleConflicts,
  roleName,
  roleOf,
  SWEEP,
  templateConflicts,
  wearing,
  withAdditions,
  withEffort,
  withGrant,
  withHat,
  withKnowledge,
  withModel,
  withPack,
  WORKS,
  worksOf,
  WORLDKEEPER,
} from "../src/agents.ts"
import { rolesOn } from "./fixtures.ts"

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

test("every built-in role, pack, piece of work and page has words of its own", () => {
  assert.deepEqual(new Set(Object.keys(BUILTIN)), new Set(BUILTIN_AGENTS.map((d) => d.id)))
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

test("a role shows only what it has a use for", () => {
  const faces = (id: string) => facesOf(role(id))
  assert.deepEqual(faces(NARRATOR), { hat: true, additions: true, external: false })
  assert.deepEqual(faces(WORLDKEEPER), { hat: true, additions: true, external: true })
  assert.deepEqual(faces(AUTHOR), { hat: true, additions: true, external: true })
  assert.deepEqual(faces(SWEEP), { hat: true, additions: true, external: false })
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
  assert.equal(followed(rolesOn(), role(NARRATOR)), undefined)
  assert.equal(followed(rolesOn(), role(SWEEP))?.definition.id, WORLDKEEPER)
})

test("a card's role reads by its own words and is drawn from its definition", () => {
  const arbiter: AgentDefinition = {
    id: "arbiter",
    name: "裁判",
    description: "裁定争议",
    follows: WORLDKEEPER,
    model: { needs: ["structured"], prefers: [], cost: "balanced" },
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
      },
    },
  }
  const all = Object.values(
    resolveAgents({ [NARRATOR]: { model: pair("plain") } }, [...BUILTIN_AGENTS, ...cardAgents("ferry", [arbiter])]),
  )
  const r = roleOf(all, "card:ferry:arbiter")!
  assert.deepEqual([roleName(r), r.model], ["裁判", pair("plain")])
  assert.deepEqual(facesOf(r), { hat: false, additions: false, external: false })
  assert.deepEqual(demandsOf(providers, r), [{ feature: "structured", needed: true, met: false }])
})

test("an edit back to what the role comes with leaves nothing behind", () => {
  const author = role(AUTHOR)
  const narrator = role(NARRATOR)
  const page = "handbook/runtime"
  const art = ExternalMcpId.make("art")
  const there: [(d: AgentDelta) => AgentDelta, (d: AgentDelta) => AgentDelta, AgentDelta][] = [
    [withModel(pair("able")), withModel(undefined), { model: pair("able") }],
    [withHat(HatId.make("h")), withHat(undefined), { hat: HatId.make("h") }],
    [withEffort("high"), withEffort(undefined), { effort: "high" }],
    [
      withPack(pack("narrate", NARRATOR), true),
      withPack(pack("narrate", NARRATOR), false),
      { packs: { narrate: true } },
    ],
    [
      withPack(pack("recall", WORLDKEEPER), false),
      withPack(pack("recall", WORLDKEEPER), true),
      { packs: { recall: false } },
    ],
    [
      withKnowledge(author, page, "always"),
      withKnowledge(author, page, "on-demand"),
      { knowledge: { [page]: "always" } },
    ],
    [withAdditions("Keep it short."), withAdditions("  \n"), { userAdditions: "Keep it short." }],
    [
      withGrant(art, ["paint", "scene"], true),
      withGrant(art, ["paint", "scene"], false),
      { externalMcp: [{ serverId: art, tools: ["paint", "scene"] }] },
    ],
  ]
  for (const [on, off, delta] of there) {
    assert.deepEqual(on({}), delta)
    assert.deepEqual(off(delta), {})
    const none: AgentDelta = {}
    assert.equal(off(none), none, "nothing to take out: the same delta, so nothing is sent")
  }
  assert.equal(packOn(narrator, pack("narrate", NARRATOR)), false)
  assert.equal(packOn(role(WORLDKEEPER), pack("recall", WORLDKEEPER)), true)
})

test("tools are granted by name: another server's stay, and one granted twice is held once", () => {
  const [art, voice] = [ExternalMcpId.make("art"), ExternalMcpId.make("voice")]
  let d = withGrant(art, ["paint"], true)({ effort: "low" })
  d = withGrant(voice, ["speak"], true)(d)
  d = withGrant(art, ["paint", "scene"], true)(d)
  assert.deepEqual(d.externalMcp?.find((m) => m.serverId === art)?.tools, ["paint", "scene"])
  assert.deepEqual(d.externalMcp?.find((m) => m.serverId === voice)?.tools, ["speak"])
  assert.deepEqual(withGrant(art, ["paint", "scene"], false)(d), {
    effort: "low",
    externalMcp: [{ serverId: voice, tools: ["speak"] }],
  })
})

test("a change that says what the default says is none", () => {
  const at = (id: string, delta: AgentDelta) => isChanged(role(id, { [id]: delta }))
  assert.equal(at(WORLDKEEPER, { packs: { recall: true, inspect: false }, externalMcp: [], userAdditions: " " }), false)
  assert.equal(at(WORLDKEEPER, { packs: { inspect: true } }), true)
  assert.equal(at(AUTHOR, { knowledge: { "handbook/runtime": "on-demand" } }), false)
  assert.equal(at(AUTHOR, { knowledge: { "handbook/runtime": "off" } }), true)
})

test("a reset keeps the model, and only a role changed beyond it has one", () => {
  const changed: AgentDelta = { model: pair("able"), effort: "high", userAdditions: "x" }
  assert.deepEqual(reset(changed), { model: pair("able") })
  assert.equal(isChanged(role(NARRATOR, { [NARRATOR]: changed })), true)
  assert.equal(isChanged(role(NARRATOR, { [NARRATOR]: reset(changed) })), false)
})

test("what a role needs and prefers is read off the model it runs on, its own or the one it follows", () => {
  const on = (id: string, model: string | undefined, delta: AgentDelta = {}) => {
    const deltas: Record<string, AgentDelta> =
      model === undefined ? {} : { [NARRATOR]: { model: pair(model), ...(id === NARRATOR && delta) } }
    return demandsOf(providers, role(id, deltas)).map((d) => [d.feature, d.needed, d.met])
  }
  assert.deepEqual(on(NARRATOR, "able"), [["prefill", false, true]])
  assert.deepEqual(on(NARRATOR, "plain"), [["prefill", false, false]])
  // researching while it writes cannot go without tools; a revision is then answered in one request
  assert.deepEqual(on(NARRATOR, "plain", { packs: { narrate: true } }), [
    ["tools", true, false],
    ["prefill", false, false],
  ])
  assert.deepEqual(on(NARRATOR, "plain", { packs: { revision: true } }), [
    ["tools", false, false],
    ["prefill", false, false],
  ])
  assert.deepEqual(on(WORLDKEEPER, "plain"), [
    ["tools", false, false],
    ["structured", false, false],
  ])
  assert.deepEqual(
    on(AUTHOR, "plain"),
    [
      ["tools", true, false],
      ["structured", false, false],
    ],
    "a conversation cannot go without tools",
  )
  assert.deepEqual(on(AUTHOR, undefined), [
    ["tools", true, undefined],
    ["structured", false, undefined],
  ])
})

const hat = (over: Partial<Hat>): Hat => ({ id: HatId.make("h"), name: "Wave", ...over })
const worn = (id: string, model: string, delta: AgentDelta = {}) =>
  rolesOn({
    [NARRATOR]: { model: pair(model), ...(id === NARRATOR && { hat: HatId.make("h"), ...delta }) },
    ...(id !== NARRATOR && { [id]: { hat: HatId.make("h"), ...delta } }),
  })

test("a template's conflicts are those of the roles wearing it, each by the part it sends", () => {
  const handshake = hat({ review: { head: [{ role: "tool", toolName: "ack", text: "ok" }] } })
  const prefill = hat({ narrate: { tail: [{ role: "assistant", text: "Sure," }] } })
  assert.deepEqual(templateConflicts(providers, rolesOn(), handshake), [], "worn by none")
  assert.deepEqual(templateConflicts(providers, worn(WORLDKEEPER, "plain"), handshake), ["handshake_tools"])
  assert.deepEqual(
    templateConflicts(providers, worn(NARRATOR, "plain"), handshake),
    ["handshake_tools"],
    "the revision",
  )
  assert.deepEqual(templateConflicts(providers, worn(NARRATOR, "able"), handshake), [])
  assert.deepEqual(templateConflicts(providers, worn(NARRATOR, "plain"), prefill), ["prefill"])
  assert.deepEqual(templateConflicts(providers, worn(WORLDKEEPER, "plain"), prefill), [], "it never narrates")
  assert.deepEqual(roleConflicts(providers, [], roleOf(worn(NARRATOR, "plain"), NARRATOR)!), [], "the template is gone")
  assert.deepEqual(
    wearing(worn(WORLDKEEPER, "able"), "h").map((r) => r.definition.id),
    [WORLDKEEPER],
  )
  assert.equal(hatRoles(rolesOn()).length, 4)
})

test("prose written between tool calls goes without the template's delivery, and without its conflicts", () => {
  const tool = hat({ deliver: "tool", narrate: { tail: [{ role: "assistant", text: "Sure," }] } })
  const reads = { packs: { narrate: true } }
  const of = (model: string, delta: AgentDelta = {}) =>
    roleConflicts(providers, [tool], roleOf(worn(NARRATOR, model, delta), NARRATOR)!)
  assert.deepEqual(of("able"), ["deliver_prefill"])
  assert.deepEqual(of("able", reads), [])
  assert.deepEqual(of("plain", reads), [], "no tools: it is the role that conflicts there, not its template")
  assert.deepEqual(notesOn(providers, worn(NARRATOR, "flash"), tool), ["gemini_unstreamed"])
  assert.deepEqual(notesOn(providers, worn(NARRATOR, "flash", reads), tool), [])
})
