// A whole conversation or story played over real wires with its models spread over the vendors: which one answers a turn or
// a stage, at what effort, and what is done next are data here, so a grid of them, a random walk or one shape out of a
// bug report is one call. The vendors answer by what a request asks, not by a count, and each player checks what holds
// for every shape: the turn landed on the model it was given, each tool ran and told the truth, nothing the player left
// unset was sent. wire-lab.ts holds every request to its vendor's rules when the lab closes.
import assert from "node:assert/strict"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { TITLE_TASK } from "@effect-tavern/runtime/src/chat-title.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { post } from "./chat-driver.ts"
import { chatOf, pair, PAIRS, say, type Lab, type Received } from "./wire-lab.ts"

export const FORMATS = Object.keys(PAIRS) as Format[]
export const EFFORTS = [undefined, "off", "high"] as const
export type Effort = (typeof EFFORTS)[number]

/** Choices drawn from a seed: the same seed, the same choices (mulberry32). */
export const choices = (seed: number) => {
  let a = seed >>> 0
  const below = (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n)
  }
  return { below, one: <T>(of: readonly T[]): T => of[below(of.length)] }
}

/** What each vendor is sent of an effort. Unset sends nothing; neither does `off` where the vendor has no such word (this
 *  Claude always thinks; Chat Completions has none). */
const THINKING: Record<Format, (body: any) => unknown> = {
  anthropic: (b) => [b.thinking?.type, b.output_config?.effort],
  "openai-compatible": (b) => b.reasoning_effort,
  gemini: (b) => b.generationConfig?.thinkingConfig?.thinkingBudget,
}
const SENT: Record<Format, Record<"unset" | "off" | "high", unknown>> = {
  anthropic: { unset: [undefined, undefined], off: [undefined, undefined], high: ["adaptive", "high"] },
  "openai-compatible": { unset: undefined, off: undefined, high: "high" },
  gemini: { unset: undefined, off: 0, high: 24576 },
}
export const thoughtAt = (r: Received, format: Format, effort: Effort, what: string) => {
  assert.equal(r.format, format, what)
  assert.equal(r.status, 200, what)
  assert.deepEqual(THINKING[format](r.body), SENT[format][effort ?? "unset"], `${what}: effort ${effort}`)
}

export type Reply = Record<string, unknown>
/** A reply with the thinking a vendor shows when it is asked to think, signed as its own. */
export const thought = (reply: Reply, effort: Effort, n: number): Reply =>
  effort === "high" ? { reasoning: `想到第 ${n} 步。`, reasoningSignature: `sig_${n}`, ...reply } : reply

// ── a conversation ──

const WORLD = {
  schema: { type: "object", properties: { a: { type: "integer" } }, required: ["a"] },
  initial: { a: 2 },
}
/** Not all of (not a = 1) and e: a condition two levels into itself. */
export const NESTED = { not: { all: [{ not: { path: "/a", is: 1 } }, { event: "e" }] } }
const ANSWER = { tone: { selected: ["warm"] } }

/** The tools of an Agent conversation: what the model asks of each, and what a right answer has in it. */
export const TOOLS = {
  world_holds: [{ stateSpec: WORLD, state: { a: 2 }, events: ["e"], when: NESTED }, '"holds":false'],
  world_patch: [{ stateSpec: WORLD, patches: [{ op: "replace", path: "/a", value: 7 }] }, '"a":7'],
  prompt_preview: [{ card: full.id, input: "我递上短剑。" }, "我递上短剑。"],
  code_run: [
    {
      script: `const spec = ${JSON.stringify(WORLD)}
const at = async (a, events) => (await host.world.holds({ stateSpec: spec, state: { a }, events, when: ${JSON.stringify(NESTED)} })).holds
return [await at(1, ["e"]), await at(2, ["e"]), await at(2, [])]`,
    },
    "[true,false,true]",
  ],
  mcp__harbor__tide: [{ port: { name: "渡口", near: [{ name: "桥头" }] } }, "潮水三尺"],
  ask_user: [{ items: [{ id: "tone", question: "用什么语气？", options: [{ id: "warm", label: "温和" }] }] }, '"warm"'],
} as const
export type Tool = keyof typeof TOOLS

/** One thing the player does: a line at the end, a line of the past revised, a turn asked again. `at`: which turn of the
 *  tree it is about, counted round. `calls`: the tools the model asks for before it answers, each list one step. */
export interface Move {
  readonly kind: "send" | "edit" | "retry"
  readonly at?: number
  readonly format: Format
  readonly effort: Effort
  readonly calls: readonly (readonly Tool[])[]
  /** The knobs of a conversation without an Agent, which holds its effort itself. */
  readonly sampling?: { readonly temperature?: number; readonly topP?: number }
}
const sampled = ({ format, body }: Received) => {
  const at = format === "gemini" ? (body.generationConfig ?? {}) : body
  return { temperature: at.temperature, topP: format === "gemini" ? at.topP : at.top_p }
}

/** A tool of an outside server whose schema holds itself, in draft-07's words, as MCP servers write them. */
const TIDE = {
  name: "tide",
  description: "The tide at a port.",
  inputSchema: {
    type: "object",
    properties: { port: { $ref: "#/definitions/Port" } },
    required: ["port"],
    definitions: {
      Port: {
        type: "object",
        properties: {
          name: { type: "string" },
          near: { type: "array", minItems: 1, items: { $ref: "#/definitions/Port" } },
        },
        required: ["name"],
      },
    },
  },
} as const

