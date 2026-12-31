// Shared retired-window projection primitives (retired-window.ts), Chat stride decoupling & oversized-turn safety,
// and wide-window NARRATE_BUDGET / STAGE_BUDGET headroom.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { inputGuard } from "../src/agent-core/budget.ts"
import {
  APP_DEFAULT_RECENT_TOKENS,
  boundStepInput,
  CHAT_WINDOW_STRIDE_TOKENS,
  CHRONICLE_BUDGET_TOKENS,
  OBSERVATION_BUDGET_TOKENS,
  STORY_WINDOW_STRIDE_TOKENS,
  windowBudget,
} from "../src/budget.ts"
import { NARRATE_BUDGET } from "../src/capabilities/narrate.ts"
import type { ChatTurn } from "../src/chat.ts"
import { chatRequest } from "../src/chat-request.ts"
import { memoryEpoch, transcriptEpoch } from "../src/epoch.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { projectModelTranscript, resolveDeterministicWindow } from "../src/projection.ts"
import { retiredWindowRange, selectRetiredSummaries, type RetiredSummaryItem } from "../src/retired-window.ts"
import { STAGE_BUDGET } from "../src/stage-execution.ts"

const turn = (id: number, extra: Partial<Turn> = {}): Turn => ({
  id: NodeId.make(id),
  parent: id === 0 ? null : NodeId.make(id - 1),
  input: { text: `line ${id}` },
  theaters: {},
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: `reply ${id}` }],
  ...extra,
})

const id = (n: number) => NodeId.make(n)

