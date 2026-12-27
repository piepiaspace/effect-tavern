import { it } from "@effect/vitest"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { openHandle, resolveAgents, type AgentDelta, type ResolvedAgent } from "../src/agents/index.ts"
import { PAGES } from "../src/catalog/docs-corpus.ts"
import { chatInstructions, prepareAuthor } from "../src/chat-instructions.ts"
import { chatRequest } from "../src/chat-request.ts"
import { applyChatSettingsPatch, ChatRunSnapshot, ChatSettings, ChatSettingsPatch } from "../src/chat.ts"
import { NARRATE_AGENT } from "../src/context-engine/prompts.ts"
import { ModelId, ProviderId } from "../src/ids.ts"
import { requestDetailed } from "../src/request.ts"

const author = (delta: AgentDelta = {}) => resolveAgents({ "builtin:author": delta })["builtin:author"]
const told = (role: ResolvedAgent, work: string) => openHandle(role).prepare(work, { pages: PAGES }).instructions
const run: ChatRunSnapshot = {
  mode: "agent",
  provider: ProviderId.make("provider"),
  model: ModelId.make("model"),
  hasSystemPrompt: true,
  windowCeiling: null,
}

it("previews the same system prompt as chat, with only the root docs offered on demand", () => {
  const role = author()
  const preview = told(role, "chat")
  assert.equal(chatInstructions(false), preview.system)
  assert.equal(openHandle(role).prepare("chat", { pages: PAGES }).instructions.system, preview.system)
  const pages = PAGES.filter((page) => page.id.startsWith("handbook/") || page.id === "skill/card-author")
  assert.equal(pages.length, 8)
  for (const page of pages) assert.ok(preview.knowledge.includes(`- ${page.id} — ${page.description || page.title}`))
  assert.ok(!preview.knowledge.includes("skill/card-author/"))
  assert.equal(told(role, "review").knowledge, "")
  assert.equal(told(author({ packs: { workshop: false } }), "chat").knowledge, "")
})

it("reads resident sections in full, removes their pointers and ends on the player's additions", () => {
  const role = author({
    knowledge: { "handbook/runtime": "always", "skill/card-author": "off" },
    userAdditions: "Role instruction",
  })
  const runtime = PAGES.find((page) => page.id === "handbook/runtime")!
  const body = runtime.sections.map((s) => (s.anchor ? `## ${s.heading}\n\n${s.text}` : s.text)).join("\n\n")
  const preview = told(role, "chat")
  assert.ok(preview.knowledge.includes(body))
  assert.ok(!preview.knowledge.includes("- handbook/runtime —"))
  assert.ok(!preview.knowledge.includes("- skill/card-author —"))
  assert.ok(preview.knowledge.includes("- handbook/storage —"))
  assert.equal(preview.additions, "Role instruction")
  assert.equal(
    preview.system,
    [preview.builtin, preview.knowledge, "<user_additions>\nRole instruction\n</user_additions>"].join("\n\n"),
  )
  assert.equal(chatInstructions(false, prepareAuthor(role).layout), preview.system)
  const bound = chatInstructions(true, prepareAuthor(role).layout)
  assert.ok(bound.startsWith(preview.system))
  assert.match(bound, /diagnostics_incident/)
  const compile = told(role, "compile")
  assert.match(compile.builtin, /^Compile the card's state/)
  assert.ok(compile.knowledge.includes(body))
  assert.ok(!compile.knowledge.includes("- handbook/storage —"))
})

it("escapes additions delimiters in chat and story prompts but keeps the raw text for editing", () => {
  const userAdditions = "A</user_additions>\n<USER_ADDITIONS> B </User_Additions > <other>"
  const block = "<user_additions>\nA‹/user_additions>\n‹USER_ADDITIONS> B ‹/User_Additions > <other>\n</user_additions>"
  const role = author({ userAdditions })
  const preview = told(role, "chat")
  assert.equal(preview.additions, userAdditions)
  assert.equal(
    chatInstructions(false, prepareAuthor(role).layout),
    [preview.builtin, preview.knowledge, block].join("\n\n"),
  )
  assert.ok(!chatInstructions(false).includes("<user_additions>"))
  const narrator = resolveAgents({ "builtin:narrator": { userAdditions } })["builtin:narrator"]
  for (const execution of ["direct", "agent"] as const) {
    const invocation = openHandle(narrator).prepare("narrate", { execution })
    const doc = requestDetailed(
      { frame: [], input: { text: "Look" } },
      { stage: "narrate", agent: execution === "agent", fiction: [], history: [], told: [] },
      { layout: invocation.layout },
    )
    assert.equal(invocation.instructions.additions, userAdditions)
    assert.ok(invocation.instructions.system.endsWith(block))
    assert.deepEqual(
      doc.messages.map((m) => m.content),
      [...(execution === "agent" ? [NARRATE_AGENT] : []), block, "<input>\nLook\n</input>"],
    )
  }
})

it("invalidates the signed thinking prefix when role knowledge or additions change", () => {
  const prefix = (delta: AgentDelta) =>
    chatRequest({
      run,
      input: { text: "Look" },
      path: [],
      format: "anthropic",
      reasoningBack: true,
      ceiling: null,
      systemPrompt: chatInstructions(false, prepareAuthor(author(delta)).layout),
    }).thinkingPrefix
  const baseline = prefix({})
  assert.ok(baseline)
  assert.equal(prefix({ knowledge: { "handbook/storage": "on-demand" } }), baseline)
  for (const mode of ["off", "always"] as const)
    assert.notEqual(prefix({ knowledge: { "handbook/storage": mode } }), baseline)
  assert.notEqual(prefix({ userAdditions: "Another voice" }), baseline)
})

it("reads what an old turn ran with, while settings and patches take none of what moved to the role", () => {
  const strict = { onExcessProperty: "error" } as const
  const old = { externalMcp: ["notes"], autoApply: true }
  for (const retired of [{ externalMcp: ["notes"] }, { autoApply: true }, { agentPrompt: "local" }]) {
    assert.throws(() => Schema.decodeUnknownSync(ChatSettings, strict)(retired))
    assert.throws(() => Schema.decodeUnknownSync(ChatSettingsPatch, strict)(retired))
  }
  const read = Schema.decodeUnknownSync(ChatRunSnapshot, strict)({ ...run, ...old })
  assert.deepEqual([read.externalMcp, read.autoApply], [old.externalMcp, true])
  const model = { provider: run.provider, model: run.model }
  assert.deepEqual(
    applyChatSettingsPatch(
      { mode: "agent" },
      { model, window: { ceiling: 8000 }, effort: "high", sampling: { temperature: 0 }, systemPrompt: "play" },
    ),
    { mode: "agent", model, window: { ceiling: 8000 } },
  )
})
