// A whole story played over real wires (topology.ts), every stage an Agent or every stage one request, on a card that uses
// what a card may: a state with a list that grows, a union, a place inside a place and a field its own code writes, and
// side products in words and in a shape.
import assert from "node:assert/strict"
import { REVIEW_MOTIFS } from "@effect-tavern/runtime/src/context-engine/prompts.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { full } from "../../runtime/test/cards/index.ts"
import { vi } from "vite-plus/test"
import { collect } from "./helpers.ts"
import { thought, thoughtAt, type Effort, type Reply } from "./topology.ts"
import { pair, type Lab, type Received } from "./wire-lab.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"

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
/** How a stage that answers in one request is asked: in the format's own schema, through one tool, or in words. */
export type Structured = "schema" | "tool" | "json"

const closed = (properties: Record<string, object>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})
const text = { type: "string" }

const POSTS = {
  type: "array",
  items: {
    anyOf: [closed({ kind: { enum: ["text"] }, body: text }), closed({ kind: { enum: ["image"] }, src: text })],
  },
}
const BOARD_SHAPE = closed({ title: text, posts: POSTS })
/** The products the card adds of its own: words, and a list of either of two shapes beside a field that may be left out. */
const PRODUCTS: NonNullable<Card["theaters"]> = [
  { id: ProductId.make("inner"), text: "写出他没说出口的心声。" },
  {
    id: ProductId.make("board"),
    text: "写出江湖传闻榜。",
    schema: { ...BOARD_SHAPE, properties: { ...BOARD_SHAPE.properties, pinned: text } },
  },
]
const INNER = "他认出了那把剑。"
const RUMOUR = "竹林有人守坟。"
const BOARD = {
  title: "江湖传闻",
  posts: [
    { kind: "text", body: RUMOUR },
    { kind: "image", src: "a.png" },
  ],
}

const own = full.state as { schema: any; initial: any }
const STATE = {
  schema: {
    ...own.schema,
    $defs: {
      Place: { type: "object", properties: { name: text, inside: { $ref: "#/$defs/Place" } }, required: ["name"] },
    },
    properties: {
      ...own.schema.properties,
      fate: { type: "integer", "x-authority": "logic" },
      wound: { anyOf: [text, { type: "null" }] },
      oath: { anyOf: [closed({ kind: { enum: ["sworn"] }, to: text }), closed({ kind: { enum: ["broken"] } })] },
      at: { $ref: "#/$defs/Place" },
    },
    required: [...own.schema.required, "fate"],
  },
  initial: { ...own.initial, fate: 0, wound: "左臂" },
}
const STRANGER = { name: "樵夫", note: "路过" }
/** What the scene leaves behind, and nothing of what it does not touch. */
const SETTLED = {
  bond: 5,
  wound: null,
  oath: { kind: "sworn", to: "李鹤" },
  at: { name: "荒亭", inside: { name: "竹林", inside: { name: "苦竹岭" } } },
}

const STORY: Card = {
  ...full,
  state: STATE,
  logic: "export function normalize(next) { return { ...next, fate: next.bond + 1 } }",
  theaters: PRODUCTS,
  lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" }],
  lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)), // always one to look up
}
const SCENE = `城门不是开着而是关着。${"雨声压着竹叶，他没有回头。".repeat(30)}`
const OPTIONS = ["「你认得这把剑？」", "收起短剑，转身下山。"]
const MOTIF = "竹叶上的雨声"
const NOTE = { key: "人物/裴青舟", summary: "守坟的剑客", body: "他守着一座没有碑的坟。" }
/** Notes too long to be shown together: a model with no tools is asked which to open. */
const LONG_NOTES = ["甲", "乙", "丙"].map((n) => ({ key: `旧事/${n}`, summary: n, body: n.repeat(5000) }))

type Stage = "narrate" | "polish" | "lookup" | "record" | "theater" | "dream" | "pick" | "motifs"
const ROLE: Record<Stage, keyof Troupe> = {
  narrate: "narrator",
  polish: "narrator",
  lookup: "worldkeeper",
  record: "worldkeeper",
  theater: "worldkeeper",
  dream: "worldkeeper",
  pick: "worldkeeper",
  motifs: "sweep",
}
const stageOf = (raw: string): Stage => {
  if (raw.includes(REVIEW_MOTIFS.slice(0, 60))) return "motifs"
  if (raw.includes("From <notes>, pick the notes")) return "pick"
  if (raw.includes("Keep the story's long-term notes")) return "dream"
  if (raw.includes("Choose context for this turn")) return "lookup"
  if (raw.includes("Each span marked <target>")) return "polish"
  if (raw.includes("<state_schema>")) return "record"
  if (/(?:options: 根据本轮情境|inner: 写出|board: 写出)/.test(raw)) return "theater" // the default pack's own, and the card's
  return "narrate"
}
export const toolsIn = (body: any): string[] =>
  (body.tools ?? []).flatMap((t: any) =>
    t.functionDeclarations ? t.functionDeclarations.map((d: any) => d.name) : [t.function?.name ?? t.name],
  )

