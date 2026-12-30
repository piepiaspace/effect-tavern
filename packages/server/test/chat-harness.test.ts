import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, type FakeCall } from "@effect-tavern/provider"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { call, post, sse, titling, turns } from "./chat-driver.ts"
import { withServer } from "./helpers.ts"

const card = {
  id: "light",
  title: "灯塔",
  fiction: [{ id: "keeper", text: "他替来船掌灯。" }],
  greetings: [],
  lore: [],
  guard: [],
  state: { schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] }, initial: { n: 0 } },
  logic: "export function act(s) { return { state: { n: s.n + 1 } } }",
}
const script = `
  const {state: stateSpec, logic} = ${JSON.stringify(card)}
  const {state} = await host.world.act({stateSpec,logic,state:stateSpec.initial,action:{type:"light"},node:0})
  const {holds} = await host.world.holds({stateSpec,state,when:{path:"n",is:1}})
  return {holds, compilers: typeof host.prompt.narrate === "function" && typeof host.prompt.offstage === "function", paid:"narrate" in host, settings:"config" in host, apply:"apply" in host.config, incident:"diagnostics" in host, draft:"draft" in host.cards}
`

test("workshop reads skills, repairs a card and tests its world in QuickJS before the player previews and opens it", async () => {
  const sandbox = await prepareBunSandbox()
  const asked: FakeCall[] = []
  const replies = [
    call("docs_read", { id: "skill/card-author" }, "skill"),
    call("docs_read", { id: "skill/card-author/examples/interlude.scenario" }, "example"),
    call("cards_validate", { card: { ...card, fiction: "oops" } }, "invalid"),
    call("cards_validate", { card }, "valid"),
    call("catalog_inspect", { names: ["world.act", "world.holds", "cards.draft"] }, "inspect"),
    call("code_run", { script }, "test"),
    call("cards_draft", { card, summary: "灯塔里住着一位守灯人。" }, "draft"),
    { text: "试过点灯了。" },
  ]
  const model = fake(turns((o) => replies[asked.push(o) - 1]))
  const lib = library({
    data: open(":memory:"),
    model: () => model,
    preparePure: sandbox.preparePure,
    runCodeModeEffect: sandbox.runCodeModeEffect,
  })
  await withServer(lib, async (base) => {
    const run = sse(
      await post(`${base}/chats`, {
        input: { text: "帮我写一张灯塔卡。" },
        settings: { mode: "agent" },
      }),
    )
    const { conversation } = await run.until("created")
    const facts = (await run.rest()).flatMap((f) => (f.kind === "tool-end" ? [f.call] : []))
    assert.match(JSON.stringify(asked[0].prompt), /skill\/card-author/)
    assert.match(JSON.stringify(facts[0].output), /skill\/card-author\/examples\/interlude.scenario/)
    assert.match(JSON.stringify(facts[1].output), /yaml/)
    const values = facts.map((f) => (f.output?.storage === "inline" ? f.output.value : undefined))
    assert.deepEqual(
      values.slice(2, 4).map((v) => (v as { ok: boolean }).ok),
      [false, true],
    )
    const inspected = facts[4].output
    assert.ok(inspected, JSON.stringify(facts[4].error))
    type Declared = { name: string; tool?: string; script?: string; input: string }
    const { operations } =
      inspected.storage === "inline"
        ? (inspected.value as { operations: Declared[] })
        : await (await fetch(`${base}/chats/${conversation}/blobs/${inspected.hash}`)).json()
    const [act, , draft] = operations as Declared[]
    assert.deepEqual([act.tool, act.script], ["world_act", "host.world.act"])
    assert.match(act.input, /action: /)
    assert.deepEqual([draft.tool, draft.script], ["cards_draft", undefined])
    assert.equal(facts[5].status, "completed", JSON.stringify(facts[5].error))
    assert.deepEqual((values[5] as { value: unknown }).value, {
      holds: true,
      compilers: true,
      paid: false,
      settings: true,
      apply: false,
      incident: false,
      draft: false,
    })
    const url = `${base}/drafts/${facts[6].draftId}`
    const view = await (await fetch(url)).json()
    assert.equal(view.draft.conversation, conversation)
    assert.equal(view.card.title, card.title)
    assert.deepEqual(lib.cards.list(), [])
    const changes: unknown[] = []
    const unwatch = lib.outside.live.watch((event) => changes.push(event))
    assert.equal((await post(`${url}/open`, {})).status, 200)
    unwatch()
    assert.deepEqual(changes, [{ kind: "changed", changes: [{ kind: "card", id: card.id }] }])
    assert.deepEqual(
      lib.cards.list().map((c) => c.id),
      [card.id],
    )
  })
})

