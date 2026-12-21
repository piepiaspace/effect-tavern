import { scrubPlayPreview } from "../src/play-preview.ts"
import { test } from "vite-plus/test"
import { ResourceId } from "@effect-tavern/runtime/src/ids.ts"
import { CardId, HatId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import assert from "node:assert/strict"
import { close } from "../src/pages.ts"
import { previewNarrate, type PreviewNarrateResult } from "@effect-tavern/runtime/src/preview.ts"
import type { SourceRef, Span } from "@effect-tavern/runtime/src/trace.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import {
  buildPreviewRequest,
  clearPromptTreeMemory,
  diagnosticText,
  toolParts,
  wrappedTexts,
  defaultMemory,
  forgetPreviewHat,
  getPromptTreeMemory,
  messageText,
  modifiedFields,
  moveCut,
  openPromptTree,
  patchPromptTreeMemory,
  previewFromPlay,
  sliceSpanText,
  snippetOf,
  spanRows,
  sourceDestination,
} from "../src/prompt-tree-state.ts"
import { activeOf, page, tabs } from "../src/tab-state.ts"
import { cards, stories } from "../src/library.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { registry } from "../src/atom.ts"

// The Hat editor's preview is the template alone, though the tab has a card and the shelf has cards (#277)
registry.set(cards, [
  { id: CardId.make("life-of-pi"), title: "Life of Pi", origin: { via: "file" } },
  { id: CardId.make("island"), title: "Island", origin: { via: "file" } },
])
registry.set(tabs, {
  list: [{ chat: null, id: 10, story: null, card: CardId.make("life-of-pi"), page: "settings", under: ["home"] }],
  active: 10,
})

const draftHat: Hat = { id: HatId.make("hat-1"), name: "Test Hat", narrate: { head: [{ role: "system", text: "Hi" }] } }
const toolCandidate: Hat = { ...draftHat, deliver: "tool" }
test("a scene replaces the opening only in its own sandbox", () => {
  const cardId = CardId.make("island")
  const scene = { state: { n: 4 }, events: ["wave"], history: [{ id: 3, prose: "A storm." }] }
  const trial = { ...defaultMemory("card", cardId), scene, fields: { "/n": 2 }, events: ["start"], greetingIndex: 1 }
  assert.deepEqual(buildPreviewRequest(trial), { facet: "card", cardId, scene })
  assert.ok(!("scene" in buildPreviewRequest({ ...trial, owner: "play" })))
  assert.equal({ ...trial, ...moveCut(trial, { cardId: CardId.make("other") }) }.scene, undefined)
})

test("opening from the settings keeps the pages under it", () => {
  openPromptTree({ owner: "hat", hatId: draftHat.id })
  assert.equal(registry.get(page), "prompt-tree")
  assert.deepEqual(activeOf(registry.get(tabs)).under, ["home", "settings"])
  const mem = getPromptTreeMemory(10)!
  assert.equal(mem.owner, "hat")
  assert.equal(mem.cardId, null)
  assert.deepEqual(buildPreviewRequest(mem), { facet: "hat", hatId: "hat-1" })
  patchPromptTreeMemory(10, { inputText: "Look at the sea" })
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), {
    facet: "hat",
    hatId: "hat-1",
    input: { text: "Look at the sea" },
  })
})

test("A sample card the author applies makes the card facet on the same hat, and survives re-previewing that hat", () => {
  patchPromptTreeMemory(10, {
    cardId: CardId.make("life-of-pi"),
    fields: { "world.seam": 3 },
    assumedReads: ["card:tiger"],
    selectedKey: "msg:0:span:1",
  })
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), {
    facet: "card",
    cardId: "life-of-pi",
    fields: { "world.seam": 3 },
    hatId: "hat-1",
    input: { text: "Look at the sea" },
    assumedReads: ["card:tiger"],
  })
  openPromptTree({ owner: "hat", hatId: draftHat.id })
  const resumed = getPromptTreeMemory(10)!
  assert.equal(resumed.cardId, "life-of-pi")
  assert.deepEqual(resumed.fields, { "world.seam": 3 })
  assert.equal(resumed.inputText, "Look at the sea")
  assert.equal(resumed.selectedKey, "msg:0:span:1")
})