const kindOf = (value: unknown) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" ? "integer" : typeof value
const enveloped = (s: any) => s.type === "object" && Object.keys(s.properties ?? {}).join() === "value"
const takes = (s: any, value: any): boolean =>
  s.anyOf
    ? s.anyOf.some((branch: any) => takes(branch, value))
    : (!s.type || [kindOf(value), typeof value].includes(s.type)) &&
      (!s.enum || s.enum.includes(value)) &&
      Object.entries(s.properties ?? {}).every(([k, p]: [string, any]) => !p.enum || takes(p, value[k]))
/** `value` as a strict schema has a model write it: every key there, one left out as null, and one that may itself be null
 *  in an envelope. Fails where the schema leaves no way to say it. */
const strictly = (schema: any, value: any): unknown => {
  if (schema.anyOf) {
    const envelope = schema.anyOf.find(enveloped)
    const branch =
      value === undefined
        ? schema.anyOf.find((s: any) => s.type === "null")
        : (envelope ?? schema.anyOf.find((s: any) => takes(s, value)))
    assert.ok(branch, `no way to say ${JSON.stringify(value)}: ${JSON.stringify(schema)}`)
    if (value === undefined) return null
    return branch === envelope ? { value: strictly(branch.properties.value, value) } : strictly(branch, value)
  }
  if (Array.isArray(value)) return value.map((item) => strictly(schema.items, item))
  if (kindOf(value) !== "object" || !schema.properties) return value
  assert.deepEqual(new Set(schema.required), new Set(Object.keys(schema.properties)))
  for (const key of Object.keys(value)) assert.ok(schema.properties[key], `${key} is not in the schema`)
  return Object.fromEntries(Object.entries(schema.properties).map(([k, s]) => [k, strictly(s, value[k])]))
}

const strictOf = (body: any) => body.response_format?.json_schema?.schema
/** The shape a one-request answer is held to, wherever its wire puts it; none when it is asked for in words. */
const shapeOf = (body: any) => {
  const [tool] = body.tools ?? []
  const declared = tool?.functionDeclarations?.[0] ?? tool?.function ?? tool
  const config = body.generationConfig
  return (
    strictOf(body) ??
    body.output_config?.format?.schema ??
    config?.responseJsonSchema ??
    config?.responseSchema ??
    declared?.parametersJsonSchema ??
    declared?.parameters ??
    declared?.input_schema
  )
}
/** A stage's answer as its request takes it: a tool's arguments, or JSON. */
const answered = (body: any, value: unknown): Reply => {
  const tools = toolsIn(body)
  const name = tools.includes("commit") ? "commit" : tools.length === 1 ? tools[0] : undefined
  const strict = strictOf(body)
  return name
    ? { toolCalls: [{ id: `done_${crypto.randomUUID().slice(0, 8)}`, name, arguments: value }] }
    : { content: JSON.stringify(strict ? strictly(strict, value) : value) }
}

/** The stages asked in one request here, outside a loop: a story's lab is told so (wire-lab.ts `withLab`), since only a
 *  loop's steps name the conversation to a relay (`prompt_cache_key`). */
export const aside = (raw: string) => ["polish", "theater", "dream", "motifs"].includes(stageOf(raw))

const PACKS: Record<keyof Troupe, readonly string[]> = {
  narrator: ["narrate", "revision"],
  worldkeeper: ["recall", "settlement", "memory", "inspect"],
  sweep: [],
}

/** One request's structured answer is asked for in `way` and in no other. Only a relay is ever asked in words. */
const askedAs = ({ format, body }: Received, way: Structured, effort: Effort, what: string) => {
  const own = way === "json" && format !== "openai-compatible" ? "schema" : way
  // @ai-sdk/anthropic puts a schema that holds itself in a tool
  const how = own === "schema" && format === "anthropic" && what === "record" ? "tool" : own
  assert.equal(toolsIn(body).length, how === "tool" ? 1 : 0, what)
  assert.equal(shapeOf(body) !== undefined, how !== "json", what)
  if (how === "json") {
    assert.deepEqual(body.response_format, { type: "json_object" }, what)
    assert.match(body.messages.at(-1).content, /JSON Schema/, what)
  }
  if (how !== "tool" || format === "gemini") return
  // a relay is never asked to think and to call one tool at once; this Claude takes no forced tool at all
  const choice = body.tool_choice?.type ?? body.tool_choice
  assert.equal(choice === "auto", effort === "high" || format === "anthropic", `${what}: ${JSON.stringify(choice)}`)
}

