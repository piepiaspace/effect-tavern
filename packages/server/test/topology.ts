// A whole conversation or story played over real wires with its models spread over the vendors: which one answers a turn or
// a stage, at what effort, and what is done next are data here, so a grid of them, a random walk or one shape out of a
// bug report is one call. The vendors answer by what a request asks, not by a count, and each player checks what holds
// for every shape: the turn landed on the model it was given, each tool ran and told the truth, nothing the player left
// unset was sent. wire-lab.ts holds every request to its vendor's rules when the lab closes.
import assert from "node:assert/strict"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { REVIEW_MOTIFS } from "@effect-tavern/runtime/src/context-engine/prompts.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { TITLE_TASK } from "@effect-tavern/runtime/src/chat-title.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { vi } from "vite-plus/test"
import { post } from "./chat-driver.ts"
import { collect } from "./helpers.ts"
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
const thoughtAt = (r: Received, format: Format, effort: Effort, what: string) => {
  assert.equal(r.format, format, what)
  assert.equal(r.status, 200, what)
  assert.deepEqual(THINKING[format](r.body), SENT[format][effort ?? "unset"], `${what}: effort ${effort}`)
}

type Reply = Record<string, unknown>
/** A reply with the thinking a vendor shows when it is asked to think, signed as its own. */
const thought = (reply: Reply, effort: Effort, n: number): Reply =>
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