test("with a story picked the sample is cut at the story's node, the template still worn", () => {
  assert.deepEqual(buildPreviewRequest(patchPromptTreeMemory(10, { mode: "story", storyId: StoryId.make(1) })), {
    facet: "story",
    storyId: 1,
    hatId: "hat-1",
    input: { text: "Look at the sea" },
    assumedReads: ["card:tiger"],
  })
})

test("no sample is the template alone again", () => {
  assert.equal(buildPreviewRequest(patchPromptTreeMemory(10, { cardId: null })).facet, "hat")
  patchPromptTreeMemory(10, { cardId: CardId.make("life-of-pi"), mode: "sandbox", storyId: undefined })
})

test("another template starts clean", () => {
  openPromptTree({ owner: "hat", hatId: HatId.make("hat-2") })
  assert.equal(getPromptTreeMemory(10)!.cardId, null)
  assert.deepEqual(getPromptTreeMemory(10)!.fields, {})
  assert.equal(getPromptTreeMemory(10)!.inputText, "")
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), { facet: "hat", hatId: "hat-2" })
})

test("The Workshop's state stays the Workshop's: its fields reach no Hat preview, and a Hat preview none of its own", () => {
  openPromptTree({ owner: "card", cardId: CardId.make("life-of-pi") })
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), { facet: "card", cardId: "life-of-pi" })
  patchPromptTreeMemory(10, { fields: { "world.seam": 5 }, events: ["试探:对质"], greetingIndex: null })
  openPromptTree({ owner: "card", cardId: CardId.make("life-of-pi") })
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), {
    facet: "card",
    cardId: "life-of-pi",
    greetingIndex: null,
    fields: { "world.seam": 5 },
    events: ["试探:对质"],
  })
  openPromptTree({ owner: "hat", hatId: draftHat.id })
  assert.deepEqual(getPromptTreeMemory(10)!.fields, {})
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), { facet: "hat", hatId: "hat-1" })
  patchPromptTreeMemory(10, { cardId: CardId.make("island"), fields: { "world.seam": 1 } })
  openPromptTree({ owner: "card", cardId: CardId.make("island") })
  assert.equal(getPromptTreeMemory(10)!.owner, "card")
  assert.deepEqual(getPromptTreeMemory(10)!.fields, {})
  assert.equal(getPromptTreeMemory(10)!.hatId, undefined)
  openPromptTree({ owner: "card", cardId: CardId.make("life-of-pi") })
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), { facet: "card", cardId: "life-of-pi" })
})

// A move of the cut drops the trial picks named against where it was (#219): another story, mode or sample card, or
// before the story's first turn. A step to another node, or any other edit, keeps them.
test("A move of the cut drops the trial picks named against where it was (#219): another story", () => {
  const picked = {
    ...defaultMemory("card", CardId.make("island")),
    mode: "story" as const,
    storyId: StoryId.make(1),
    nodeId: NodeId.make(4),
    assumedReads: ["card:vault"],
    inputInvoke: [ResourceId.make("card:map")],
    inputNote: "Slow down",
  }
  const cleared = { assumedReads: [], inputInvoke: [] }
  assert.deepEqual(moveCut(picked, { mode: "story", storyId: StoryId.make(2), nodeId: undefined }), {
    mode: "story",
    storyId: 2,
    nodeId: undefined,
    ...cleared,
  })
  assert.deepEqual(moveCut(picked, { mode: "sandbox" }), { mode: "sandbox", ...cleared })
  assert.deepEqual(moveCut(picked, { cardId: CardId.make("life-of-pi") }), { cardId: "life-of-pi", ...cleared })
  assert.deepEqual(moveCut(picked, { nodeId: null }), { nodeId: null, ...cleared })
  assert.deepEqual(moveCut(picked, { nodeId: NodeId.make(2) }), { nodeId: 2 })
  assert.deepEqual(moveCut({ ...picked, nodeId: null }, { nodeId: null }), { nodeId: null })
  assert.deepEqual(moveCut(picked, { mode: "story", storyId: StoryId.make(1) }), { mode: "story", storyId: 1 })
  assert.deepEqual(moveCut(picked, { inputText: "Go" }), { inputText: "Go" })
  // the note is the input's at any node: it is sent in story mode, where the page shows it too
  assert.deepEqual(buildPreviewRequest(picked).input, { text: "", note: "Slow down", invoke: ["card:map"] })
})