/** Plays an opening and three turns of one story, every stage open, then has its notes kept. Each stage is an Agent, or
 *  with `direct` answers in one request, asked that way: its notes are then kept again, from among too many to show. */
export const perform = async (lab: Lab, troupe: Troupe, direct?: Structured) => {
  let n = 0
  let dreams = 0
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
        // an Agent looks before it settles
        return direct || raw.includes("look_")
          ? answered(body, { state: { ...SETTLED, people: [STRANGER] }, events: [] })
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
        if (raw.includes("inner: 写出")) return answered(body, { inner: INNER })
        return answered(body, raw.includes("board: 写出") ? { board: BOARD } : { options: OPTIONS })
      case "pick":
        return answered(body, { inspect: [NOTE.key, LONG_NOTES[1].key] })
      case "dream": {
        const kept = direct && dreams++ === 0 ? [NOTE, ...LONG_NOTES] : [NOTE]
        return answered(body, { notes: kept.map((note) => ({ ...note, turnRefs: [1] })) })
      }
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
        packs: Object.fromEntries(PACKS[role as keyof Troupe].map((pack) => [pack, !direct])),
      })
    if (direct)
      for (const known of lib.providers.list())
        lib.providers.put({
          ...known,
          models: known.models.map((m) => ({ ...m, capabilities: { ...m.capabilities, structured: direct } })),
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
      last = lib.session(s).log.head!
    }
    const kept = async () => {
      await act({ kind: "dream", node: last as never })
      const head = lib.session(s).log.nodes.get(last as never)!
      assert.equal(head.dreamt, true)
      assert.equal(lib.session(s).note(last as never, NOTE.key).body, NOTE.body)
      return head
    }
    await act({ kind: "greet" })
    const lines = ["我在亭外等着。", "我敲了敲石桌。", "我把短剑递过去。"]
    for (const line of lines) await act({ kind: "advance", input: { text: line } })
    // what the turn left out stands, a list grew by each turn, and the card's code wrote its own field
    assert.deepEqual(lib.session(s).node(last as never).state, {
      ...STATE.initial,
      ...SETTLED,
      fate: SETTLED.bond + 1,
      people: lines.map(() => STRANGER),
    })
    assert.deepEqual((await kept()).motifs, [MOTIF])
    if (!direct) return
    await act({ kind: "advance", input: { text: "我坐下来。" } })
    await kept()
  })

  const asked = lab.received().map((r) => [stageOf(JSON.stringify(r.body)), r] as const)
  const stages = (Object.keys(ROLE) as Stage[]).filter((stage) => direct || stage !== "pick")
  assert.deepEqual([...new Set(asked.map(([stage]) => stage))].sort(), stages.sort())
  for (const [stage, r] of asked) {
    const { format, effort } = troupe[ROLE[stage]]
    if (direct && stage === "narrate") assert.deepEqual(toolsIn(r.body), [])
    else if (direct) askedAs(r, direct, effort, stage)
    if (direct && stage === "record") assert.doesNotMatch(JSON.stringify(shapeOf(r.body) ?? {}), /"fate"/)
    // a cheap stage left unset is asked for its vendor's least thought (agents/handle.ts), which is no player's setting
    if (ROLE[stage] === "sweep" && !effort) assert.deepEqual([r.format, r.status], [format, 200])
    else thoughtAt(r, format, effort, stage)
  }
  for (let node = 1; node <= last; node++) {
    const turn = await lab.inspect("t.db", "turn", String(node), "--story", String(story), "--full")
    assert.deepEqual([turn.status, turn.troubles], ["generated", []])
    assert.ok(turn.prose.text.includes("城门紧闭。"), "polished")
    assert.doesNotMatch(turn.prose.text, /不是.{0,18}?而是/)
    const fields = JSON.stringify(turn.fields)
    for (const told of [OPTIONS[1], INNER, RUMOUR]) assert.ok(fields.includes(told), fields)
    const phases = turn.calls.map((c: { phase: string }) => c.phase)
    // what the first lookup brought stays, so nothing is left to look up
    for (const phase of [...(node === 1 ? ["lookup"] : []), "narrate", "polish", "record"])
      assert.ok(phases.includes(phase), `${node}: ${phases}`)
  }
}
