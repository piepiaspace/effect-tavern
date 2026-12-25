import { test } from "vite-plus/test"
import { HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
// The pure half of the providers cluster: the model list against the listing (the format rule), one entry's format
// and capabilities, the request drawer's round trip, the routing pairs.
import assert from "node:assert/strict"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"
import {
  applied,
  conflictText,
  hatNotes,
  hatTemplateNotes,
  mainNotes,
  noteText,
  stageNotes,
  toolNameOk,
  withTool,
  withWrap,
  flipByStage,
  HAT_NONE,
  hatLabel,
  hatOptions,
  isHatStage,
  pairLabel,
  mainConflicts,
  modelOptions,
  secondaryConflicts,
  stageConflicts,
  stageHatValue,
  staleHatOption,
  staleModelOption,
  withDefaultPair,
  withBudget,
  withMainHat,
  withSecondaryHat,
  withSecondaryPair,
  withStageHat,
  withStagePair,
  capOf,
  correctedModels,
  formatOf,
  hasCompatOverrides,
  hatConflicts,
  hatMounts,
  hatTemplateConflicts,
  pairKey,
  pairOf,
  requestOf,
  staleModels,
  toggleMainHat,
  toggleSecondaryHat,
  toggleStageHat,
  uniqueAssetName,
  validToolInput,
  withCapability,
  withDeliver,
  without,
  withModels,
  withoutModels,
} from "../src/connections.ts"
import { parseHatFile, serializeHat } from "../src/hat-file.ts"
import { stageHat, stagePair } from "@effect-tavern/runtime/src/stage-route.ts"
import { stalePair } from "../src/pairs.ts"

const p: Provider = {
  id: ProviderId.make("p"),
  name: "Proxy",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://x/v1" } },
  models: [{ id: ModelId.make("a") }, { id: ModelId.make("c"), format: "gemini" }, { id: ModelId.make("d") }],
}
// The listing: a on another endpoint (stale: no format of its own), c too (the player's format stays), d on the
// default, b new on another endpoint, e new on the default
const remote = [
  { id: ModelId.make("a"), format: "anthropic" as const },
  { id: ModelId.make("b"), format: "anthropic" as const },
  { id: ModelId.make("c"), format: "anthropic" as const },
  { id: ModelId.make("d") },
  { id: ModelId.make("e") },
]
test("stale and corrected models follow the remote list", () => {
  assert.deepEqual(staleModels(p, remote), [{ id: "a", format: "anthropic" }])
  assert.deepEqual(staleModels(p, []), [])
  assert.deepEqual(correctedModels(p, remote).models, [
    { id: "a", format: "anthropic" },
    { id: "c", format: "gemini" },
    { id: "d" },
  ])
  assert.deepEqual(withModels(p, remote).models, [
    { id: "a", format: "anthropic" },
    { id: "c", format: "gemini" },
    { id: "d" },
    { id: "b", format: "anthropic" },
    { id: "e" },
  ])
  assert.deepEqual(withModels(p, [{ id: ModelId.make("a") }]).models, p.models) // already there, nothing to correct
  assert.deepEqual(withoutModels(p, ["a", "d", "zz"]).models, [{ id: "c", format: "gemini" }])
  assert.equal(withModels(p, remote).name, "Proxy") // the rest of the provider stays
})

test("One entry: its format over the provider's, a capability's override over its format's default", () => {
  // One entry: its format over the provider's, a capability's override over its format's default, one key set or removed
  assert.equal(formatOf(p, { id: ModelId.make("a") }), "openai-compatible")
  assert.equal(formatOf(p, { id: ModelId.make("a"), format: "anthropic" }), "anthropic")
  assert.equal(capOf(p, { id: ModelId.make("a") }, "prefill"), true)
  assert.equal(capOf(p, { id: ModelId.make("a"), format: "anthropic" }, "prefill"), false)
  assert.equal(
    capOf(p, { id: ModelId.make("a"), format: "anthropic", capabilities: { prefill: true } }, "prefill"),
    true,
  )
  assert.equal(capOf(p, { id: ModelId.make("c"), format: "gemini" }, "prefill"), false)
  assert.equal(capOf(p, { id: ModelId.make("c"), format: "gemini", capabilities: { prefill: true } }, "prefill"), true)
  assert.equal(capOf(p, { id: ModelId.make("a") }, "structured"), "schema")
  assert.deepEqual(withCapability(p, { id: ModelId.make("a") }, "structured", "tool"), {
    id: "a",
    capabilities: { structured: "tool" },
  })
  assert.deepEqual(withCapability(p, { id: ModelId.make("a") }, "structured", "json"), {
    id: "a",
    capabilities: { structured: "json" },
  })
  assert.deepEqual(
    withCapability(p, { id: ModelId.make("a"), capabilities: { structured: "tool" } }, "structured", "schema"),
    {
      id: "a",
    },
  )
  assert.equal(hasCompatOverrides(p, { id: ModelId.make("a") }), false)
  assert.equal(hasCompatOverrides(p, { id: ModelId.make("a"), capabilities: { structured: "tool" } }), true)
  assert.equal(hasCompatOverrides(p, { id: ModelId.make("a"), capabilities: { structured: "json" } }), true)
  assert.equal(hasCompatOverrides(p, { id: ModelId.make("c"), format: "gemini" }), false)
  assert.equal(
    hasCompatOverrides(p, { id: ModelId.make("c"), format: "gemini", capabilities: { prefill: true } }),
    true,
  )
  assert.equal(
    hasCompatOverrides(p, { id: ModelId.make("b"), format: "anthropic", capabilities: { structured: "tool" } }),
    true,
  )
  assert.deepEqual(without({ id: ModelId.make("a"), effort: "high" }, "effort", undefined), { id: "a" })
  assert.deepEqual(without({ id: ModelId.make("a") }, "effort", "high"), { id: "a", effort: "high" })
})

test("Hat prose delivery (`text` omitted, `tool` explicit) and narrate routing conflicts", () => {
  const baseHat: Hat = { id: HatId.make("h1"), name: "Base", narrate: { head: [{ role: "system", text: "Go" }] } }
  const toolHat = withDeliver(baseHat, "auto")
  assert.equal(toolHat.deliver, "tool")
  const resetHat = withDeliver(toolHat, "text")
  assert.equal("deliver" in resetHat, false)
  assert.equal(toolHat.toolChoice, "auto")
  assert.deepEqual(resetHat, baseHat)
  const forcedHat = { ...toolHat, toolChoice: "force" as const }
  assert.deepEqual(withDeliver(withDeliver(forcedHat, "text"), "force"), forcedHat)
  const tailHat: Hat = {
    id: HatId.make("h-tail"),
    name: "Tail",
    narrate: { tail: [{ role: "assistant", text: "Sure," }] },
  }
  const toolTailHat: Hat = { ...tailHat, id: HatId.make("h-tool-tail"), deliver: "tool" }
  const conflictProv: Provider = {
    ...p,
    models: [
      { id: ModelId.make("ok") },
      { id: ModelId.make("no-prefill"), capabilities: { prefill: false } },
      { id: ModelId.make("no-tools"), capabilities: { tools: false } },
    ],
  }
  const allHats = [baseHat, toolHat, tailHat, toolTailHat]
  assert.deepEqual(
    hatConflicts([conflictProv], allHats, { provider: ProviderId.make("p"), model: ModelId.make("ok") }, "h-tail"),
    [],
  )
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      allHats,
      { provider: ProviderId.make("p"), model: ModelId.make("no-prefill") },
      "h-tail",
    ),
    ["prefill"],
  )
  assert.deepEqual(
    hatConflicts([conflictProv], allHats, { provider: ProviderId.make("p"), model: ModelId.make("ok") }, "h1"),
    [],
  )
  assert.deepEqual(
    hatConflicts([conflictProv], allHats, { provider: ProviderId.make("p"), model: ModelId.make("no-tools") }, "h1"),
    [],
  )
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [{ ...toolHat, id: HatId.make("h-tool") }],
      { provider: ProviderId.make("p"), model: ModelId.make("no-tools") },
      "h-tool",
    ),
    ["deliver_tools"],
  )
  assert.deepEqual(
    hatConflicts([conflictProv], allHats, { provider: ProviderId.make("p"), model: ModelId.make("ok") }, "h-tool-tail"),
    ["deliver_prefill"],
  )
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      allHats,
      { provider: ProviderId.make("p"), model: ModelId.make("no-tools") },
      "h-tool-tail",
    ),
    ["deliver_prefill", "deliver_tools"],
  )
  // Trailing blank rows in Hat editor must be ignored just like runtime `spoken()`:
  const hiddenAssistantTail: Hat = {
    id: HatId.make("h-blank-after-asst"),
    name: "Blank After Asst",
    deliver: "tool",
    narrate: {
      tail: [
        { role: "assistant", text: " Begin:" },
        { role: "user", text: "   " },
      ],
    },
  }
  const blankAssistantTail: Hat = {
    id: HatId.make("h-blank-asst"),
    name: "Blank Asst",
    deliver: "tool",
    narrate: {
      tail: [
        { role: "user", text: "Continue." },
        { role: "assistant", text: "" },
      ],
    },
  }
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [hiddenAssistantTail],
      { provider: ProviderId.make("p"), model: ModelId.make("ok") },
      "h-blank-after-asst",
    ),
    ["deliver_prefill"],
  )
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [blankAssistantTail],
      { provider: ProviderId.make("p"), model: ModelId.make("ok") },
      "h-blank-asst",
    ),
    [],
  )
  // Written reasoning never reaches an anthropic-format model (no signature): said on the narrate and review stages
  const thinkHat: Hat = {
    id: HatId.make("h-think"),
    name: "Think",
    narrate: {
      tail: [
        { role: "user", text: "Go." },
        { role: "assistant", text: "", reasoning: "Plan." },
      ],
    },
    review: { head: [{ role: "tool", toolName: "peek", text: "{}", reasoning: "Look first." }] },
  }
  const anthropicProv: Provider = {
    ...conflictProv,
    models: [...conflictProv.models, { id: ModelId.make("claude"), format: "anthropic" }],
  }
  assert.deepEqual(
    hatConflicts(
      [anthropicProv],
      [thinkHat],
      { provider: ProviderId.make("p"), model: ModelId.make("claude") },
      "h-think",
    ),
    ["reasoning_unsigned"],
  )
  assert.deepEqual(
    hatConflicts(
      [anthropicProv],
      [thinkHat],
      { provider: ProviderId.make("p"), model: ModelId.make("claude") },
      "h-think",
      "record",
    ),
    ["reasoning_unsigned"],
  )
  assert.deepEqual(
    hatConflicts([anthropicProv], [thinkHat], { provider: ProviderId.make("p"), model: ModelId.make("ok") }, "h-think"),
    [],
  )
  assert.deepEqual(
    hatConflicts(
      [anthropicProv],
      [tailHat],
      { provider: ProviderId.make("p"), model: ModelId.make("claude") },
      "h-tail",
    ),
    ["prefill"],
  )
  // Lightweight Hat mounting, live template conflicts, and JSON import/export round-trip
  let routeState = toggleMainHat({}, HatId.make("h-tail"))
  assert.deepEqual(routeState, { hat: "h-tail" })
  assert.deepEqual(hatMounts(routeState, "h-tail"), { main: true, secondary: false, stages: [] })
  routeState = toggleStageHat(routeState, "narrate", HatId.make("h-tail"))
  assert.deepEqual(hatMounts(routeState, "h-tail"), { main: true, secondary: false, stages: ["narrate"] })
  routeState = toggleStageHat(routeState, "narrate", HatId.make("h-tail"))
  assert.deepEqual(hatMounts(routeState, "h-tail"), { main: true, secondary: false, stages: [] })
  assert.equal("stageHats" in routeState, false)
  routeState = toggleSecondaryHat(routeState, HatId.make("h-tail"))
  assert.deepEqual(hatMounts(routeState, "h-tail"), { main: true, secondary: true, stages: [] })
  routeState = toggleSecondaryHat(routeState, HatId.make("h-tail"))
  assert.equal("secondaryHat" in routeState, false) // taken off, it follows the main one again
  routeState = toggleMainHat(routeState, HatId.make("h-tail"))
  assert.equal("hat" in routeState, false)
  // Intrinsic tool+prefill conflict shows even when unmounted; prefill model conflict shows once mounted on narrate
  assert.deepEqual(hatTemplateConflicts([conflictProv], {}, toolTailHat), ["deliver_prefill"])
  assert.deepEqual(hatTemplateConflicts([conflictProv], {}, tailHat), [])
  assert.deepEqual(
    hatTemplateConflicts(
      [conflictProv],
      { default: { provider: ProviderId.make("p"), model: ModelId.make("no-prefill") }, hat: HatId.make("h-tail") },
      tailHat,
    ),
    ["prefill"],
  )
  const exported = serializeHat(toolHat)
  assert.equal(exported.includes('"id"'), false)
  assert.deepEqual(parseHatFile(exported, "Fallback"), {
    name: "Base",
    deliver: "tool",
    toolChoice: "auto",
    narrate: { head: [{ role: "system", text: "Go" }] },
  })
  assert.equal(parseHatFile('{"scripts":{}}', "package"), null)
  assert.deepEqual(parseHatFile(serializeHat({ id: HatId.make("empty"), name: "Empty" }), "Fallback"), {
    name: "Empty",
  })
  assert.equal(parseHatFile("{bad", "Fallback"), null)
  assert.equal(parseHatFile('{"deliver":"invalid"}', "Fallback"), null)
  assert.equal(parseHatFile('{"deliver":"tool","toolChoice":"invalid"}', "Fallback"), null)
  assert.equal(parseHatFile('{"toolChoice":"force"}', "Fallback"), null)
  assert.deepEqual(parseHatFile('{"deliver":"text","toolChoice":"force"}', "Text"), { name: "Text" })
  assert.deepEqual(JSON.parse(serializeHat({ id: HatId.make("h"), name: "Text", toolChoice: "force" })), {
    name: "Text",
  })
  assert.deepEqual(parseHatFile('{"deliver":"tool"}', "Legacy"), {
    name: "Legacy",
    deliver: "tool",
    toolChoice: "auto",
  })
  assert.equal(parseHatFile('{"narrate":{"head":[{"role":"tool","text":"x"}]}}', "Fallback"), null)
  // Structured Hat entries (`assistant` reasoning, `role: "tool"` handshake) and all 5 slots
  assert.equal(validToolInput(""), true)
  assert.equal(validToolInput("  {} "), true)
  assert.equal(validToolInput('{"path":"notes.md"}'), true)
  assert.equal(validToolInput("[1,2]"), false)
  assert.equal(validToolInput('"str"'), false)
  assert.equal(validToolInput("{bad"), false)
  const reasoningOnlyTail: Hat = {
    id: HatId.make("h-reason-tail"),
    name: "Reason Tail",
    narrate: { tail: [{ role: "assistant", text: "", reasoning: "Let me think…" }] },
  }
  const handshakeAfterAsstTail: Hat = {
    id: HatId.make("h-tool-end"),
    name: "Handshake End",
    narrate: {
      lead: [{ role: "system", text: "Preamble" }],
      turn: [{ role: "tool", toolName: "read_file", toolInput: '{"path":"a"}', text: "ok" }],
      tail: [
        { role: "assistant", text: "Checking…" },
        { role: "tool", toolName: "ack", text: "ready" },
      ],
    },
  }
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [reasoningOnlyTail],
      { provider: ProviderId.make("p"), model: ModelId.make("no-prefill") },
      "h-reason-tail",
    ),
    ["prefill"],
  )
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [{ ...reasoningOnlyTail, deliver: "tool" }],
      { provider: ProviderId.make("p"), model: ModelId.make("ok") },
      "h-reason-tail",
    ),
    ["deliver_prefill"],
  )
  // Ending in a `role: "tool"` handshake ends in `tool-result`, not `assistant`, so no prefill conflict fires;
  // `tools: false` triggers `handshake_tools`.
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [handshakeAfterAsstTail],
      { provider: ProviderId.make("p"), model: ModelId.make("no-prefill") },
      "h-tool-end",
    ),
    [],
  )
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [handshakeAfterAsstTail],
      { provider: ProviderId.make("p"), model: ModelId.make("no-tools") },
      "h-tool-end",
    ),
    ["handshake_tools"],
  )
  assert.deepEqual(
    hatTemplateConflicts(
      [conflictProv],
      { default: { provider: ProviderId.make("p"), model: ModelId.make("no-tools") }, hat: HatId.make("h-tool-end") },
      handshakeAfterAsstTail,
    ),
    ["handshake_tools"],
  )
  const reviewHat: Hat = {
    id: HatId.make("review"),
    name: "Review",
    review: { head: [{ role: "tool", toolName: "ack", text: "ok" }] },
  }
  const noTools = { provider: ProviderId.make("p"), model: ModelId.make("no-tools") }
  const withTools = { provider: ProviderId.make("p"), model: ModelId.make("ok") }
  for (const stage of ["polish", "record"] as const) {
    const route = { default: withTools, hat: reviewHat.id, stages: { [stage]: noTools } }
    assert.deepEqual(hatTemplateConflicts([conflictProv], route, reviewHat), ["handshake_tools"])
    assert.deepEqual(hatTemplateConflicts([conflictProv], { ...route, stageHats: { [stage]: null } }, reviewHat), [])
    assert.deepEqual(
      hatTemplateConflicts(
        [conflictProv],
        { default: noTools, stages: {}, stageHats: { [stage]: reviewHat.id } },
        reviewHat,
      ),
      ["handshake_tools"],
    )
  }
  const richHat: Hat = {
    id: HatId.make("h-rich"),
    name: "Rich Protocol Shell",
    toolChoice: "force",
    deliver: "tool",
    narrate: {
      lead: [{ role: "system", text: "Top framing" }],
      head: [
        {
          role: "tool",
          toolName: "load_world",
          toolInput: '{"chapter":1}',
          text: "Loaded",
          toolCallId: "call_1",
          reasoning: "Need world context",
        },
      ],
      turn: [{ role: "user", text: "Turn bridge" }],
      tail: [{ role: "assistant", text: "Prose", reasoning: "Drafting" }],
    },
    review: { head: [{ role: "system", text: "Review framing" }] },
  }
  const { id: _richId, ...expectedRich } = richHat
  assert.deepEqual(parseHatFile(serializeHat(richHat), "Fallback"), expectedRich)
  // An inline capsule switched to `Tool` before naming its tool round-trips cleanly (`toolName: ""` is valid, missing `toolName` is not)
  const unconfiguredToolHat: Hat = {
    id: HatId.make("h-unconf-tool"),
    name: "Draft Tool",
    narrate: { head: [{ role: "tool", toolName: "", toolInput: "{}", text: "" }] },
  }
  assert.deepEqual(parseHatFile(serializeHat(unconfiguredToolHat), "Fallback"), {
    name: "Draft Tool",
    narrate: { head: [{ role: "tool", toolName: "", toolInput: "{}", text: "" }] },
  })
  assert.equal(
    parseHatFile('{"narrate":{"head":[{"role":"tool","toolName":"read","toolInput":"{bad","text":"x"}]}}', "Fallback"),
    null,
  )
  assert.equal(parseHatFile('{"asks":{"narrate.role":"legacy"}}', "Fallback"), null)
  assert.deepEqual(parseHatFile('{"name":"Legacy","asks":{"narrate.role":"dropped"}}', "Fallback"), { name: "Legacy" })
  assert.equal(uniqueAssetName([], "新模板"), "新模板")
  assert.equal(uniqueAssetName(named("其他"), "  新模板 "), "新模板")
  assert.equal(uniqueAssetName(named("新模板"), "新模板"), "新模板 2")
  assert.equal(uniqueAssetName(named("新模板", "新模板 2"), "新模板"), "新模板 3")
  assert.equal(uniqueAssetName(named("新模板", "新模板 2"), "新模板 2"), "新模板 3") // the root, not "新模板 2 2"
  assert.equal(uniqueAssetName(named("新模板", "新模板2"), "新模板"), "新模板 3") // "新模板 2" would read as "新模板2"
  assert.equal(uniqueAssetName(named(" 新模板 "), "新模板"), "新模板 2") // stored names compare trimmed
  assert.equal(uniqueAssetName(named("新模板 2", "新模板"), "新模板", "h0"), "新模板 2") // renamed back onto its own name
  assert.equal(uniqueAssetName(named("新模板"), "新模板", "h0"), "新模板") // rewritten under its own name
  assert.equal(uniqueAssetName(named("A", "B"), "A", "h1"), "A 2")
  assert.equal(uniqueAssetName(named("A"), "   "), "   ")
  // The request round trip: a bare provider reads as the defaults and goes back unchanged
  const bare = requestOf(p)
  assert.deepEqual(bare, {
    defaultFormat: "openai-compatible",
    endpoints: {
      "openai-compatible": { url: "https://x/v1", exactPrefix: false },
      anthropic: { url: "", exactPrefix: false },
      gemini: { url: "", exactPrefix: false },
    },
    cache: "5m",
    proxy: "inherit",
    proxyUrl: "",
    headers: [],
  })
  assert.deepEqual(applied(p, bare), p)
  // every field set and read back
  const full: Provider = {
    ...p,
    endpoints: { anthropic: { url: "https://a", exactPrefix: true } },
    cache: "1h",
    proxy: "http://proxy:8080",
    headers: { "x-a": "1" },
  }
  assert.deepEqual(requestOf(full), {
    ...bare,
    endpoints: {
      "openai-compatible": { url: "", exactPrefix: false },
      anthropic: { url: "https://a", exactPrefix: true },
      gemini: { url: "", exactPrefix: false },
    },
    cache: "1h",
    proxy: "custom",
    proxyUrl: "http://proxy:8080",
    headers: [["x-a", "1"]],
  })
  assert.deepEqual(applied(p, requestOf(full)), full)
  assert.equal(requestOf({ ...p, proxy: false }).proxy, "direct")
  // back: URLs trimmed, empty ones dropped, exactPrefix only when on; 5m and the env proxy left out; direct is false; a
  // custom proxy trimmed, an empty one is the env one; headers with a blank name dropped, names trimmed, values kept
  const back = applied(full, {
    defaultFormat: "anthropic",
    endpoints: {
      "openai-compatible": { url: "  ", exactPrefix: true },
      anthropic: { url: " https://a/ ", exactPrefix: false },
      gemini: { url: "https://g", exactPrefix: true },
    },
    cache: "5m",
    proxy: "custom",
    proxyUrl: "  ",
    headers: [
      [" x-b ", " v "],
      ["  ", "dropped"],
    ],
  })
  assert.deepEqual(back, {
    ...p,
    defaultFormat: "anthropic",
    endpoints: { anthropic: { url: "https://a/" }, gemini: { url: "https://g", exactPrefix: true } },
    headers: { "x-b": " v " },
  })
  assert.equal(applied(full, { ...requestOf(full), proxy: "direct" }).proxy, false)
  assert.equal(applied(full, { ...requestOf(full), proxy: "inherit" }).proxy, undefined)
  assert.equal(applied(p, { ...requestOf(p), cache: "off" }).cache, "off")
  assert.equal(requestOf({ ...p, cache: "off" }).cache, "off")
  assert.equal(applied(full, { ...requestOf(full), proxyUrl: " http://q " }).proxy, "http://q")
  assert.equal("headers" in applied(full, { ...requestOf(full), headers: [] }), false)
  // Routing pairs: one menu value and back; why a pair is not on offer
  const pair = { provider: ProviderId.make("p"), model: ModelId.make("a") }
  assert.deepEqual(pairOf(pairKey({ provider: ProviderId.make("x y"), model: ModelId.make("m:1/2\u0000尾") })), {
    provider: "x y",
    model: "m:1/2\u0000尾",
  })
  assert.equal(stalePair([p], undefined), undefined)
  assert.equal(stalePair([p], pair), undefined) // live
  assert.deepEqual(stalePair([{ ...p, enabled: false }], pair), { reason: "disabled", name: "Proxy", model: "a" })
  assert.deepEqual(stalePair([p], { provider: ProviderId.make("p"), model: ModelId.make("zz") }), {
    reason: "removed",
    name: "Proxy",
    model: "zz",
  })
  assert.deepEqual(stalePair([], pair), { reason: "removed", name: "p", model: "a" }) // provider gone: its id
  assert.deepEqual(
    stalePair([{ ...p, enabled: false }], { provider: ProviderId.make("p"), model: ModelId.make("zz") }),
    {
      reason: "removed",
      name: "Proxy",
      model: "zz",
    },
  ) // gone wins over off
  // The routing section: options from enabled providers only, stale markers, the edits, what a stage resolves to
  const off: Provider = {
    ...p,
    id: ProviderId.make("q"),
    name: "Off",
    enabled: false,
    models: [{ id: ModelId.make("z") }],
  }
  assert.deepEqual(modelOptions([p, off]), [
    {
      value: pairKey({ provider: ProviderId.make("p"), model: ModelId.make("a") }),
      label: "a",
      provider: { id: "p", name: "Proxy" },
      glyph: "a",
    },
    {
      value: pairKey({ provider: ProviderId.make("p"), model: ModelId.make("c") }),
      label: "c",
      provider: { id: "p", name: "Proxy" },
      glyph: "c",
    },
    {
      value: pairKey({ provider: ProviderId.make("p"), model: ModelId.make("d") }),
      label: "d",
      provider: { id: "p", name: "Proxy" },
      glyph: "d",
    },
  ])
  // a name is the bare model; only rows that share one say what parts them: the provider, or the path within one
  const relay = (id: string, name: string, models: string[]): Provider => ({
    ...p,
    id: ProviderId.make(id),
    name,
    models: models.map((m) => ({ id: ModelId.make(m) })),
  })
  assert.deepEqual(
    modelOptions([
      relay("r1", "One", ["anthropic/opus", "bedrock/opus", "openai/gpt"]),
      relay("r2", "Two", ["opus", "x/"]),
    ]).map((o) => [o.label, o.detail]),
    [
      ["opus", "anthropic"],
      ["opus", "bedrock"],
      ["gpt", undefined],
      ["opus", "Two"],
      ["x/", undefined],
    ],
  )
  // with the name table: menus show resolved display names (including tier remainders) and disambiguate twins by displayName
  const table = {
    "deepseek/deepseek-v4-flash": { name: "DeepSeek V4 Flash", family: "deepseek-flash" },
    "anthropic/claude-sonnet-4-5": { name: "Claude Sonnet 4.5", family: "claude-sonnet" },
  }
  assert.deepEqual(
    modelOptions(
      [
        relay("r1", "One", [
          "deepseek-v4-flash",
          "deepseek-v4-flash-fast",
          "anthropic/claude-sonnet-4-5",
          "bedrock/claude-sonnet-4-5",
        ]),
      ],
      table,
    ).map((o) => [o.label, o.detail]),
    [
      ["DeepSeek V4 Flash", undefined],
      ["DeepSeek V4 Flash (fast)", undefined],
      ["Claude Sonnet 4.5", "anthropic"],
      ["Claude Sonnet 4.5", "bedrock"],
    ],
  )
  assert.equal(
    pairLabel([], { provider: ProviderId.make("r1"), model: ModelId.make("deepseek-v4-flash-fast") }, table),
    "DeepSeek V4 Flash (fast)",
  )
  assert.deepEqual(hatOptions([{ id: HatId.make("h1"), name: "One" }]), [{ value: "h1", label: "One" }])
  assert.equal(staleModelOption([p], pair), undefined)
  assert.equal(staleModelOption([p], undefined), undefined)
  assert.deepEqual(staleModelOption([off], { provider: ProviderId.make("q"), model: ModelId.make("z") }), {
    value: pairKey({ provider: ProviderId.make("q"), model: ModelId.make("z") }),
    label: "z",
    reason: "disabled",
    glyph: "z",
  })
  assert.deepEqual(staleModelOption([], pair), { value: pairKey(pair), label: "a", reason: "removed", glyph: "a" })
  assert.equal(staleHatOption([{ id: HatId.make("h1"), name: "One" }], HatId.make("h1")), undefined)
  assert.equal(staleHatOption([], undefined), undefined)
  assert.equal(staleHatOption([], null), undefined)
  assert.deepEqual(staleHatOption([], HatId.make("gone")), { value: "gone", label: "gone", reason: "removed" })
  assert.ok(isHatStage("record") && !isHatStage("direct") && !isHatStage("author"))
  // what a "follow main" row names: the menu's own words for the pair or template, stale ones too
  assert.equal(pairLabel([p], pair), "a")
  assert.equal(pairLabel([p, off], { provider: ProviderId.make("q"), model: ModelId.make("z") }), "z")
  assert.equal(pairLabel([], pair), "a")
  assert.equal(pairLabel([p], undefined), undefined)
  assert.equal(hatLabel([{ id: HatId.make("h1"), name: "One" }], "h1"), "One")
  assert.equal(hatLabel([], "gone"), "gone")
  assert.equal(hatLabel([{ id: HatId.make("h1"), name: "One" }], undefined), undefined)
  assert.equal(hatLabel([{ id: HatId.make("h1"), name: "One" }], null), undefined)
  const other = { provider: ProviderId.make("p"), model: ModelId.make("d") }
  const base: Routing = { default: pair, hat: HatId.make("h1") }
  assert.deepEqual(withDefaultPair(other)(base), { default: other, hat: "h1" })
  assert.deepEqual(withStagePair("author", other)(base), { ...base, stages: { author: other } })
  assert.deepEqual(withStagePair("author", undefined)({ ...base, stages: { author: other, narrate: pair } }), {
    ...base,
    stages: { narrate: pair },
  }) // cleared: follows the main model again
  assert.deepEqual(withStagePair("narrate", undefined)(base), { ...base, stages: {} })
  assert.deepEqual(withMainHat(HatId.make("h2"))(base), { default: pair, hat: "h2" })
  assert.deepEqual(withMainHat(undefined)(base), { default: pair })
  assert.equal("hat" in withMainHat(undefined)(base), false)
  // the recent transcript's ceiling: the one the row holds (the app's default when it names none) leaves it as it is,
  // so the routing queue sends nothing; any other is written whole
  assert.equal(withBudget(64_000)(base), base)
  const open = { ...base, budget: { ceiling: null } }
  assert.equal(withBudget(null)(open), open)
  const capped = { ...base, budget: { ceiling: 32_000 } }
  assert.equal(withBudget(32_000)(capped), capped)
  assert.deepEqual(withBudget(64_000)(capped), { ...base, budget: { ceiling: 64_000 } })
  assert.deepEqual(withBudget(null)(base), { ...base, budget: { ceiling: null } })
  const staged: Routing = { ...base, stages: {}, stageHats: { narrate: HatId.make("h2") } }
  assert.deepEqual(withStageHat("polish", HatId.make("h3"))(staged), {
    ...base,
    stages: {},
    stageHats: { narrate: "h2", polish: "h3" },
  })
  assert.deepEqual(withStageHat("polish", HAT_NONE)(staged), {
    ...base,
    stages: {},
    stageHats: { narrate: "h2", polish: null },
  })
  assert.deepEqual(withStageHat("narrate", "")(staged), { ...base, stages: {} }) // follow main, and no empty stageHats
  assert.equal("stageHats" in withStageHat("narrate", "")(staged), false)
  assert.deepEqual(withStageHat("narrate", HAT_NONE)(base), { ...base, stageHats: { narrate: null } })
  assert.equal(stageHatValue(base, "narrate"), "")
  assert.equal(stageHatValue({ ...staged, stageHats: { narrate: null } }, "narrate"), HAT_NONE)
  assert.equal(stageHatValue(staged, "narrate"), "h2")
  assert.deepEqual(flipByStage(base), { ...base, stages: {} })
  assert.deepEqual(flipByStage({ ...staged, stages: { narrate: other } }), base) // off drops stages and stageHats
  assert.deepEqual(stagePair(base, "narrate"), pair)
  assert.deepEqual(stagePair({ ...base, stages: { narrate: other } }, "narrate"), other)
  assert.deepEqual(stagePair({ ...base, stages: { narrate: other } }, "polish"), pair)
  assert.equal(stageHat(staged, "narrate"), "h2")
  assert.equal(stageHat(staged, "polish"), "h1")
  assert.equal(stageHat({ ...staged, stages: undefined }, "narrate"), "h1") // stageHats apply only by stage
  // The secondary tier: retrieval and background follow it, writing never does, by stage on or off
  const tiered = withSecondaryPair(other)(base)
  assert.deepEqual(tiered, { ...base, secondary: other })
  assert.deepEqual(withSecondaryPair(undefined)(tiered), base)
  for (const r of [tiered, { ...tiered, stages: {} }]) {
    for (const stage of ["lookup", "record", "direct"] as const) assert.deepEqual(stagePair(r, stage), other)
    for (const stage of ["narrate", "polish", "author"] as const) assert.deepEqual(stagePair(r, stage), pair)
  }
  assert.deepEqual(stagePair({ ...tiered, stages: { record: pair } }, "record"), pair) // its own model first
  assert.deepEqual(stagePair(base, "lookup"), pair) // no secondary: the main one
  // Its template: record alone wears one there; following the main one, none, or its own, each under a stage's own
  assert.equal(stageHat(base, "record"), "h1")
  const hatted = withSecondaryHat(HatId.make("h2"))(base)
  assert.deepEqual(hatted, { ...base, secondaryHat: "h2" })
  assert.equal(stageHat(hatted, "record"), "h2")
  assert.equal(stageHat(hatted, "narrate"), "h1")
  assert.equal(stageHat(hatted, "polish"), "h1")
  const bare2 = withSecondaryHat(HAT_NONE)(base)
  assert.deepEqual(bare2, { ...base, secondaryHat: null })
  assert.equal(stageHat(bare2, "record"), undefined)
  assert.deepEqual(withSecondaryHat("")(hatted), base)
  assert.equal(stageHat({ ...hatted, stages: {}, stageHats: { record: HatId.make("h3") } }, "record"), "h3")
  assert.equal(stageHat({ ...hatted, stages: {}, stageHats: { record: null } }, "record"), undefined)
  assert.equal(stageHat({ ...bare2, stages: {}, stageHats: { record: HatId.make("h3") } }, "record"), "h3")
  // The two conflict lists: by stage off, the main template's review slots conflict on a model without tools while its
  // narrate slots do not; the main card says so, the narrate stage's card does not
  const offRoute: Routing = { default: noTools, hat: reviewHat.id }
  assert.deepEqual(mainConflicts([conflictProv], [reviewHat], offRoute), ["handshake_tools"])
  assert.deepEqual(stageConflicts([conflictProv], [reviewHat], offRoute, "narrate"), [])
  assert.deepEqual(stageConflicts([conflictProv], [reviewHat], offRoute, "polish"), ["handshake_tools"])
  assert.deepEqual(stageConflicts([conflictProv], [reviewHat], offRoute, "direct"), []) // not a template stage
  assert.deepEqual(mainConflicts([conflictProv], [reviewHat], { ...offRoute, stages: {} }), []) // by stage: per card
  assert.deepEqual(mainConflicts([conflictProv], [], offRoute), []) // the template gone
  assert.deepEqual(
    stageConflicts(
      [conflictProv],
      [reviewHat],
      { default: withTools, stages: { polish: noTools }, hat: reviewHat.id },
      "polish",
    ),
    ["handshake_tools"],
  )
  // record on the secondary model: its conflict is said under the secondary card, and once
  const conflictsOf = (r: Routing) => [
    mainConflicts([conflictProv], [reviewHat], r),
    secondaryConflicts([conflictProv], [reviewHat], r),
  ]
  const onMain: Routing = { default: withTools, hat: reviewHat.id }
  assert.deepEqual(conflictsOf({ ...onMain, secondary: noTools }), [[], ["handshake_tools"]]) // the main template there
  assert.deepEqual(conflictsOf({ default: noTools, secondary: withTools, hat: reviewHat.id }), [
    ["handshake_tools"],
    [],
  ]) // polish
  assert.deepEqual(conflictsOf({ default: noTools, secondaryHat: reviewHat.id }), [[], ["handshake_tools"]])
  assert.deepEqual(conflictsOf({ ...onMain, secondary: noTools, secondaryHat: null }), [[], []]) // no template there
  assert.deepEqual(conflictsOf({ default: noTools, hat: reviewHat.id }), [["handshake_tools"], []]) // follows in both: the main card's
  assert.deepEqual(conflictsOf({ ...onMain, secondary: noTools, stages: {} }), [[], []]) // by stage: per card
  assert.deepEqual(
    stageConflicts([conflictProv], [reviewHat], { ...onMain, secondary: noTools, stages: {} }, "record"),
    ["handshake_tools"],
  )
  assert.equal(conflictText("handshake_tools"), "该模板包含工具握手消息，但当前模型不支持工具调用，请求将失败")
  // The delivery tool's wording (#221) and the wrap (#220) in a template file: kept on export and import, under tool
  // delivery only; a name no vendor accepts, a wrongly typed field, refuses the file
  const wrapHat: Hat = withWrap(
    withTool(
      withTool(withDeliver({ id: HatId.make("h-wrap"), name: "Wave" }, "force"), "name", " actual_content "),
      "param",
      "All.",
    ),
    true,
  )
  assert.deepEqual(wrapHat, {
    id: "h-wrap",
    name: "Wave",
    deliver: "tool",
    toolChoice: "force",
    tool: { name: "actual_content", param: "All." },
    wrap: true,
  })
  assert.deepEqual(parseHatFile(serializeHat(wrapHat), "Fallback"), {
    name: "Wave",
    deliver: "tool",
    toolChoice: "force",
    tool: { name: "actual_content", param: "All." },
    wrap: true,
  })
  // the switch between auto and force keeps the tool and the wrap; text drops both, and coming back does not restore them
  assert.deepEqual(withDeliver(wrapHat, "auto"), { ...wrapHat, toolChoice: "auto" })
  assert.deepEqual(withDeliver(wrapHat, "text"), { id: "h-wrap", name: "Wave" })
  assert.equal(withWrap(withDeliver(wrapHat, "text"), true).wrap, undefined) // no tool to wrap into
  assert.equal(withWrap(wrapHat, false).wrap, undefined)
  // a blank field goes (the default or the ask applies), and the empty tool with it
  assert.deepEqual(withTool(withTool(wrapHat, "name", "  "), "param", "").tool, undefined)
  assert.deepEqual(withTool(wrapHat, "description", "Say it all. {{context}}").tool, {
    name: "actual_content",
    param: "All.",
    description: "Say it all. {{context}}",
  })
  assert.equal(toolNameOk(""), true)
  assert.equal(toolNameOk("response_body"), true)
  assert.equal(toolNameOk("1st"), false)
  assert.equal(toolNameOk("has space"), false)
  assert.equal(toolNameOk("x".repeat(65)), false)
  assert.equal(parseHatFile('{"deliver":"tool","tool":{"name":"bad name"}}', "F"), null)
  assert.equal(parseHatFile('{"deliver":"tool","tool":{"name":1}}', "F"), null)
  assert.equal(parseHatFile('{"deliver":"tool","tool":"narrative"}', "F"), null)
  assert.equal(parseHatFile('{"deliver":"tool","wrap":"yes"}', "F"), null)
  // a file that is a template only by its tool or wrap is still read; under text delivery both are dropped
  assert.deepEqual(parseHatFile('{"wrap":true,"tool":{"name":"narrative"}}', "Plain"), { name: "Plain" })
  assert.deepEqual(parseHatFile('{"deliver":"tool","tool":{"name":"","description":"  "},"wrap":false}', "Bare"), {
    name: "Bare",
    deliver: "tool",
    toolChoice: "auto",
  })
  // The notes: information, not conflicts. The wrap's facts wherever a wrapping template is worn on narrate; a
  // gemini-format connection under tool delivery (wrapped or not) delivers its reply whole
  const geminiProv: Provider = {
    ...p,
    id: ProviderId.make("g"),
    defaultFormat: "gemini",
    models: [{ id: ModelId.make("flash") }],
    endpoints: { gemini: { url: "https://g.example" } },
  }
  const plainTool: Hat = { ...withDeliver(baseHat, "auto"), id: HatId.make("h-plain-tool") }
  const onGemini = { provider: ProviderId.make("g"), model: ModelId.make("flash") }
  assert.deepEqual(hatNotes([geminiProv], [wrapHat], onGemini, wrapHat.id), ["wrap", "gemini_unstreamed"])
  assert.deepEqual(hatNotes([geminiProv], [plainTool], onGemini, plainTool.id), ["gemini_unstreamed"])
  assert.deepEqual(hatNotes([geminiProv], [baseHat], onGemini, baseHat.id), []) // text delivery streams
  assert.deepEqual(hatNotes([geminiProv], [wrapHat], onGemini, wrapHat.id, "polish"), []) // review stages deliver no prose
  assert.deepEqual(
    hatNotes([conflictProv], [wrapHat], { provider: ProviderId.make("p"), model: ModelId.make("ok") }, wrapHat.id),
    ["wrap"],
  )
  assert.deepEqual(hatTemplateNotes([geminiProv], {}, wrapHat), []) // unmounted; the wrap's facts are the switch's explanation
  assert.deepEqual(hatTemplateNotes([geminiProv], { default: onGemini, hat: wrapHat.id }, wrapHat), [
    "gemini_unstreamed",
  ])
  assert.deepEqual(mainNotes([geminiProv], [plainTool], { default: onGemini, hat: plainTool.id }), [
    "gemini_unstreamed",
  ])
  assert.deepEqual(mainNotes([geminiProv], [plainTool], { default: onGemini, hat: plainTool.id, stages: {} }), [])
  assert.deepEqual(stageNotes([geminiProv], [wrapHat], { default: onGemini, hat: wrapHat.id, stages: {} }, "narrate"), [
    "wrap",
    "gemini_unstreamed",
  ])
  assert.deepEqual(
    stageNotes([geminiProv], [wrapHat], { default: onGemini, hat: wrapHat.id, stages: {} }, "direct"),
    [],
  )
  // the wrap still needs native tools: that stays a conflict, beside the note
  assert.deepEqual(
    hatConflicts(
      [conflictProv],
      [wrapHat],
      { provider: ProviderId.make("p"), model: ModelId.make("no-tools") },
      wrapHat.id,
    ),
    ["deliver_tools"],
  )
  assert.ok(noteText("gemini_unstreamed").includes("Gemini"))
  assert.ok(noteText("wrap").includes("前缀缓存"))
  // a wrapping template's menu row carries the mark; an ordinary one does not
  assert.deepEqual(hatOptions([wrapHat, baseHat]), [
    { value: "h-wrap", label: "Wave", wrap: true },
    { value: "h1", label: "Base" },
  ])
})

// Hat names stay unique: a free name trimmed and kept; a taken one numbered from 2 on its root, skipping numbers taken
// spaced or run together; the hat itself (`selfId`) never collides with its own name; a blank name is the caller's.
const named = (...names: string[]) => names.map((name, i) => ({ id: `h${i}`, name }))