test("Reset reads the page's own fields: on once one is set off its opening value, off once none is", () => {
  const views = [
    { path: "score", initial: 0 },
    { path: "mood", initial: "calm" },
  ]
  assert.equal(modifiedFields({}, views), 0)
  assert.equal(modifiedFields({ score: 2 }, views), 1)
  assert.equal(modifiedFields({ score: 0, mood: "calm" }, views), 0)
  assert.equal(modifiedFields({ score: 1, mood: "tense", gone: 3 }, views), 2)
})

// No second Prompt Tree on the stack (#219): an entrance over a Prompt Tree on the same subject goes back to it as it
// was left; the page it came from stays under it, so a jump back from the preview finds it again
test("No second Prompt Tree on the stack (#219)", () => {
  const strip = registry.get(tabs)
  registry.set(tabs, {
    list: [
      {
        chat: null,
        id: 11,
        story: null,
        card: CardId.make("island"),
        page: "manuscript",
        under: ["home", "prompt-tree"],
      },
    ],
    active: 11,
  })
  patchPromptTreeMemory(11, {
    ...defaultMemory("hat", CardId.make("island")),
    hatId: HatId.make("hat-1"),
    inputText: "Hello",
  })
  openPromptTree({ owner: "card", cardId: CardId.make("island") })
  assert.equal(registry.get(page), "prompt-tree")
  assert.deepEqual(activeOf(registry.get(tabs)).under, ["home", "manuscript"])
  assert.equal(getPromptTreeMemory(11)!.owner, "hat")
  assert.equal(getPromptTreeMemory(11)!.inputText, "Hello")
  // another card's entrance over it is a Prompt Tree of its own
  registry.set(tabs, {
    list: [
      {
        chat: null,
        id: 11,
        story: null,
        card: CardId.make("life-of-pi"),
        page: "manuscript",
        under: ["home", "prompt-tree"],
      },
    ],
    active: 11,
  })
  openPromptTree({ owner: "card", cardId: CardId.make("life-of-pi") })
  assert.deepEqual(activeOf(registry.get(tabs)).under, ["home", "prompt-tree", "manuscript"])
  assert.equal(getPromptTreeMemory(11)!.cardId, "life-of-pi")
  close() // the second card's editor
  close() // the first template's preview
  assert.equal(registry.get(page), "prompt-tree")
  assert.equal(getPromptTreeMemory(11)!.hatId, "hat-1")
  assert.equal(getPromptTreeMemory(11)!.inputText, "Hello")
  clearPromptTreeMemory(11)
  registry.set(tabs, strip)
})

