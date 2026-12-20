// The line a story's head views stand on (frontend snapshot.ts `createSettled`) as a checkout moves it, driven through
// the turn (src/turn.ts) on a scripted wire: the guess held, the server's word landing as one move that says it is a
// checkout, a refusal withdrawn without a move, a story's ids never mistaken for another's, and no reader of the line
// running twice for one write.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import type { Ends } from "../src/wire.ts"

test("a checkout lands on the head views as one move, its guess held until then and withdrawn on refusal", async () => {
  // `decode-named-character-reference`'s browser condition creates a detached `<i>` at module init.
  ;(globalThis as { document?: unknown }).document ??= {
    documentElement: { lang: "", dataset: { theme: "light" } },
    activeElement: null,
    querySelectorAll: () => [],
    createElement: () => ({ innerHTML: "", textContent: "" }),
  }
  const [
    L,
    { NodeId },
    { captureArtifact, expectNoDiagnostics },
    { createEffect, createRoot, createSignal, flush },
    { createSettled },
    { apply, dismiss },
    { card },
    { log },
    { path },
    { registry },
    { createTurn },
    { makeCardView, timelineNode: node },
  ] = await Promise.all([
    import("@effect-tavern/runtime/src/log.ts"),
    import("@effect-tavern/runtime/src/ids.ts"),
    import("@solidjs/diagnostics"),
    import("solid-js"),
    import("../src/frontend/snapshot.ts"),
    import("../src/story-events.ts"),
    import("../src/card-view.ts"),
    import("../src/turn-state.ts"),
    import("../src/reading-line.ts"),
    import("../src/atom.ts"),
    import("../src/turn.ts"),
    import("./fixtures.ts"),
  ])
  type Stream = { readonly action?: WireCommand; readonly ends: Ends; aborted: boolean }
  const streams: Stream[] = []
  const last = () => streams.at(-1)!
  const notices: string[] = []
  const turn = createTurn({
    send: (action, ends) => {
      const s: Stream = { action, ends, aborted: false }
      streams.push(s)
      return () => void (s.aborted = true)
    },
    attach: (ends) => {
      const s: Stream = { ends, aborted: false }
      streams.push(s)
      return () => void (s.aborted = true)
    },
    stop: async () => null,
    notifyError: (msg) => void notices.push(msg),
  })
  const root = node(0, null, "root")
  const a = node(1, 0, "a", "go a")
  const a2 = node(2, 1, "a2", "more a")
  const b = node(3, 0, "b", "go b")
  registry.set(card, makeCardView())
  registry.set(log, L.of({ nodes: [root, a, a2, b], head: b.id }))
  registry.get(log)
  const [story, setStory] = createSignal("one")
  // every move a reader of the line sees, as a head view's sandbox reads it: the head and the reason, together
  const moves: (readonly [reason: string, head: number | undefined])[] = []

  const scenario = () => {
    const dispose = createRoot((dispose) => {
      const settled = createSettled(path, story)
      createEffect(
        () => settled(),
        (s) => void moves.push([s.reason, s.nodes.at(-1)?.id]),
      )
      return dispose
    })
    flush()
    assert.deepEqual(moves, [["update", b.id]])

    // the guess: the reader's line is on a2 at once, the views' stays on b until the server answers
    turn.checkout(a.id)
    flush()
    assert.equal(registry.get(log).head, a2.id)
    assert.deepEqual(moves.at(-1), ["update", b.id])
    // the server's word: one move, the checkout's, on the head it names
    apply({ kind: "change", revision: "r.1", head: a2.id })
    last().ends.done?.()
    flush()
    assert.deepEqual(moves.at(-1), ["checkout", a2.id])
    assert.equal(moves.filter(([reason]) => reason === "checkout").length, 1)
    // whatever moves next is an update
    apply({ kind: "change", revision: "r.2", head: a2.id })
    flush()
    assert.deepEqual(moves.at(-1), ["update", a2.id])
    // a log written for anything but the line is no move at all
    const still = moves.length
    for (const revision of ["r.3", "r.4", "r.5", "r.6", "r.7"]) {
      apply({ kind: "change", revision, head: a2.id })
      flush()
    }
    assert.equal(moves.length, still)

    // refused: the guess comes down without the views ever moving, the failure a notice
    const seen = moves.length
    turn.checkout(b.id)
    flush()
    assert.equal(registry.get(log).head, b.id)
    apply({ kind: "error", message: "db locked" })
    last().ends.fail?.("db locked")
    flush()
    assert.equal(registry.get(log).head, a2.id)
    assert.equal(notices.length, 1)
    assert.ok(moves.slice(seen).every(([reason, head]) => reason === "update" && head === a2.id))
    dismiss()

    // another story whose ids are this one's: its first line is no checkout, whatever was asked in the story left
    turn.checkout(a.id)
    turn.abandon()
    setStory("two")
    registry.set(log, L.of({ nodes: [node(1, null, "two's root"), node(3, 1, "two's next")], head: NodeId.make(3) }))
    flush()
    assert.deepEqual(moves.at(-1), ["update", 3])
    dispose()
  }

  const { artifact } = await captureArtifact(scenario, { scenario: "settled-checkout" })
  expectNoDiagnostics(artifact)
})