test("retiredWindowRange identifies prior chapter even when current chapter is short and cutAfter is undefined", () => {
  const path: Turn[] = [turn(0), turn(1), turn(2), turn(3, { boundary: "chapter" }), turn(4)]
  const ep = transcriptEpoch(path)
  const budget = windowBudget({ defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
  const win = resolveDeterministicWindow(projectModelTranscript(path), budget)
  // Current chapter is tiny -> cutAfter is undefined, yet chapter 1 (#0..#2) is NOT in the active window!
  assert.equal(win.cutAfter, undefined)
  const activeWindowIds = new Set(ep.map((t) => t.id))
  const retired = retiredWindowRange(memoryEpoch(path), activeWindowIds)
  assert.deepEqual(
    retired.nodes.map((n) => n.id),
    [id(0), id(1), id(2)],
  )
  assert.equal(retired.fromNode, id(0))
  assert.equal(retired.toNode, id(2))
})

test("retiredWindowRange handles chapter opening beat, reset isolation, and reset-then-chapter", () => {
  const preChapter = [turn(0), turn(1), turn(2)]
  // Opening beat of a new chapter: activeWindowIds is empty, entire prior chapter is retired
  const onChapterOpen = retiredWindowRange(memoryEpoch(preChapter, "chapter"), new Set())
  assert.deepEqual(
    onChapterOpen.nodes.map((n) => n.id),
    [id(0), id(1), id(2)],
  )
  // Opening beat of a reset: memoryEpoch is empty, nothing leaks from the prior life
  const onResetOpen = retiredWindowRange(memoryEpoch(preChapter, "reset"), new Set())
  assert.deepEqual(onResetOpen.nodes, [])
  assert.equal(onResetOpen.fromNode, undefined)
  assert.equal(onResetOpen.toNode, undefined)

  // Reset at #2, then chapter at #4: only post-reset #2..#3 are retired when #4..#5 are active
  const multi = [turn(0), turn(1), turn(2, { boundary: "reset" }), turn(3), turn(4, { boundary: "chapter" }), turn(5)]
  const retired = retiredWindowRange(memoryEpoch(multi), new Set([id(4), id(5)]))
  assert.deepEqual(
    retired.nodes.map((n) => n.id),
    [id(2), id(3)],
  )
})

test("retiredWindowRange combines prior chapter and intra-chapter cut prefix", () => {
  const path = [turn(0), turn(1), turn(2, { boundary: "chapter" }), turn(3), turn(4), turn(5)]
  // Suppose #4..#5 remain in the active window (cutAfter = #3)
  const retired = retiredWindowRange(memoryEpoch(path), new Set([id(4), id(5)]))
  assert.deepEqual(
    retired.nodes.map((n) => n.id),
    [id(0), id(1), id(2), id(3)],
  )
})

test("selectRetiredSummaries enforces zero overlap with active window, packs newest-first, and returns chronological order", () => {
  interface Entry extends RetiredSummaryItem {
    readonly label: string
  }
  const path = [turn(0), turn(1), turn(2), turn(3), turn(4), turn(5), turn(6), turn(7)]
  // #0..#5 retired, #6..#7 active
  const retired = retiredWindowRange(path, new Set([id(6), id(7)]))
  const candidates: Entry[] = [
    { label: "empty", nodeIds: [], tokens: 10 },
    { label: "e1", nodeIds: [id(0), id(1)], tokens: 300 },
    { label: "e2", nodeIds: [id(2)], tokens: 500 },
    { label: "e3", nodeIds: [id(3), id(4)], tokens: 400 },
    // Straddles active window (#5 retired, #6 active) -> MUST be excluded!
    { label: "straddle", nodeIds: [id(5), id(6)], tokens: 200 },
    // Wholly active -> excluded
    { label: "active", nodeIds: [id(6), id(7)], tokens: 100 },
  ]

  // Budget 950 fits e3 (400) + e2 (500) = 900; e1 (300) overflows -> omittedByBudget = 1
  const picked = selectRetiredSummaries(candidates, retired, 950)
  assert.deepEqual(
    picked.items.map((x) => x.label),
    ["e2", "e3"],
  )
  assert.equal(picked.tokens, 900)
  assert.equal(picked.maxTokens, 950)
  assert.equal(picked.omittedByBudget, 1)
  assert.equal(picked.skippedIneligible, 3)
  // #0..#4 are covered by eligible items (e1..e3); #5 was only in the straddling item so it is uncovered!
  assert.equal(picked.uncoveredCount, 1)
  assert.equal(picked.uncoveredFrom, id(5))
  assert.equal(picked.uncoveredTo, id(5))
})

test("selectRetiredSummaries keeps a contiguous newest suffix without cherry-picking older tiny items over a gap", () => {
  interface Entry extends RetiredSummaryItem {
    readonly label: string
  }
  const path = [turn(0), turn(1), turn(2), turn(3)]
  const retired = retiredWindowRange(path, new Set())
  const candidates: Entry[] = [
    { label: "tiny-old", nodeIds: [id(0)], tokens: 50 },
    { label: "big-mid", nodeIds: [id(1)], tokens: 900 },
    { label: "recent", nodeIds: [id(2)], tokens: 200 },
  ]
  // Budget 300 fits "recent" (200), cannot fit "big-mid" (900) -> MUST stop, NOT cherry-pick "tiny-old"
  const picked = selectRetiredSummaries(candidates, retired, 300)
  assert.deepEqual(
    picked.items.map((x) => x.label),
    ["recent"],
  )
  assert.equal(picked.omittedByBudget, 2)
  assert.equal(picked.uncoveredCount, 1)
  assert.equal(picked.uncoveredFrom, id(3))
  assert.equal(picked.uncoveredTo, id(3))

  // Budget smaller than even the newest eligible item -> returns empty, never exceeds maxTokens
  const none = selectRetiredSummaries(candidates, retired, 100)
  assert.deepEqual(none.items, [])
  assert.equal(none.tokens, 0)
  assert.equal(none.omittedByBudget, 3)
})

test("selectRetiredSummaries excludes pre-reset candidates that are not in retired.ids", () => {
  const path = [turn(0), turn(1), turn(2, { boundary: "reset" }), turn(3), turn(4, { boundary: "chapter" }), turn(5)]
  const retired = retiredWindowRange(memoryEpoch(path), new Set([id(4), id(5)]))
  const picked = selectRetiredSummaries(
    [
      { nodeIds: [id(0), id(1)], tokens: 100 }, // pre-reset -> excluded
      { nodeIds: [id(2), id(3)], tokens: 150 }, // post-reset, retired -> kept
    ],
    retired,
    CHRONICLE_BUDGET_TOKENS,
  )
  assert.equal(picked.items.length, 1)
  assert.deepEqual(picked.items[0].nodeIds, [id(2), id(3)])
  assert.equal(picked.skippedIneligible, 1)
  assert.equal(picked.uncoveredCount, 0)
})

test("chatRequest uses decoupled 8K chat stride (clamped for small ceilings) and safely drops an oversized single ChatTurn without breaking tool pairs", () => {
  const oversized: ChatTurn = {
    id: id(0),
    parent: null,
    input: { text: "run the big check" },
    status: "generated",
    steps: [
      {
        parts: [
          {
            type: "tool-call",
            call: {
              toolCallId: "call-1",
              name: "cards.read",
              input: { card: "big" },
              status: "completed",
              output: { storage: "inline", value: "x".repeat(40_000) },
            },
          },
          { type: "text", text: "Done." },
        ],
      },
    ],
  }
  const run = {
    provider: ProviderId.make("p"),
    model: ModelId.make("m"),
    mode: "agent" as const,
    hasSystemPrompt: false,
    windowCeiling: null,
    activeTools: ["cards.read"],
  }
  // Small ceiling: chat stride clamps to floor(ceiling / 2), never uses story's 32K stride
  const tight = chatRequest({
    path: [oversized],
    run,
    input: { text: "next" },
    format: "anthropic",
    reasoningBack: false,
    ceiling: 4_000,
    readBodies: () => new Map(),
  })
  assert.equal(tight.window.budget.stride, 2_000)
  assert.equal(tight.window.cut.outside, 1)
  assert.equal(tight.window.cut.cutAfter, id(0))
  // The oversized turn is dropped whole (empty past), never split mid-tool-pair
  assert.equal(
    tight.messages.some((m) => m.role === "tool"),
    false,
  )
  // And retiredWindowRange sees the oversized turn as retired for <observations>
  const retired = retiredWindowRange([oversized], new Set())
  assert.deepEqual(
    retired.nodes.map((n) => n.id),
    [id(0)],
  )

  // Larger chat ceiling keeps CHAT_WINDOW_STRIDE_TOKENS (8_192), distinct from STORY_WINDOW_STRIDE_TOKENS (32_768)
  const roomy = chatRequest({
    path: [oversized],
    run,
    input: { text: "next" },
    format: "anthropic",
    reasoningBack: false,
    ceiling: 64_000,
    readBodies: () => new Map(),
  })
  assert.equal(roomy.window.budget.stride, CHAT_WINDOW_STRIDE_TOKENS)
  assert.notEqual(roomy.window.budget.stride, STORY_WINDOW_STRIDE_TOKENS)
  // Observation budget cap bounds retired chat observation selection without altering the transcript cut
  const obs = selectRetiredSummaries(
    [
      { nodeIds: [id(0)], tokens: OBSERVATION_BUDGET_TOKENS + 1 },
      { nodeIds: [id(0)], tokens: OBSERVATION_BUDGET_TOKENS },
    ],
    retired,
    OBSERVATION_BUDGET_TOKENS,
  )
  assert.equal(obs.items.length, 1)
  assert.equal(obs.tokens, OBSERVATION_BUDGET_TOKENS)
  assert.equal(obs.omittedByBudget, 1)
})

test("NARRATE_BUDGET and STAGE_BUDGET allow 128K-window agent step 0 without blocking, while boundStepInput respects tighter model contextWindow", async () => {
  // ~140K tokens: 128K recent transcript + 8K chronicle + standing context + tools
  const bigPrompt = [{ role: "user" as const, content: "word ".repeat(110_000) }]
  const narrateGuard = await inputGuard(NARRATE_BUDGET)
  assert.equal(narrateGuard(bigPrompt, 0), undefined, "128K+ narrate prompt must not trip step_input_tokens at step 0")
  const stageGuard = await inputGuard(STAGE_BUDGET)
  assert.equal(stageGuard(bigPrompt, 0), undefined, "large structured stage prompt must not trip step_input_tokens")

  // When a model declares a tighter contextWindow (e.g. 64K), boundStepInput clamps maxStepInputTokens to fit
  const tightGuard = await inputGuard(boundStepInput(NARRATE_BUDGET, { contextWindow: 65_536, maxOutputTokens: 8_192 }))
  assert.equal(tightGuard(bigPrompt, 0), "step_input_tokens")
})