test("after a prefix change only fresh reasoning travels, while the archived turn keeps its signature", async () => {
  const asked: FakeCall[] = []
  const model = {
    ...fake(
      turns((o) => {
        const n = asked.push(o)
        return {
          text: "Answer " + n,
          reasoning: "Thinking " + n,
          reasoningMetadata: { compat: { signature: "sig-" + n } },
        }
      }),
    ),
    reasoningBack: true,
  }
  await withServer(library({ data: open(":memory:"), model: () => model }), async (base) => {
    const input = { text: "continue" }
    const run = sse(await post(`${base}/chats`, { input }))
    const { conversation } = await run.until("created")
    await run.rest()
    const url = `${base}/chats/${conversation}`
    assert.equal((await post(url, { settings: { systemPrompt: "Changed" } }, "PATCH")).status, 200)
    for (let n = 0; n < 2; n++) await sse(await post(`${url}/commands`, { kind: "send", input })).rest()
    assert.doesNotMatch(JSON.stringify(asked[1].prompt), /sig-1|Thinking 1/)
    assert.doesNotMatch(JSON.stringify(asked[2].prompt), /sig-1|Thinking 1/)
    assert.match(JSON.stringify(asked[2].prompt), /sig-2/)
    const view = (await (await fetch(url)).json()) as ChatView
    assert.match(JSON.stringify(view.nodes[0].steps), /sig-1/)
  })
})

test("a mid-run role edit keeps the frozen tool prefix, while length and HTTP errors survive the wire", async () => {
  const asked: FakeCall[] = []
  const paused = Promise.withResolvers<void>()
  const model = fake(
    turns(async (o) => {
      switch (asked.push(o)) {
        case 1:
          return call("config_read", {}, "read")
        case 2:
          await paused.promise
          return call("receipts_undo", { id: "not-applied" }, "write")
        case 3:
          return { text: "done" }
        case 4:
          return { text: "cut", cut: true }
        default:
          throw Object.assign(new Error("invalid request"), {
            name: "AI_APICallError",
            statusCode: 400,
            responseHeaders: { "x-request-id": "trace-4" },
            responseBody: "context limit reached",
          })
      }
    }),
  )
  const lib = library({ data: open(":memory:"), model: () => model })
  lib.agents.set("builtin:author", { works: { chat: { effort: "low" } } })
  await withServer(lib, async (base) => {
    const input = { text: "go" }
    const run = sse(await post(`${base}/chats`, { input, settings: { mode: "agent" } }))
    const { conversation } = await run.until("created")
    const url = `${base}/chats/${conversation}`
    await run.until("tool-end")
    try {
      lib.agents.set("builtin:author", { works: { chat: { userAdditions: "changed mid-run" } } })
    } finally {
      paused.resolve()
    }
    const write = await run.until("tool-end")
    assert.equal(write.call.status, "failed")
    await run.rest()
    for (const o of asked.slice(1)) {
      assert.deepEqual(o.tools, asked[0].tools)
      assert.deepEqual(
        o.prompt.filter((m) => m.role === "system"),
        asked[0].prompt.filter((m) => m.role === "system"),
      )
    }
    await sse(await post(`${url}/commands`, { kind: "send", input })).rest()
    const { nodes } = (await (await fetch(url)).json()) as ChatView
    assert.deepEqual([nodes[0].status, nodes[0].truncation, nodes[0].fault], ["generated", undefined, undefined])
    assert.deepEqual([nodes[1].status, nodes[1].truncation, nodes[1].fault], ["truncated", "output_tokens", undefined])
    await sse(await post(`${url}/commands`, { kind: "send", input })).rest()
    const { nodes: afterError } = (await (await fetch(url)).json()) as ChatView
    assert.equal(afterError[2].status, "failed")
    const [call] = (await (await fetch(`${url}/nodes/2/calls`)).json()) as ChatCall[]
    for (const fault of [afterError[2].fault, call.fault])
      assert.deepEqual([fault?.status, fault?.body, fault?.requestId], [400, "context limit reached", "trace-4"])
    assert.match(JSON.stringify(call.msgs), /go/)
  })
})

