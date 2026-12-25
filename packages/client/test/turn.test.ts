import { test } from "vite-plus/test"
import { NodeId, ProductId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { makeCardView, timelineNode as node, token } from "./fixtures.ts"
import { composition, emptyDraft, updateComposition, cancelRevise, revise, revising } from "../src/composition.ts"
import { apply, dismiss, updateTimeline } from "../src/story-events.ts"
import { card } from "../src/card-view.ts"
import { draft, draftText, error, log, stage, working, type Wire } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { stories } from "../src/library.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
// The turn in flight (src/turn.ts) on a scripted wire: an act lands; a stop the server withdraws puts the line back in
// its box, one it halts waits on the same stream for the stopped node (or record's error, the line back); a failed
// revision keeps the revision and gives the line back; a story switch drops the stream without withdrawing; a demand
// holds the composer with no draft; an attach draws the turn as it stands and plays on to its node or its failure.
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { WireCommand as SessionCommand } from "@effect-tavern/runtime/src/session-command.ts"
import assert from "node:assert/strict"
import { createTurn, opening } from "../src/turn.ts"
import type { Ends } from "../src/wire.ts"

let frames: (() => void)[] = []
;(globalThis as any).requestAnimationFrame = (f: () => void) => frames.push(f)
;(globalThis as any).cancelAnimationFrame = () => void (frames = [])
let clock = 0
Object.defineProperty(performance, "now", { value: () => clock })
const tick = () => {
  clock += 16
  const fs = frames
  frames = []
  fs.forEach((f) => f())
}
const playOut = () => {
  for (let n = 0; frames.length && n < 400; n++) tick()
}
const delta = (text: string): Wire => ({ kind: "delta", part: { type: "text-delta", id: "0", text } })

// the scripted wire: each send or attach is a stream the test feeds; an aborted one applies nothing more. A failure
// the server sends ends its stream failed, as wire.ts `listen` ends it. A stop answers what the server would decide
// (`stopping`).
type Stream = { action?: SessionCommand; ends?: Ends; aborted: boolean; emit: (...es: Wire[]) => void }
const streams: Stream[] = []
const last = () => streams.at(-1)!
const open = (action?: SessionCommand, ends?: Ends) => {
  const s: Stream = {
    action,
    ends,
    aborted: false,
    emit: (...es) =>
      es.forEach((e) => {
        if (s.aborted) return
        apply(e)
        if (e.kind === "error") ends?.fail?.(e.message, e.code)
      }),
  }
  streams.push(s)
  if (action) ends?.run?.(RunId.make(`run-${streams.length}`)) // the run's id, its server's first event
  return () => void (s.aborted = true)
}
let stopping: "withdrawn" | "halted" | null = null
let stops = 0
const notices: string[] = []
const infos: string[] = []
const turn = createTurn({
  send: open,
  attach: () => open(),
  stop: async () => (stops++, stopping),
  notifyError: (msg) => void notices.push(msg),
  notifyInfo: (msg) => void infos.push(msg),
})

registry.set(card, makeCardView())
registry.set(log, L.of({ nodes: [node(0, null, "root")], head: NodeId.make(0) }))

// (a) act → lookup → narrate → deltas → the node lands: nothing in flight, nothing left over
test("a turn streams its draft and lands its node", () => {
  updateComposition({ text: "hi", note: "", noteOpen: false })
  turn.act()
  assert.deepEqual(last().action, { kind: "advance", input: { text: "hi" } })
  assert.equal(registry.get(draft)?.parent, 0)
  last().emit({ kind: "stage", phase: "lookup" }, { kind: "stage", phase: "narrate" }, delta("hel"), delta("lo"))
  last().emit({ kind: "change", revision: "r.1", node: node(1, 0, "hello", "hi"), head: NodeId.make(1) })
  playOut()
  assert.deepEqual(
    [registry.get(draft), registry.get(revising), registry.get(error), registry.get(stage)],
    [null, null, null, null],
  )
  assert.equal(registry.get(log).head, 1)
})

test("(b) the server withdraws the stop (before the first character): the line and its note back in their boxes", async () => {
  // (b) the server withdraws the stop (before the first character): the line and its note back in their boxes, the
  // stream closed so nothing late lands; idle, a stop asks nothing
  await turn.stop()
  assert.equal(stops, 0)
  updateComposition({ text: "line", note: "note", noteOpen: true })
  turn.act()
  updateComposition({ text: "", note: "", noteOpen: false }) // the composer clears after the send
  registry.set(stories, {
    current: StoryId.make(1),
    stories: [{ id: StoryId.make(1), busy: null } as unknown as StoryRow],
  })
  last().emit({ kind: "stage", phase: "narrate" })
  assert.equal(registry.get(stories)?.stories[0]?.busy, "narrate") // the row says so before any listing
  stopping = "withdrawn"
  await turn.stop()
  assert.ok(last().aborted)
  assert.equal(registry.get(stories)?.stories[0]?.busy, null) // withdrawn: no node comes to end it, the row is told
  assert.deepEqual(registry.get(composition), { ...emptyDraft(), text: "line", note: "note", noteOpen: true })
  assert.deepEqual([registry.get(draft), registry.get(stage)], [null, null])
})

test("(c) the server halts it (after a character): nothing runs after it, the stopped node lands on the same stream", async () => {
  updateComposition({ text: "", note: "", noteOpen: false })
  updateComposition({ text: "go", note: "", noteOpen: false })
  turn.act()
  last().emit({ kind: "stage", phase: "narrate" }, delta("abc"))
  playOut()
  const was = registry.get(log).nodes.size
  stopping = "halted"
  await turn.stop()
  assert.deepEqual([registry.get(stage), last().aborted], ["narrate", false])
  last().emit({ kind: "change", revision: "r.1", node: node(was, 1, "abc", "go"), head: NodeId.make(was) })
  playOut()
  assert.equal(registry.get(log).nodes.size, was + 1)
  assert.deepEqual([registry.get(draft), registry.get(stage), registry.get(error)], [null, null, null])
})

test("(d) the run fails after the halt (its prose not saved): the error comes down the stream and the line comes back", async () => {
  updateComposition({ text: "lost", note: "", noteOpen: false })
  turn.act()
  last().emit({ kind: "stage", phase: "narrate" }, delta("abc"))
  playOut()
  await turn.stop()
  last().emit({ kind: "error", message: "disk full" })
  assert.equal(registry.get(error)?.message, "disk full")
  assert.equal(registry.get(composition).text, "lost")
  dismiss()
  updateComposition({ text: "", note: "", noteOpen: false })
})

test("(e) a revision that fails: the revision stays, the revised line is back in the box", () => {
  updateComposition({ text: "typed", note: "", noteOpen: false })
  revise(L.get(registry.get(log), NodeId.make(1)), "text")
  assert.equal(registry.get(composition).text, "hi")
  updateComposition({ text: "hi again", note: "", noteOpen: false })
  turn.act()
  updateComposition({ text: "", note: "", noteOpen: false })
  assert.deepEqual(last().action, { kind: "advance", parent: 0, input: { text: "hi again" } }) // beside the old one
  last().emit({ kind: "error", message: "boom" })
  assert.equal(registry.get(revising)?.node, 1)
  assert.equal(registry.get(composition).text, "hi again")
  dismiss()
  cancelRevise()
  assert.equal(registry.get(composition).text, "typed") // the displaced draft back
  updateComposition({ text: "", note: "", noteOpen: false })
})

test("(e2) a swipe and a checkout beside an unsent revision leave it be, off the line too; its turn deleted, the draft is back", () => {
  const was = registry.get(log)
  updateComposition({ text: "typed", note: "", noteOpen: false })
  revise(L.get(was, NodeId.make(1)), "text")
  updateComposition({ text: "half revised" })
  const kept = () => [registry.get(revising)?.node, registry.get(composition).text]
  turn.swipe(NodeId.make(1))
  last().emit({ kind: "change", revision: "r.1", node: node(90, 0, "other", "hi"), head: NodeId.make(90) })
  assert.deepEqual(kept(), [1, "half revised"])
  turn.checkout(NodeId.make(0))
  last().emit({ kind: "change", revision: "r.1", head: NodeId.make(0) })
  assert.deepEqual(kept(), [1, "half revised"])
  turn.act()
  assert.deepEqual([registry.get(revising), registry.get(composition).text], [null, ""]) // gone with the request
  const pending = { ...node(91, 0, "", "half revised"), proseStatus: "pending" as const }
  last().emit({ kind: "change", revision: "r.1", node: pending, head: pending.id })
  assert.equal(registry.get(composition).text, "typed") // it has its node
  last().emit({ kind: "change", revision: "r.1", node: node(91, 0, "p", "half revised"), head: pending.id })
  revise(L.get(registry.get(log), pending.id), "text")
  updateTimeline({ dropped: [pending.id], head: NodeId.make(1) })
  assert.deepEqual([registry.get(revising), registry.get(composition).text], [null, "typed"])
  registry.set(log, was)
  updateComposition({ text: "", note: "", noteOpen: false })
})

test("(e3) polish says it changed nothing by the take the turn is left on", () => {
  const was = registry.get(log)
  const at = NodeId.make(1)
  const polish = (take: "original" | "polished" | undefined) => {
    infos.length = 0
    turn.runStage(at, "polish")
    last().emit({
      kind: "change",
      revision: "r.1",
      node: { ...node(1, 0, "same", "hi"), ...(take && { take }) },
      head: at,
    })
    last().ends?.done?.()
    return infos.length
  }
  assert.deepEqual([polish("polished"), polish("polished"), polish("original"), polish(undefined)], [0, 0, 1, 1])
  registry.set(log, was)
})

test("(f) another story while streaming: the stream is closed, the draft gone, nothing withdrawn", () => {
  // (f) another story while streaming: the stream is closed, the draft gone, nothing withdrawn, nothing more applied
  const size = registry.get(log).nodes.size
  updateComposition({ text: "bye", note: "", noteOpen: false })
  turn.act()
  const s = last()
  s.emit({ kind: "stage", phase: "narrate" }, delta("part"))
  turn.abandon()
  assert.ok(s.aborted)
  assert.deepEqual([registry.get(draft), registry.get(stage), registry.get(composition).text], [null, null, ""])
  s.emit(delta("more"), {
    kind: "change",
    revision: "r.1",
    node: node(size, 1, "partmore", "bye"),
    head: NodeId.make(size),
  })
  playOut()
  assert.deepEqual([registry.get(draft), registry.get(log).nodes.size], [null, size])
})

test("(g) a demand runs a stage with no draft: the composer is held all the same, until the answer lands", () => {
  updateComposition({ text: "unsent", note: "", noteOpen: false })
  revise(L.get(registry.get(log), NodeId.make(1)), "text")
  const revision = registry.get(revising)
  turn.demand(NodeId.make(1), ProductId.make("aside"))
  last().emit({ kind: "stage", phase: "record" })
  assert.deepEqual([registry.get(draft), registry.get(working)], [null, true])
  last().emit({ kind: "change", revision: "r.1", node: node(1, 0, "hello", "hi"), head: registry.get(log).head })
  assert.equal(registry.get(working), false)
  assert.equal(registry.get(revising), revision)
  turn.setField(NodeId.make(1), [{ op: "replace", path: "/hp", value: 5 }])
  last().emit({ kind: "change", revision: "r.1", node: node(1, 0, "hello", "hi"), head: registry.get(log).head })
  assert.equal(registry.get(revising), revision)
  updateComposition({ text: "revised", note: "", noteOpen: false })
  turn.act()
  updateComposition({ text: "", note: "", noteOpen: false })
  assert.deepEqual(last().action, { kind: "advance", parent: 0, input: { text: "revised" } })
  last().emit({ kind: "change", revision: "r.1", node: node(10, 0, "new", "revised"), head: NodeId.make(10) })
  assert.equal(registry.get(revising), null)
  assert.equal(registry.get(composition).text, "unsent") // the line the revision displaced
  updateComposition({ text: "", note: "", noteOpen: false })
})

test("(h) back on a story whose turn runs on: the attach draws it as it stands (the prose so far at once)", () => {
  // (h) back on a story whose turn runs on: the attach draws it as it stands (the prose so far at once), the live deltas
  // play on, the node lands; one that failed while nobody listened gives its line back
  turn.attach()
  const draftNow = { parent: NodeId.make(1), input: { text: "back" }, text: "so far " }
  last().emit({ kind: "attach", runId: null, phase: "narrate", draft: draftNow })
  assert.deepEqual([registry.get(draftText), registry.get(stage), registry.get(working)], ["so far ", "narrate", true])
  last().emit(delta("and more"))
  playOut()
  assert.equal(registry.get(draftText), "so far and more")
  const at = registry.get(log).nodes.size
  last().emit({ kind: "change", revision: "r.1", node: node(at, 1, "so far and more", "back"), head: NodeId.make(at) })
  playOut()
  assert.deepEqual([registry.get(draft), registry.get(working), registry.get(log).head], [null, false, at])
  turn.attach()
  last().emit(
    { kind: "attach", runId: null, phase: null, draft: { ...draftNow, input: { text: "failed" }, fresh: true } },
    {
      kind: "error",
      message: "boom",
    },
  )
  assert.deepEqual([registry.get(error)?.message, registry.get(composition).text], ["boom", "failed"])
  // a swipe's line is on its node already (no `fresh` from the server): its failure leaves the box alone
  updateComposition({ text: "", note: "", noteOpen: false })
  turn.attach()
  last().emit(
    { kind: "attach", runId: null, phase: null, draft: { ...draftNow, input: { text: "rolled" } } },
    { kind: "error", message: "boom" },
  )
  assert.deepEqual([registry.get(error)?.message, registry.get(composition).text], ["boom", ""])
})

test("A stop belongs to the story whose streams it was sent on, even when its reply arrives after a switch", async () => {
  for (const result of ["withdrawn", "halted"] as const) {
    turn.abandon()
    let answer!: (value: typeof result) => void
    const delayed = createTurn({
      send: open,
      attach: () => open(),
      stop: () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    })
    updateComposition({ text: "A", note: "", noteOpen: false })
    delayed.act()
    const stopping = delayed.stop()
    delayed.abandon()
    updateComposition({ text: "B", note: "", noteOpen: false })
    delayed.act()
    last().emit({ kind: "stage", phase: "narrate" })
    const before = registry.get(draft)
    answer(result)
    await stopping
    assert.equal(registry.get(draft), before)
    assert.equal(registry.get(stage), "narrate")
    assert.equal(last().aborted, false)
    last().emit({ kind: "stage", phase: "record" })
    assert.equal(registry.get(stage), "record")
    delayed.abandon()
  }
})

test("a Stop or skip pressed before the server names the run waits for that name and goes to that run alone", async () => {
  turn.abandon()
  const asked: (RunId | undefined)[] = []
  const skips: SessionCommand[] = []
  let named: Ends = {}
  const gap = createTurn({
    send: (action, ends) => {
      if (action.kind === "skipStage") skips.push(action)
      else named = ends
      return open(action) // named only when the test says
    },
    attach: () => open(),
    stop: async (runId) => (asked.push(runId), "halted"),
  })
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  updateComposition({ text: "early", note: "", noteOpen: false })
  gap.act()
  const stopping = gap.stop()
  gap.skipStage(NodeId.make(0), "record")
  await tick()
  assert.deepEqual([asked, skips], [[], []], "nothing goes out before the run is named")
  named.run?.(RunId.make("run-early"))
  await stopping
  await tick()
  assert.deepEqual(asked, ["run-early"], "the stop goes the moment the run is named, naming it")
  assert.deepEqual(skips, [{ kind: "skipStage", node: 0, stage: "record", runId: "run-early" }])
  gap.abandon()
  // a stream that ends before naming its run (refused, say) leaves nothing to stop
  updateComposition({ text: "refused", note: "", noteOpen: false })
  gap.act()
  const unnamed = gap.stop()
  last().emit({ kind: "error", message: "busy" })
  await unnamed
  assert.deepEqual(asked, ["run-early"])
  dismiss()
  gap.abandon()
  updateComposition({ text: "", note: "", noteOpen: false })
})

test("Chip-only turns carry all selections, clear them on send, and restore them on failure", () => {
  turn.abandon()
  updateComposition({ text: "", note: "", noteOpen: false })
  updateComposition({ invocations: ["pack:guide", "pack:pack/style"].map(token) })
  updateComposition({ text: "", note: "", noteOpen: false })
  turn.act()
  assert.deepEqual(last().action, { kind: "advance", input: { text: "", invoke: ["pack:guide", "pack:pack/style"] } })
  assert.deepEqual(
    registry.get(composition).invocations.map((i) => i.resourceId),
    [],
  )
  last().emit({ kind: "error", message: "unavailable" })
  assert.deepEqual(
    registry.get(composition).invocations.map((i) => i.resourceId),
    ["pack:guide", "pack:pack/style"],
  )
  turn.abandon()
  updateComposition({ invocations: [].map(token) })
})

test("A token-only sibling keeps its frozen labels visible while the new prose streams", () => {
  const chip = {
    ...node(100, null, "chip prose", ""),
    input: { text: "", invoke: [token("pack:guide").resourceId] },
    invocations: [token("pack:guide")],
  }
  registry.set(log, L.of({ nodes: [chip], head: chip.id }))
  turn.swipe(chip.id)
  assert.deepEqual(registry.get(draft)?.invocations, chip.invocations)
  turn.abandon()
})

test("checkout updates head optimistically and rolls back on failure", () => {
  const root = node(0, null, "root")
  const branchA = node(1, 0, "a", "go a")
  const leafA = node(2, 1, "a2", "more a")
  const branchB = node(3, 0, "b", "go b")
  registry.set(log, L.of({ nodes: [root, branchA, leafA, branchB], head: branchB.id }))

  // Optimistic switch jumps straight to leafA before the server answers
  turn.checkout(branchA.id)
  assert.equal(registry.get(log).head, leafA.id)
  assert.deepEqual(last().action, { kind: "checkout", node: branchA.id })

  // Server failure rolls head back to branchB and reports via notifyError
  notices.length = 0
  last().emit({ kind: "error", message: "db locked" })
  assert.equal(registry.get(log).head, branchB.id)
  assert.equal(notices.length, 1)
  dismiss()

  // Confirmed checkout stays on leafA and is not rolled back by later errors
  notices.length = 0
  turn.checkout(branchA.id)
  assert.equal(registry.get(log).head, leafA.id)
  last().emit({ kind: "change", revision: "r.1", head: leafA.id })
  assert.equal(registry.get(log).head, leafA.id)
  last().emit({ kind: "error", message: "later" })
  assert.equal(registry.get(log).head, leafA.id)
  assert.equal(notices.length, 0)
  dismiss()
  turn.abandon()
})

test("a checkout left with its story is no base for the next story's, which reuses its node ids", () => {
  turn.abandon()
  registry.set(opening, false)
  const root = node(41, null, "old story")
  const child = node(42, root.id, "old child")
  const current = node(43, null, "current story root")
  registry.set(log, L.of({ nodes: [root, child, current], head: current.id }))
  turn.checkout(root.id)
  assert.equal(registry.get(log).head, child.id)
  turn.abandon()
  const next = node(42, null, "new story")
  const branch = node(44, next.id, "new branch")
  registry.set(log, L.of({ nodes: [next, branch], head: next.id }))
  turn.checkout(branch.id)
  assert.equal(registry.get(log).head, branch.id)
  // refused: the head goes back to where this story stood, not where the one left stood
  notices.length = 0
  last().emit({ kind: "error", message: "db locked" })
  assert.equal(registry.get(log).head, next.id)
  assert.equal(notices.length, 1)
  dismiss()
  turn.abandon()
})

test("a node written pending keeps the act's draft streaming over it until it lands, the revision with it", () => {
  const root = node(0, null, "root")
  const was = node(1, 0, "old", "old line")
  registry.set(log, L.of({ nodes: [root, was], head: was.id }))
  revise(was, "text")
  updateComposition({ text: "new line", note: "", noteOpen: false })
  turn.act()
  const pending = { ...node(2, 0, "", "new line"), proseStatus: "pending" as const }
  last().emit({ kind: "change", revision: "r.1", node: pending, head: pending.id }, { kind: "stage", phase: "lookup" })
  assert.deepEqual([registry.get(draft)?.parent, registry.get(draft)?.input.text], [0, "new line"])
  last().emit(
    { kind: "stage", phase: "narrate", draft: { parent: NodeId.make(0), input: { text: "new line" } } },
    delta("prose"),
  )
  playOut()
  assert.equal(registry.get(draftText), "prose")
  last().emit({ kind: "change", revision: "r.1", node: node(2, 0, "prose", "new line"), head: NodeId.make(2) })
  playOut()
  assert.deepEqual([registry.get(draft), registry.get(revising)], [null, null])
  turn.abandon()
})

test("a move with no line draws its turn from the node it writes, and one that narrates nothing draws none", () => {
  registry.set(log, L.of({ nodes: [node(0, null, "root")], head: NodeId.make(0) }))
  const move = () => void turn.perform({ kind: "advance", action: { type: "travel" } }).catch(() => undefined)
  move()
  assert.equal(registry.get(draft), null)
  const pending = { ...node(1, 0, ""), proseStatus: "pending" as const }
  last().emit({ kind: "change", revision: "r.1", node: pending, head: pending.id }, { kind: "stage", phase: "lookup" })
  assert.deepEqual([registry.get(draft)?.parent, registry.get(draftText)], [0, ""])
  last().emit({ kind: "change", revision: "r.1", node: node(1, 0, "prose"), head: NodeId.make(1) })
  assert.equal(registry.get(draft), null)
  turn.abandon()
  move()
  const omitted = { ...node(2, 1, ""), proseStatus: "omitted" as const }
  last().emit({ kind: "change", revision: "r.1", node: omitted, head: omitted.id })
  assert.equal(registry.get(draft), null)
  turn.abandon()
})

test("a narration that fails leaves its node failed with the line on it; narrating it again streams over it in place", () => {
  registry.set(log, L.of({ nodes: [node(0, null, "root")], head: NodeId.make(0) }))
  updateComposition({ text: "roll", note: "", noteOpen: false })
  turn.act()
  updateComposition({ text: "", note: "", noteOpen: false })
  const pending = { ...node(1, 0, "", "roll"), proseStatus: "pending" as const }
  const failed = { ...node(1, 0, "", "roll"), proseStatus: "failed" as const }
  last().emit(
    { kind: "change", revision: "r.1", node: pending, head: pending.id },
    { kind: "stage", phase: "narrate", draft: { parent: NodeId.make(0), input: { text: "roll" } } },
    { kind: "change", revision: "r.1", node: failed, head: failed.id },
    { kind: "error", phase: "narrate", code: "upstream", message: "503" },
  )
  playOut()
  // the failed node stands with the line: nothing goes back in the box, and no ghost draws over it
  assert.deepEqual([registry.get(draft), registry.get(composition).text], [null, ""])
  assert.equal(registry.get(log).nodes.get(NodeId.make(1))?.proseStatus, "failed")
  dismiss()
  void turn.retry(NodeId.make(1)).catch(() => undefined)
  assert.deepEqual(last().action, { kind: "runStage", node: 1, stage: "narrate" })
  assert.deepEqual([registry.get(draft)?.parent, registry.get(draft)?.input.text], [0, "roll"])
  last().emit(
    { kind: "change", revision: "r.1", node: pending, head: pending.id },
    { kind: "stage", phase: "narrate", draft: { parent: NodeId.make(0), input: { text: "roll" } } },
    delta("done"),
  )
  playOut()
  assert.equal(registry.get(draftText), "done")
  last().emit({ kind: "change", revision: "r.1", node: node(1, 0, "done", "roll"), head: NodeId.make(1) })
  playOut()
  assert.deepEqual([registry.get(draft), registry.get(log).nodes.get(NodeId.make(1))?.prose], [null, "done"])
  turn.abandon()
})

test("a view's command goes to the server as it was made: no node resolved or refused from the local cache, its revision kept", () => {
  const sent = (command: SessionCommand) => {
    void turn.perform(command).catch(() => {})
    return last().action
  }
  // a node this client does not hold: the server's to refuse, never this cache's
  assert.deepEqual(sent({ kind: "swipe", node: NodeId.make(99), expectedRevision: "r.9" }), {
    kind: "swipe",
    node: 99,
    expectedRevision: "r.9",
  })
  // an unsaid node is the head as the server holds it when the command runs
  assert.deepEqual(sent({ kind: "act", action: { type: "x" }, expectedRevision: "r.9" }), {
    kind: "act",
    action: { type: "x" },
    expectedRevision: "r.9",
  })
  // a checkout carries the revision it was decided on
  assert.deepEqual(sent({ kind: "checkout", node: null, expectedRevision: "r.9" }), {
    kind: "checkout",
    node: null,
    expectedRevision: "r.9",
  })
})
