import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chat } from "../../runtime/test/cards/index.ts"
import { host } from "../src/cli-host.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { collect } from "./helpers.ts"

// FR-7 ①: one story's cut is the same wherever it is read: the terminal, the prompt tree's preview, the turn the model
// is sent, and a library opened again on the same file by a process routed elsewhere, its cache warm, off or long; the
// cut is a function of the path and the ceiling, and nothing about it is stored.

const SCENE = "The tide comes in over the pier and goes out again. ".repeat(60)
const mark = (k: number) => `turn ${k} mark`

test("a story's cut is the same in the CLI, the preview, the live turn, and after reopening under any cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-window-"))
  const file = join(dir, "tavern.db")
  const narrated: FakeCall[] = []
  const model = fake((call) => {
    const doc = readStage(call)
    if (doc.phase !== "narrate") return defaultAnswer(doc, { options: [] })
    narrated.push(call)
    return { text: SCENE }
  })
  try {
    // turns on the environment's model, pinned over the row, under the player's 6000
    const data = open(file)
    const lib = library({ data, model: () => model, pinned: true })
    data.routing.write({ budget: { ceiling: 6000 } })
    lib.cards.install(chat, { via: "file" })
    const story = lib.stories.create(chat.id)
    await collect(lib.submit(story, { kind: "greet" }))
    for (let k = 1; k <= 14; k++) await collect(lib.submit(story, { kind: "advance", input: { text: mark(k) } }))
    await Effect.runPromise(lib.drain)
    const cli = host(handle(lib))
    const window = lib.storyView(story).window!
    const { cut } = window
    assert.ok(cut.cutAfter !== undefined, "fourteen scenes pass a 6000-token ceiling")
    const preview = lib.preview({ facet: "story", storyId: story })
    assert.ok(preview.facet === "story")
    assert.deepEqual(preview.story.window, window)
    assert.deepEqual((await cli.card(story)).window, window)

    // the turn the model is sent starts right after the cut: the first scene it holds is the cut's child
    narrated.length = 0
    await collect(lib.submit(story, { kind: "advance", input: { text: mark(15) } }))
    const sent = narrated.map((c) => c.prompt.map(fakeText).join("\n")).join("\n")
    const log = lib.session(story).log
    const first = [...log.nodes.values()]
      .filter((n) => n.input?.text?.startsWith("turn "))
      .sort((a, b) => a.id - b.id)
      .find((n) => sent.includes(n.input.text))!
    assert.equal(first.parent, cut.cutAfter)
    await Effect.runPromise(lib.drain)
    const after = lib.storyView(story).window!
    await Effect.runPromise(lib.close)
    data.close()

    // opened again, routed to a provider's model, under each cache setting: the same cut
    const again = open(file)
    const reopened = library({ data: again, model: () => model })
    try {
      for (const cache of ["off", "5m", "1h"] as const) {
        reopened.providers.put({
          id: ProviderId.make("p"),
          name: "P",
          enabled: true,
          defaultFormat: "anthropic",
          endpoints: { anthropic: { url: "https://p.example" } },
          cache,
          models: [{ id: ModelId.make("m") }],
        })
        reopened.routing.write({
          default: { provider: ProviderId.make("p"), model: ModelId.make("m") },
          budget: { ceiling: 6000 },
        })
        assert.deepEqual(reopened.storyView(story).window, after, cache)
        const shown = reopened.preview({ facet: "story", storyId: story })
        assert.ok(shown.facet === "story")
        assert.deepEqual(shown.story.window, after, cache)
        assert.deepEqual((await host(handle(reopened)).card(story)).window, after, cache)
      }
    } finally {
      await Effect.runPromise(reopened.close)
      again.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