test("mode is locked after creation, and Playground and Agent isolate their prompts and packs", async () => {
  const asked: FakeCall[] = []
  const model = fake(
    turns((o) => {
      asked.push(o)
      return { text: "ok" }
    }),
  )
  const lib = library({ data: open(":memory:"), model: () => model })
  lib.packs.put({ id: "poems", name: "诗", entries: [{ id: "light", activation: "always", text: "pack-only" }] })
  lib.agents.set("builtin:author", { works: { chat: { userAdditions: "agent-only" } } })
  await withServer(lib, async (base) => {
    const input = { text: "continue" }
    const settings = { systemPrompt: "play-only", pack: "poems", effort: "high" }
    const playRun = sse(await post(`${base}/chats`, { input, settings }))
    const { conversation: playId } = await playRun.until("created")
    await playRun.rest()
    assert.equal((await post(`${base}/chats/${playId}`, { settings: { mode: "agent" } }, "PATCH")).status, 400)

    const agentRun = sse(await post(`${base}/chats`, { input, settings: { ...settings, mode: "agent" } }))
    const { conversation: agentId } = await agentRun.until("created")
    await agentRun.rest()
    assert.equal((await post(`${base}/chats/${agentId}`, { settings: { mode: "playground" } }, "PATCH")).status, 400)

    const playPrompt = JSON.stringify(asked[0].prompt)
    assert.match(playPrompt, /play-only/)
    assert.match(playPrompt, /pack-only/)
    assert.doesNotMatch(playPrompt, /agent-only/)

    const agentPrompt = JSON.stringify(asked[1].prompt)
    assert.match(agentPrompt, /agent-only/)
    assert.doesNotMatch(agentPrompt, /play-only|pack-only/)

    const playView = (await (await fetch(`${base}/chats/${playId}`)).json()) as ChatView
    const agentView = (await (await fetch(`${base}/chats/${agentId}`)).json()) as ChatView
    assert.equal(playView.nodes[0].run?.pack, "poems")
    assert.equal(agentView.nodes[0].run?.pack, undefined)
    // Persisted settings strip opposite-mode dead fields at creation and on patch
    assert.deepEqual(playView.settings, settings)
    assert.deepEqual(agentView.settings, { mode: "agent" })
    assert.deepEqual([playView.nodes[0].run?.effort, agentView.nodes[0].run?.effort], ["high", undefined])
    assert.equal(agentView.nodes[0].run?.systemPromptPreview, "agent-only")
    assert.equal(
      (await post(`${base}/chats/${agentId}`, { settings: { systemPrompt: "dead", pack: "poems" } }, "PATCH")).status,
      200,
    )
    assert.deepEqual(((await (await fetch(`${base}/chats/${agentId}`)).json()) as ChatView).settings, {
      mode: "agent",
    })
  })
})

test("first-turn upstream failure keeps mode locked and retries node 0 in place", async () => {
  let calls = 0
  const model = fake((o) => {
    if (titling(o)) return { text: "First line" }
    if (++calls === 1) throw Object.assign(new Error("upstream 500"), { name: "AI_APICallError", statusCode: 500 })
    return { text: "recovered" }
  })
  await withServer(library({ data: open(":memory:"), model: () => model }), async (base) => {
    const input = { text: "first line" }
    const run = sse(await post(`${base}/chats`, { input, settings: { mode: "agent" } }))
    const { conversation } = await run.until("created")
    await run.rest()
    const url = `${base}/chats/${conversation}`
    const failed = (await (await fetch(url)).json()) as ChatView
    assert.equal(failed.nodes.length, 1)
    assert.equal(failed.nodes[0].status, "failed")
    assert.equal((await post(url, { settings: { mode: "playground" } }, "PATCH")).status, 400)
    await sse(await post(`${url}/commands`, { kind: "retry", node: 0 })).rest()
    const retried = (await (await fetch(url)).json()) as ChatView
    assert.equal(retried.nodes.length, 1)
    assert.equal(retried.nodes[0].status, "generated")
    assert.equal(retried.settings.mode, "agent")
  })
})

