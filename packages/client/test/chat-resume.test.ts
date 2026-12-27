import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { NodeId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Revision } from "@effect-tavern/runtime/src/revision.ts"
import { registry } from "../src/atom.ts"
import { activate, answer, held, live } from "../src/chat-state.ts"

const encoder = new TextEncoder()
const frame = (kind: string, value: unknown) =>
  new Response(encoder.encode(`event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`), {
    headers: { "content-type": "text/event-stream" },
  })

test("cold activation restores checkpoint questions and resumes without a pending node", async () => {
  const id = StoryId.make(381)
  const node = NodeId.make(0)
  const runId = RunId.make("agent-run")
  const ask = "question-1"
  const question = {
    kind: "choice" as const,
    toolCallId: "tool-1",
    items: [{ id: "tone", question: "Which tone?", options: [{ id: "warm", label: "Warm" }] }],
  }
  const suspendedNode = {
    id: node,
    parent: null,
    input: { text: "hello" },
    status: "suspended" as const,
    steps: [
      {
        parts: [
          {
            type: "tool-call" as const,
            call: {
              toolCallId: "tool-1",
              name: "ask_user",
              input: { items: question.items },
              status: "awaiting_input",
            },
          },
        ],
      },
    ],
  }
  let reads = 0
  let resumed = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url === `/api/chats/${id}`) {
      reads++
      return Response.json({
        chat: { id, busy: false, settings: {} },
        nodes: [suspendedNode],
        head: node,
        next: NodeId.make(1),
        revision: Revision.make("1"),
        settings: {},
        inherited: { model: null },
        resumable: reads === 1 ? [{ node, runId, ask, question }] : [],
      })
    }
    if (url === `/api/chats/${id}/answers`) return Response.json({ answered: false })
    if (url === `/api/chats/${id}/resume?answers=1`) {
      resumed++
      assert.equal(init?.method, "POST")
      assert.equal(typeof init?.body, "string")
      assert.deepEqual(JSON.parse(init.body as string), {
        runId,
        ask,
        kind: "choice",
        answers: { tone: { selected: ["warm"] } },
      })
      return frame("answered", { kind: "answered", runId, ask })
    }
    throw new Error(`unexpected request ${url}`)
  }) as typeof fetch

  try {
    await activate(id)
    assert.deepEqual(live()?.asks, [{ runId, ask, question }])
    assert.equal(live()?.view.turn?.id, node)
    assert.equal(live()?.runId, runId)
    assert.equal(held()?.id, id)
    await answer(live()!.asks[0], {
      kind: "choice",
      answers: { tone: { selected: ["warm"] } },
    })
    assert.equal(resumed, 1)
    assert.deepEqual(live()?.asks, [])
  } finally {
    globalThis.fetch = original
    registry.set(live, null)
    registry.set(held, null)
  }
})