test("Source destination mapping & disabled reasons", () => {
  // 4. Source destination mapping & disabled reasons
  assert.deepEqual(sourceDestination({ kind: "harness", builtIn: true }), {
    ok: false,
    reason: "builtIn",
  })
  assert.deepEqual(sourceDestination({ kind: "runtime" }), {
    ok: false,
    reason: "runtime",
  })
  assert.deepEqual(sourceDestination({ kind: "card", cardId: CardId.make("life-of-pi") }), {
    ok: true,
    target: { kind: "workshop", cardId: "life-of-pi", tab: "card" },
  })
  assert.deepEqual(sourceDestination({ kind: "card" }), { ok: false, reason: "builtIn" })
  for (const [path, tab, itemId] of [
    ["entries.intro", "prompts", "intro"],
    ["entries.my.intro.sections.dawn", "prompts", "my.intro"],
    ["theaters.inner", "products", "inner"],
    ["theaters.inner.alt", "products", "inner.alt"],
    ["entries", "prompts", undefined],
    ["lexicon.grin", "lexicon", "grin"],
  ] as const) {
    assert.deepEqual(sourceDestination({ kind: "pack", packId: "style", path, sectionId: "dawn" }), {
      ok: true,
      target: { kind: "pack", packId: "style", location: { tab, ...(itemId && { itemId }) } },
    })
  }
  assert.equal(sourceDestination({ kind: "pack", packId: "gone" }, { hasPack: () => false }).ok, false)
  for (const [path, tab] of [
    ["persona.text", "card"],
    ["lore.city", "prompts"],
    ["fiction.world", "prompts"],
  ]) {
    assert.deepEqual(sourceDestination({ kind: "card", cardId: CardId.make("island"), path }), {
      ok: true,
      target: { kind: "workshop", cardId: "island", tab },
    })
  }
  assert.equal(sourceDestination({ kind: "local", path: "names.place" }).ok, false)
  assert.deepEqual(sourceDestination({ kind: "hat", hatId: "hat-1" }), {
    ok: true,
    target: { kind: "hat", hatId: "hat-1" },
  })
  assert.deepEqual(sourceDestination({ kind: "story", nodeId: NodeId.make(5) }, { hasNode: (id) => id === 5 }), {
    ok: true,
    target: { kind: "inspect", nodeId: 5 },
  })
  assert.equal(sliceSpanText(sample, { start: 2, end: 4 }), "🌊")
  assert.equal(sliceSpanText(sample, { start: -2, end: 2 }), "你好")
})

// 5. UTF-16 span slicing
const sample = "你好🌊Hello"

test("Play opens on the story it names, at its head unless a node is named", () => {
  // Play opens on the story it names, at its head unless a node is named; its memory is the same card and story's alone
  registry.set(tabs, {
    active: 10,
    list: [{ ...activeOf(registry.get(tabs)), page: "writing", under: ["reader"], story: StoryId.make(7) }],
  })
  registry.set(stories, {
    current: StoryId.make(7),
    stories: [{ id: StoryId.make(7), card: CardId.make("life-of-pi") } as StoryRow],
  })
  openPromptTree({ owner: "play", cardId: CardId.make("life-of-pi"), storyId: StoryId.make(7) })
  assert.equal(getPromptTreeMemory(10)!.owner, "play")
  assert.deepEqual(getPromptTreeMemory(10)!.fields, {})
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), { facet: "story", storyId: 7 })
  patchPromptTreeMemory(10, { assumedReads: ["card:tiger"] })
  openPromptTree({ owner: "play", cardId: CardId.make("life-of-pi"), storyId: StoryId.make(8) })
  assert.deepEqual(getPromptTreeMemory(10)!.assumedReads, [])
})

test("the Timeline names an older node; the side panel afterwards opens on the head", () => {
  previewFromPlay({ nodeId: NodeId.make(42) })
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), { facet: "story", storyId: 7, nodeId: 42 })
  patchPromptTreeMemory(10, { inputText: "Row on" })
  openPromptTree({ owner: "play", cardId: CardId.make("life-of-pi"), storyId: StoryId.make(7) })
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), {
    facet: "story",
    storyId: 7,
    input: { text: "Row on" },
  })
})

test("Writing previews the open story's head by naming no node", () => {
  previewFromPlay({ nodeId: NodeId.make(3) })
  previewFromPlay({ cardId: CardId.make("life-of-pi") })
  assert.equal(getPromptTreeMemory(10)!.nodeId, undefined)
  assert.equal(buildPreviewRequest(getPromptTreeMemory(10)!).facet, "story")
})

test("a card with no open story is its default opening, for the player's eyes", () => {
  previewFromPlay({ cardId: CardId.make("another-card") })
  assert.equal(getPromptTreeMemory(10)!.owner, "play")
  assert.deepEqual(buildPreviewRequest(getPromptTreeMemory(10)!), { facet: "card", cardId: "another-card" })
})

