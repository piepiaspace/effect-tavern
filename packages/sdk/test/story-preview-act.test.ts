// A story's previewAct (runtime session-act.ts) through @effect-tavern/sdk/story: what a host built on
// @effect-tavern/sdk/frontend answers a view's tavern.previewAct with, from its first frame. In process on the
// session's own card and sandbox, or on a tavern's story over its route; nothing written either way.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake } from "@effect-tavern/provider"
import { tavern } from "@effect-tavern/sdk"
import { createStorySession } from "@effect-tavern/sdk/story"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import { sandbox } from "./support.ts"

const dice: Card = {
  ...chat,
  passages: [],
  state: {
    schema: { type: "object", properties: { roll: { type: "integer", "x-authority": "logic" } }, required: ["roll"] },
    initial: { roll: 0 },
  },
  logic: `
    export function act(state, action, { random }) {
      return { state: { ...state, roll: 1 + Math.floor(random() * 6) }, events: [action.type] }
    }
  `,
}

test("a story session answers previewAct before its first turn, in process, and writes nothing", async () => {
  const session = await createStorySession({ card: dice, model: fake(() => ({ text: "" })), sandbox })
  try {
    const shown = await session.previewAct({ type: "throw" })
    assert.equal(typeof (shown.state as { roll: number }).roll, "number")
    assert.deepEqual([shown.events, (await session.timeline()).nodes], [["throw"], []])
    const again = await session.previewAct({ type: "throw" }, { state: { roll: 9 }, seed: shown.seed })
    assert.deepEqual(again.state, shown.state, "the same seed, the same roll")
    await assert.rejects(
      createStorySession({ card: chat, model: fake(() => ({ text: "" })) }).then((s) => s.previewAct({ type: "x" })),
      { code: "rejected" },
    )
  } finally {
    await session.close()
  }
})

test("a tavern's story session asks its story's previewAct route", async () => {
  const sent: { path: string; story: string | null; body: unknown }[] = []
  const answer = { state: { roll: 3 }, derived: {}, patches: [], events: ["throw"], seed: 7 }
  const t = tavern("http://tavern.test", {
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers)
      sent.push({
        path: new URL(input).pathname,
        story: headers.get("x-tavern-story"),
        body: JSON.parse(init?.body as string),
      })
      return Response.json(answer)
    },
  })
  const session = await createStorySession({ tavern: t, story: 4 })
  try {
    assert.deepEqual(await session.previewAct({ type: "throw" }, { seed: 7 }), answer)
    assert.deepEqual(sent, [{ path: "/api/preview-act", story: "4", body: { action: { type: "throw" }, seed: 7 } }])
  } finally {
    await session.close()
  }
})