/** Plays `moves` in one conversation with every tool the app has, then has it named by Sweep on `sweep`. */
export const converse = async (lab: Lab, moves: readonly Move[], sweep: Format) => {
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
    lib.agents.set("builtin:sweep", { model: pair(sweep) })
    for (const [i, move] of moves.entries()) {
      const what = `move ${i} ${JSON.stringify(move)}`
      const author = {
        externalMcp: [{ serverId: "harbor", tools: ["tide"] }],
        ...(move.effort && { effort: move.effort }),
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

      const settings = { model: pair(move.format) }
      const input = { text: `第 ${i} 句。` }
      let stream: Awaited<ReturnType<typeof say>>
      if (i === 0) {
        stream = await say(`${base}/chats`, { input, settings: { mode: "agent", ...settings } })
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
      for (const r of sent) thoughtAt(r, move.format, move.effort, what)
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

// ── a story ──

export interface Cast {
  readonly format: Format
  readonly effort: Effort
}
/** The three roles a story's turn is played by, each on a model of its own. */
export interface Troupe {
  readonly narrator: Cast
  readonly worldkeeper: Cast
  readonly sweep: Cast
}

const STORY: Card = {
  ...full,
  theaters: [],
  lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" }],
  lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)), // always one to look up
}
const SCENE = `城门不是开着而是关着。${"雨声压着竹叶，他没有回头。".repeat(30)}`
const OPTIONS = ["「你认得这把剑？」", "收起短剑，转身下山。"]
const MOTIF = "竹叶上的雨声"
const NOTE = { key: "人物/裴青舟", summary: "守坟的剑客", body: "他守着一座没有碑的坟。" }

type Stage = "narrate" | "polish" | "lookup" | "record" | "theater" | "dream" | "motifs"
const ROLE: Record<Stage, keyof Troupe> = {
  narrate: "narrator",
  polish: "narrator",
  lookup: "worldkeeper",
  record: "worldkeeper",
  theater: "worldkeeper",
  dream: "worldkeeper",
  motifs: "sweep",
}
const stageOf = (raw: string): Stage => {
  if (raw.includes(REVIEW_MOTIFS.slice(0, 60))) return "motifs"
  if (raw.includes("Keep the story's long-term notes")) return "dream"
  if (raw.includes("Choose context for this turn")) return "lookup"
  if (raw.includes("Each span marked <target>")) return "polish"
  if (raw.includes("<state_schema>")) return "record"
  if (raw.includes("options: 根据本轮情境")) return "theater" // the default pack's own
  return "narrate"
}
const toolsIn = (body: any): string[] =>
  (body.tools ?? []).flatMap((t: any) =>
    t.functionDeclarations ? t.functionDeclarations.map((d: any) => d.name) : [t.function?.name ?? t.name],
  )
/** A stage's answer as its request takes it: a tool's arguments, or JSON. */
const answered = (body: unknown, value: unknown): Reply => {
  const tools = toolsIn(body)
  const name = tools.includes("commit") ? "commit" : tools.length === 1 ? tools[0] : undefined
  return name
    ? { toolCalls: [{ id: `done_${crypto.randomUUID().slice(0, 8)}`, name, arguments: value }] }
    : { content: JSON.stringify(value) }
}

/** The stages asked in one request here, outside a loop: a story's lab is told so (wire-lab.ts `withLab`), since only a
 *  loop's steps name the conversation to a relay (`prompt_cache_key`). */
export const aside = (raw: string) => ["polish", "theater", "dream", "motifs"].includes(stageOf(raw))

/** Plays an opening and three turns of one story, every stage open, then has its notes kept. */
export const perform = async (lab: Lab, troupe: Troupe) => {
  let n = 0
  const reply = (stage: Stage, body: any, raw: string): Reply => {
    switch (stage) {
      case "narrate":
        return toolsIn(body).includes("deliver")
          ? { toolCalls: [{ id: `tell_${n}`, name: "deliver", arguments: { text: SCENE } }] }
          : { content: SCENE }
      case "polish":
        return answered(
          body,
          Object.fromEntries([...raw.matchAll(/<target id=\\"(hit-\d+)\\"/g)].map(([, id]) => [id, "城门紧闭。"])),
        )
      case "lookup":
        return answered(body, { deliver: ["card:li"] })
      case "record":
        // looks before it settles
        return raw.includes("look_")
          ? answered(body, { state: { bond: 5 }, events: [] })
          : {
              toolCalls: [
                {
                  id: `look_${n}`,
                  name: "code_run",
                  arguments: { code: "return { kind: 'inspect', value: host.state.get() }" },
                },
              ],
            }
      case "theater":
        return answered(body, { options: OPTIONS })
      case "dream":
        return answered(body, { notes: [{ ...NOTE, turnRefs: [1] }] })
      case "motifs":
        return answered(body, { motifs: [MOTIF] })
    }
  }
  lab.mock.on({ predicate: () => true }, (_req, sent) => {
    const stage = stageOf(sent!.raw)
    return thought(reply(stage, sent!.body, sent!.raw), troupe[ROLE[stage]].effort, ++n)
  })
  let story = 0
  let last = 0
  await lab.boot(undefined, async (_base, lib) => {
    for (const [role, { format, effort }] of Object.entries(troupe))
      lib.agents.set(`builtin:${role}`, {
        model: pair(format),
        ...(effort && { effort }),
        ...(role === "narrator" && { packs: { narrate: true } }),
      })
    lib.cards.install(STORY, { via: "file" })
    const s = lib.stories.create(STORY.id)
    story = s
    const act = async (command: Parameters<typeof lib.submit>[1]) => {
      const errors = (await collect(lib.submit(s, command))).filter((e) => e.kind === "error")
      assert.deepEqual(errors, [])
      await vi.waitFor(() => {
        const { keeping, preparing } = lib.turn(s).activity as { keeping?: unknown; preparing?: unknown }
        assert.deepEqual([keeping, preparing], [undefined, undefined])
      })
    }
    await act({ kind: "greet" })
    for (const text of ["我在亭外等着。", "我敲了敲石桌。", "我把短剑递过去。"])
      await act({ kind: "advance", input: { text } })
    last = lib.session(s).log.head!
    await act({ kind: "dream", node: last as never })
    const head = lib.session(s).log.nodes.get(last as never)!
    assert.deepEqual([head.motifs, head.dreamt], [[MOTIF], true])
    assert.equal(lib.session(s).note(last as never, NOTE.key).body, NOTE.body)
  })

  const asked = lab.received().map((r) => [stageOf(JSON.stringify(r.body)), r] as const)
  assert.deepEqual([...new Set(asked.map(([stage]) => stage))].sort(), Object.keys(ROLE).sort())
  for (const [stage, r] of asked) {
    const { format, effort } = troupe[ROLE[stage]]
    // a cheap stage left unset is asked for its vendor's least thought (agents/handle.ts), which is no player's setting
    if (ROLE[stage] === "sweep" && !effort) assert.deepEqual([r.format, r.status], [format, 200])
    else thoughtAt(r, format, effort, stage)
  }
  for (let node = 1; node <= last; node++) {
    const turn = await lab.inspect("t.db", "turn", String(node), "--story", String(story), "--full")
    assert.deepEqual([turn.status, turn.troubles], ["generated", []])
    assert.ok(turn.prose.text.includes("城门紧闭。"), "polished")
    assert.ok(JSON.stringify(turn.fields).includes(OPTIONS[1]))
    assert.doesNotMatch(turn.prose.text, /不是.{0,18}?而是/)
    const phases = turn.calls.map((c: { phase: string }) => c.phase)
    // what the first lookup brought stays, so nothing is left to look up
    for (const phase of [...(node === 1 ? ["lookup"] : []), "narrate", "polish", "record"])
      assert.ok(phases.includes(phase), `${node}: ${phases}`)
  }
}