test("a page Author has off is in none of its reads, by hand or in a script, and stays in everybody else's manual", async () => {
  const sandbox = await prepareBunSandbox()
  const asked: FakeCall[] = []
  const id = "handbook/storage"
  const query = "deliberate checkpoints branching storage"
  const script = `
    const ids = [...(await host.docs.list({})).pages, ...(await host.docs.search({ query: "${query}", limit: 10 })).hits].map((p) => p.id)
    const read = await host.docs.read({ id: "${id}" }).then(() => "read", (e) => e.code)
    return { seen: ids.filter((i) => i.startsWith("${id}")).length, others: ids.length > 0, read }`
  const replies = [
    call("docs_list", {}, "list"),
    call("docs_search", { query, limit: 10 }, "search"),
    call("docs_read", { id }, "read"),
    call("docs_read", { id: `${id}#blobs` }, "section"),
    call("code_run", { script }, "script"),
    { text: "done" },
  ]
  const lib = library({
    data: open(":memory:"),
    model: () => fake(turns((o) => replies[asked.push(o) - 1])),
    preparePure: sandbox.preparePure,
    runCodeModeEffect: sandbox.runCodeModeEffect,
  })
  await withServer(lib, async (base) => {
    const search = async () =>
      JSON.stringify(await (await post(`${base}/capabilities/docs.search`, { query, limit: 10 })).json())
    assert.match(await search(), /handbook\/storage/)
    lib.agents.set("builtin:author", { knowledge: { [id]: "off" } })
    await sse(await post(`${base}/chats`, { input: { text: "look" }, settings: { mode: "agent" } })).rest()
    const told = asked.at(-1)!.prompt.flatMap((m) => (m.role === "tool" ? m.content : []))
    const result = (toolCallId: string) =>
      JSON.stringify(told.find((p) => p.type === "tool-result" && p.toolCallId === toolCallId))
    for (const read of ["list", "search"]) {
      assert.match(result(read), /handbook\/runtime/)
      assert.doesNotMatch(result(read), /handbook\/storage/)
    }
    for (const read of ["read", "section"]) assert.match(result(read), /no page or section/)
    assert.match(result("script").replaceAll("\\", ""), /"seen":0,"others":true,"read":"rejected"/)
    assert.match(await search(), /handbook\/storage/)
    assert.equal((await post(`${base}/capabilities/docs.read`, { id })).status, 200)
  })
})

test("opening and undoing an edit of a card with logic use the host sandbox", async () => {
  const sandbox = await prepareBunSandbox()
  const lib = library({
    data: open(":memory:"),
    preparePure: sandbox.preparePure,
    runCodeModeEffect: sandbox.runCodeModeEffect,
  })
  const { id } = lib.cards.install(card, { via: "workshop" })
  await withServer(lib, async (base) => {
    const { revision } = await (await post(`${base}/capabilities/cards.read`, { card: id })).json()
    const drafted = await post(`${base}/capabilities/cards.draft`, {
      edit: { card: id, revision, set: [{ path: "/title", value: "港湾" }] },
      summary: "改名",
    })
    const result = await drafted.json()
    assert.ok(result.draft, JSON.stringify(result))
    const opened = await post(`${base}/drafts/${result.draft.id}/open`, {})
    const body = await opened.json()
    assert.equal(opened.status, 200, JSON.stringify(body))
    assert.equal(lib.cards.get(id).title, "港湾")
    const undo = await post(`${base}/receipts/${body.receipt.receipt.id}/undo`, {})
    assert.equal(undo.status, 200, await undo.text())
    assert.equal(lib.cards.get(id).title, card.title)
  })
})