test("Returning to a preview after deleting its Hat uses the route's current Hat on every affected tab", () => {
  patchPromptTreeMemory(10, { hatId: draftHat.id })
  patchPromptTreeMemory(11, { hatId: draftHat.id })
  patchPromptTreeMemory(12, { hatId: HatId.make("other") })
  forgetPreviewHat(draftHat.id)
  assert.equal("hatId" in buildPreviewRequest(getPromptTreeMemory(10)!), false)
  assert.equal(getPromptTreeMemory(11)!.hatId, undefined)
  assert.equal(getPromptTreeMemory(12)!.hatId, "other")
  clearPromptTreeMemory(11)
  clearPromptTreeMemory(12)
  clearPromptTreeMemory(10)
  assert.equal(getPromptTreeMemory(10), undefined)
  const gated: Span = { ...fixed, source: { kind: "card", entryId: "gated" } }
  const beforeKeys = spanRows([fixed, fixed]).map((row) => row.key)
  const afterKeys = spanRows([gated, { ...fixed, start: 5, end: 9 }, fixed]).map((row) => row.key)
  assert.deepEqual(beforeKeys, afterKeys.slice(1))
  assert.notEqual(beforeKeys[0], beforeKeys[1])
  const preview = previewNarrate({
    facet: "card",
    card: {
      id: CardId.make("sandbox"),
      fiction: [],
      greetings: [],
      guard: [],
      lore: [],
    },
    connection: { prefill: false, reasoningBack: false },
    rows: {},
  })
  const outline = { ...asCard(preview), traces: [{ ...preview.traces[0], spans: [fixed, gated] }] }
  assert.equal(snippetOf("  abc  \n ", 3), "abc")
  assert.equal(snippetOf("  abc  \n d", 3), "ab…")
  assert.equal(snippetOf("a\u00a0\n b"), "a b")
  const secretSpan: Span = {
    ...gated,
    source: {
      ...gated.source,
      whenText: "secret >= 1",
      whenDetails: [{ path: "secret", label: "secret", expr: "secret >= 1", passed: true, actual: 1 }],
    },
  }
  const withHidden = {
    ...outline,
    opening: { ...outline.opening, state: { secret: 1 } },
    fields: [
      { path: "secret", label: "secret", type: "integer" as const, initial: 0, value: 1, hidden: true, start: false },
    ],
    traces: [{ ...outline.traces[0], spans: [fixed, secretSpan] }],
  }
  const scrubbed = scrubPlayPreview(withHidden)
  assert.equal(asCard(scrubbed).opening.state, undefined)
  assert.equal(withHidden.opening.state.secret, 1)
  assert.deepEqual(scrubbed.traces[0].spans[0], fixed)
  assert.equal(scrubbed.traces[0].spans[1].source.whenText, undefined)
  assert.equal(scrubbed.traces[0].spans[1].source.whenDetails, undefined)
  // Explicit `fields.<name>` condition paths also match hidden fields and strip spans + filter omitted items.
  const explicitFieldSpan: Span = {
    ...gated,
    source: {
      ...gated.source,
      when: { path: "fields.裂隙", op: "gte", value: 1 },
      whenText: "fields.裂隙 >= 1",
      whenResult: true,
      whenDetails: [{ path: "fields.裂隙", label: "裂隙", expr: "fields.裂隙 >= 1", passed: true, actual: 1 }],
    },
  }
  const scrubbedExplicit = scrubPlayPreview({
    ...outline,
    fields: [
      { path: "裂隙", label: "裂隙", type: "integer" as const, initial: 0, value: 1, hidden: true, start: false },
      { path: "公开", label: "公开", type: "integer" as const, initial: 0, value: 0, hidden: false, start: false },
    ],
    traces: [{ ...outline.traces[0], spans: [fixed, explicitFieldSpan] }],
    omitted: [explicitOmitted, publicOmitted],
  })
  assert.equal(scrubbedExplicit.traces[0].spans[1].source.when, undefined)
  assert.equal(scrubbedExplicit.traces[0].spans[1].source.whenText, undefined)
  assert.equal(scrubbedExplicit.traces[0].spans[1].source.whenResult, undefined)
  assert.equal(scrubbedExplicit.traces[0].spans[1].source.whenDetails, undefined)
  assert.deepEqual(scrubbedExplicit.omitted, [publicOmitted])
  const pointerSecret = scrubPlayPreview({
    ...outline,
    fields: [
      { path: "/a~1b", label: "secret", type: "integer" as const, initial: 0, value: 1, hidden: true, start: false },
    ],
    traces: [
      {
        ...outline.traces[0],
        spans: [
          {
            ...gated,
            source: {
              ...gated.source,
              whenDetails: [{ path: "state.a/b", label: "secret", expr: "state.a/b > 0", passed: true, actual: 1 }],
            },
          },
        ],
      },
    ],
  })
  assert.equal(pointerSecret.traces[0].spans[0].source.whenDetails, undefined)
  const toolDiagPreview = previewNarrate({
    facet: "card",
    card: {
      id: CardId.make("sandbox"),
      fiction: [],
      greetings: [],
      guard: [],
      lore: [],
    },
    hat: toolCandidate,
    connection: { prefill: false, reasoningBack: false, tools: false },
    rows: {},
  })
  const agent = previewNarrate({
    facet: "card",
    card: { id: CardId.make("agent"), fiction: [], greetings: [], guard: [], lore: [], pipeline: { narrate: "agent" } },
    hat: toolCandidate,
    connection: { prefill: false, reasoningBack: false, tools: false, hatId: toolCandidate.id, deliver: "tool" },
    rows: {},
  })
  assert.equal(agent.connection.execution, "agent")
  assert.equal(agent.connection.deliver, undefined)
  assert.equal(agent.connection.hatId, undefined)
  assert.equal(agent.connection.toolChoice, undefined)
  assert.deepEqual(
    agent.diagnostics.filter((d) => d.level === "error").map((d) => d.code),
    ["agent_needs_tools"],
  )
  assert.equal(toolDiagPreview.connection.deliver, "tool")
  assert.equal(
    toolDiagPreview.diagnostics.some((d) => d.code === "deliver_needs_tools"),
    true,
  )
})