/** Plays `moves` in one conversation, an Agent with every tool the app has or free chat with none, then has it named by
 *  Sweep on `sweep`. */
export const converse = async (lab: Lab, moves: readonly Move[], sweep: Format, agent: boolean) => {
  assert.ok(moves[0]?.kind === "send")
  const replies: Reply[] = []
  let said = 0
  let called = 0
  lab.mcp.addTool(TIDE)
  lab.mcp.onToolCall("tide", () => "潮水三尺")
  lab.mock.prependFixture({
    match: { predicate: (_req, sent) => !!sent?.raw.includes(TITLE_TASK.slice(0, 24)) },
    response: { content: "渡口的灯" },
  })
  lab.mock.on({ predicate: () => true }, () => {
    const next = replies.shift()
    assert.ok(next, "a request nobody planned")
    return next
  })
  const ran: { node: number; tools: Tool[]; text: string }[] = []
  let chat = 0
  await lab.boot(undefined, async (base, lib) => {
    const ok = async (res: Response) => assert.ok(res.ok, res.ok ? "" : await res.text())
    lib.cards.install(full, { via: "file" })
    await ok(await post(`${base}/external-mcp/harbor`, { url: lab.mcpUrl(), name: "Harbor" }, "PUT"))
    lib.agents.set("builtin:sweep", { works: { title: { model: pair(sweep) } } })
    for (const [i, move] of moves.entries()) {
      const what = `move ${i} ${JSON.stringify(move)}`
      const author = {
        externalMcp: [{ serverId: "harbor", tools: ["tide"] }],
        ...(move.effort && { works: { chat: { effort: move.effort } } }),
      }
      lib.agents.set("builtin:author", author as never)
      for (const step of move.calls)
        replies.push(
          thought(
            { toolCalls: step.map((name) => ({ id: `slot_${++called}`, name, arguments: TOOLS[name][0] })) },
            move.effort,
            ++said,
          ),
        )
      const text = `答 ${i}。`
      replies.push(thought({ content: text }, move.effort, ++said))
      const before = lab.turns().length

      const knobs = agent ? {} : { effort: move.effort ?? null, sampling: move.sampling ?? null }
      const settings = { model: pair(move.format), ...knobs }
      const input = { text: `第 ${i} 句。` }
      let stream: Awaited<ReturnType<typeof say>>
      if (i === 0) {
        const { effort, sampling } = move
        const first = agent ? { mode: "agent" } : { ...(effort && { effort }), ...(sampling && { sampling }) }
        stream = await say(`${base}/chats`, { input, settings: { ...first, model: pair(move.format) } })
        chat = (await stream.until("created")).conversation
      } else {
        await ok(await post(`${base}/chats/${chat}`, { settings }, "PATCH"))
        const node = ran[(move.at ?? ran.length - 1) % ran.length].node
        stream = await say(`${base}/chats/${chat}/commands`, {
          kind: move.kind,
          ...(move.kind !== "send" && { node }),
          ...(move.kind !== "retry" && { input }),
        })
      }
      for (let frame = await stream.next(); frame; frame = await stream.next())
        if (frame.kind === "ask")
          await ok(
            await post(`${base}/chats/${chat}/answers`, {
              runId: frame.runId,
              ask: frame.ask,
              kind: "choice",
              answers: ANSWER,
            }),
          )

      const turn = (await chatOf(base, chat)).nodes.at(-1)!
      assert.deepEqual([turn.status, turn.fault, turn.run?.format], ["generated", undefined, move.format], what)
      const sent = lab.turns().slice(before)
      assert.equal(sent.length, move.calls.length + 1, what)
      for (const r of sent) {
        thoughtAt(r, move.format, move.effort, what)
        assert.deepEqual(sampled(r), { temperature: undefined, topP: undefined, ...move.sampling }, what)
      }
      ran.push({ node: turn.id, tools: move.calls.flat(), text })
    }
    assert.deepEqual(replies, [])
    const named = await post(`${base}/chats/${chat}/title`, {})
    assert.deepEqual([named.status, ((await named.json()) as { title: string }).title], [200, "渡口的灯"])
  })
  const titles = lab.received().filter((r) => r.title)
  assert.ok(titles.length)
  for (const r of titles) assert.deepEqual([r.format, r.status], [sweep, 200])

  // the file, offline: every turn of the tree stands, each tool told what it should
  const tree = JSON.stringify(await lab.inspect("t.db", "tree", "--chat", String(chat)))
  for (const { node, tools, text } of ran) {
    assert.ok(tree.includes(`"id":${node}`), tree)
    const kept = await lab.inspect("t.db", "turn", String(node), "--chat", String(chat), "--full")
    assert.equal(kept.status, "generated")
    assert.ok(JSON.stringify(kept.steps).includes(text))
    const calls = kept.steps.filter((s: { kind: string }) => s.kind === "tool")
    assert.deepEqual(
      calls.map((s: any) => [s.name, s.status]),
      tools.map((name) => [name, "completed"]),
    )
    for (const [i, name] of tools.entries()) {
      const output = typeof calls[i].output?.text === "string" ? calls[i].output.text : JSON.stringify(calls[i].output)
      const told = output.replace(/\\"/g, '"').replace(/\s*\n\s*/g, "")
      assert.ok(told.replace(/": /g, '":').includes(TOOLS[name][1]), `${name}: ${output}`)
    }
    for (const c of kept.calls) assert.deepEqual(c.troubles, [])
  }
}