// A changing field can insert a span ahead of a selected source, including repeated uses of the same source.
const fixed: Span = { kind: "fiction", start: 0, end: 4, source: { kind: "card", entryId: "fixed" } }

const asCard = (r: PreviewNarrateResult) => {
  if (r.facet !== "card") throw Error(`expected the card facet, got ${r.facet}`)
  return r
}

const explicitOmitted = {
  category: "fiction" as const,
  id: "rift-secret",
  reason: "when_false" as const,
  source: {
    kind: "card" as const,
    entryId: "rift-secret",
    when: { path: "fields.裂隙", op: "gte", value: 3 },
    whenText: "fields.裂隙 >= 3",
    whenResult: false,
    whenDetails: [{ path: "fields.裂隙", label: "裂隙", expr: "fields.裂隙 >= 3", passed: false, actual: 1 }],
  },
}

const publicOmitted = {
  category: "fiction" as const,
  id: "open-gate",
  reason: "when_false" as const,
  source: {
    kind: "card" as const,
    entryId: "open-gate",
    whenText: "fields.公开 >= 2",
    whenResult: false,
    whenDetails: [{ path: "fields.公开", label: "公开", expr: "fields.公开 >= 2", passed: false, actual: 0 }],
  },
}

test('Structured Hat slots (`lead`, `head`, `turn`, `tail`), `role: "tool"` handshake, and `assistant` reasoning', () => {
  assert.equal(messageText({ role: "assistant", content: [{ type: "reasoning", text: "Silent plan" }] }), "Silent plan")
  assert.equal(
    messageText({
      role: "assistant",
      content: [
        { type: "reasoning", text: "Plan" },
        { type: "text", text: "Scene" },
      ],
    }),
    "Plan\n\nScene",
  )
  assert.equal(
    messageText({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "read_file", input: { path: "lore.md" } }],
    }),
    'read_file({"path":"lore.md"})',
  )
  assert.equal(
    messageText({
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c1", toolName: "read_file", output: { type: "text", value: "OK" } },
      ],
    }),
    "OK",
  )
  assert.equal(
    messageText({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "c1", toolName: "ack", output: { type: "text", value: "" } }],
    }),
    "ack()",
  )
  const structuredHat: Hat = {
    id: HatId.make("hat-structured"),
    name: "Structured Shell",
    narrate: {
      lead: [{ role: "system", text: "Lead preamble" }],
      head: [{ role: "tool", toolName: "read_file", toolInput: '{"path":"world.md"}', text: "World loaded" }],
      turn: [{ role: "system", text: "Before input" }],
      tail: [{ role: "assistant", text: "", reasoning: "Think before speaking" }],
    },
  }
  const structuredPreview = previewNarrate({
    facet: "card",
    card: {
      id: CardId.make("sandbox"),
      fiction: [],
      greetings: [],
      guard: [],
      lore: [],
    },
    input: { text: "Open the book." },
    hat: structuredHat,
    connection: { prefill: true, reasoningBack: true, tools: false },
    rows: {},
  })
  assert.equal(
    structuredPreview.diagnostics.some((d) => d.code === "hat_needs_tools"),
    true,
  )
  assert.deepEqual(
    structuredPreview.traces.map((tr) => [tr.subzone, tr.role]),
    [
      ["hat-lead", "system"],
      ["hat-head", "assistant"],
      ["hat-head", "tool"],
      ["hat-turn", "system"],
      ["input", "user"],
      ["hat-tail", "assistant"],
    ],
  )
  for (const tr of structuredPreview.traces) {
    const rendered = messageText(structuredPreview.messages[tr.index])
    assert.ok(rendered.length > 0, `expected non-empty rendered messageText for trace #${tr.index} (${tr.subzone})`)
  }
  const leadSrc = structuredPreview.traces[0]?.source
  const turnSrc = structuredPreview.traces[3]?.source
  assert.deepEqual(leadSrc && sourceDestination(leadSrc), {
    ok: true,
    target: { kind: "hat", hatId: "hat-structured" },
  })
  assert.deepEqual(turnSrc && sourceDestination(turnSrc), {
    ok: true,
    target: { kind: "hat", hatId: "hat-structured" },
  })
})

test("The delivery tool and the wrap (#220, #221): the preview as the outline draws it", () => {
  // The delivery tool and the wrap (#220, #221): the preview as the outline draws it. Unwrapped tool delivery shows the
  // tool in force with its sources; under the wrap the description holds the context, cut by `toolParts`, and the
  // wrapped messages are the description's own sections (`wrappedTexts`), in order, with no breakpoint anywhere
  const sandboxCard = {
    id: CardId.make("sandbox"),
    fiction: [{ id: "shore", text: "The shore at dawn." }],
    greetings: [],
    guard: [],
    lore: [],
  }
  const toolOnly = previewNarrate({
    facet: "card",
    card: sandboxCard,
    hat: {
      id: HatId.make("hat-tool"),
      name: "Tool",
      deliver: "tool",
      toolChoice: "auto",
      tool: { name: "actual_content" },
    },
    connection: { prefill: false, reasoningBack: false, tools: true },
    rows: {},
  })
  const plainTool = toolOnly.connection.tool!
  assert.equal(plainTool.name, "actual_content")
  assert.equal(plainTool.sources.name.kind, "hat")
  assert.equal(plainTool.sources.description.kind, "harness") // the built-in default applies, and links nowhere
  assert.deepEqual(sourceDestination(plainTool.sources.description), { ok: false, reason: "builtIn" })
  assert.equal(toolOnly.wrap, undefined)
  assert.deepEqual(toolParts(plainTool), {
    name: "actual_content",
    param: plainTool.param,
    description: plainTool.description,
    before: plainTool.description,
    context: "",
    after: "",
  })
  const wrapping: Hat = {
    id: HatId.make("hat-wave"),
    name: "Wave",
    deliver: "tool",
    toolChoice: "force",
    wrap: true,
    tool: { description: "Story so far:\n{{context}}\nCall {{tool}} once." },
    narrate: {
      lead: [{ role: "system", text: "Outer shell" }],
      head: [{ role: "system", text: "Inside the tool" }],
      tail: [{ role: "user", text: "Go on." }],
    },
  }
  const wrapped = previewNarrate({
    facet: "card",
    card: sandboxCard,
    hat: wrapping,
    connection: { prefill: false, reasoningBack: false, tools: true },
    rows: {},
  })
  assert.equal(wrapped.connection.wrap, true)
  const wrapTool = wrapped.connection.tool!
  const wrap = wrapped.wrap!
  // the outer zone: the hat's lead and tail alone, and no cache breakpoint
  assert.deepEqual(
    wrapped.traces.map((tr) => tr.subzone),
    ["hat-lead", "hat-tail"],
  )
  assert.equal(
    wrapped.traces.concat(wrap.traces).some((tr) => tr.breakpoint),
    false,
  )
  // the tool zone: the description's wording around the context, and the context's messages as sent
  const parts = toolParts(wrapTool, wrap)
  assert.equal(parts.before, "Story so far:\n")
  assert.equal(parts.after, "\nCall narrative once.")
  assert.equal(parts.before + parts.context + parts.after, wrapTool.description)
  const inner = wrappedTexts(wrapTool.description, wrap)
  assert.equal(inner.length, wrap.sections.length)
  assert.ok(inner.length > 1)
  assert.deepEqual(
    inner.map((w) => w.text),
    wrap.messages.map((m) => messageText(m)),
  )
  assert.ok(inner.some((w) => w.trace.subzone === "hat-head" && w.text === "Inside the tool"))
  assert.ok(inner.some((w) => w.text.includes("The shore at dawn.")))
  // a span of a wrapped trace is relative to its section's body: it slices the right words from the section's text
  for (const w of inner)
    for (const sp of w.trace.spans) assert.equal(sliceSpanText(w.text, sp).length, Math.max(0, sp.end - sp.start))
  // a diagnostic with no words of ours shows the runtime's message
  assert.equal(diagnosticText({ level: "warn", code: "layer_dropped", message: "raw" }), "raw")
  const scrubbedWrap = scrubPlayPreview({
    ...asCard(wrapped),
    fields: [{ path: "fields.secret", hidden: true } as never],
    wrap: { ...wrap, traces: [{ ...wrap.traces[0], source: hiddenWhen }] },
  })
  assert.equal(scrubbedWrap.wrap?.traces[0]?.source?.whenText, undefined)
})

// entered from play: the wrapped traces lose a hidden field's condition as the outer ones do
const hiddenWhen = {
  kind: "card",
  whenText: "secret",
  whenDetails: [{ expr: "secret", path: "fields.secret", passed: true }],
} as unknown as SourceRef

test("the template alone has no card's fields or resources, and passes through as it came", () => {
  const hatOnly = previewNarrate({ facet: "hat", hat: draftHat, connection: { prefill: false, reasoningBack: false } })
  assert.equal(hatOnly.facet, "hat")
  assert.equal("card" in hatOnly, false)
  assert.equal(scrubPlayPreview(hatOnly), hatOnly)
})

test("card preview requests preserve JSON state values", () => {
  openPromptTree({ owner: "card", cardId: CardId.make("life-of-pi") })
  patchPromptTreeMemory(10, {
    fields: { "/count": 2, "/enabled": false, "/optional": null, "/nested": { label: "kept" } },
  })
  const request = buildPreviewRequest(getPromptTreeMemory(10)!)
  assert.deepEqual(request.facet === "card" ? request.fields : undefined, {
    "/count": 2,
    "/enabled": false,
    "/optional": null,
    "/nested": { label: "kept" },
  })
})
