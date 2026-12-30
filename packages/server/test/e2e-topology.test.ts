// The app's ways of asking a model, with the vendors mixed in every order (topology.ts, topology-story.ts): a conversation
// with all its tools, free chat, the workshop, a story's turn in loops and in single requests. The grids put each vendor at each effort in each place; the walks draw their shape
// from a seed, printed, and `TOPOLOGY_SEED=<it>` plays the same walks again.
import assert from "node:assert/strict"
import { decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { ModelId } from "@effect-tavern/runtime/src/ids.ts"
import { scaffold } from "@effect-tavern/runtime/support/author.ts"
import { describe, test } from "vite-plus/test"
import { post } from "./chat-driver.ts"
import { choices, converse, EFFORTS, FORMATS, NESTED, TOOLS, type Move, type Tool } from "./topology.ts"
import { aside, perform } from "./topology-story.ts"
import { pair, PAIRS, withLab } from "./wire-lab.ts"
import { onWorks } from "@effect-tavern/runtime/support/wearing.ts"

const seed = Number(process.env.TOPOLOGY_SEED ?? crypto.getRandomValues(new Uint32Array(1))[0])
const WALKS = 3
console.info(`e2e-topology: TOPOLOGY_SEED=${seed}`)

const WAYS = ["schema", "tool", "json"] as const
const all = Object.keys(TOOLS) as Tool[]
/** Rows of a Latin square: each vendor and each effort once in every column, and every pair of them once in the grid. */
const grid = FORMATS.flatMap((_, f) =>
  EFFORTS.map((_, e) => ({
    format: (i: number) => FORMATS[(f + i) % 3],
    effort: (i: number) => EFFORTS[(e + i) % 3],
  })),
)

describe.concurrent("a conversation", () => {
  for (const { format, effort } of grid)
    test(`${format(0)} at ${effort(0)}: every tool, then the past revised under the other vendors`, () =>
      withLab("grid", (lab) =>
        converse(
          lab,
          [
            {
              kind: "send",
              format: format(0),
              effort: effort(0),
              calls: [
                ["world_holds", "world_patch"],
                ["prompt_preview", "code_run"],
                ["mcp__harbor__tide", "ask_user"],
              ],
            },
            { kind: "send", format: format(1), effort: effort(1), calls: [["world_holds"]] },
            { kind: "send", format: format(2), effort: effort(2), calls: [] },
            { kind: "edit", at: 1, format: format(2), effort: effort(0), calls: [["code_run", "world_holds"]] },
            { kind: "retry", at: 2, format: format(0), effort: effort(1), calls: [] },
            { kind: "edit", at: 0, format: format(1), effort: effort(2), calls: [all.slice(0, 3)] }, // the first line of all
            { kind: "send", format: format(2), effort: effort(0), calls: [["ask_user"]] },
          ],
          format(1),
          true,
        ),
      ))

  for (let walk = 0; walk < WALKS; walk++)
    test(`walk ${walk} of seed ${seed}`, () => {
      const { below, one } = choices(seed + walk)
      const move = (kind: Move["kind"]): Move => ({
        kind,
        at: below(8),
        format: one(FORMATS),
        effort: one(EFFORTS),
        calls: Array.from({ length: below(4) }, () => all.filter(() => below(3) === 0)).filter((step) => step.length),
      })
      const moves = [move("send"), ...Array.from({ length: 7 }, () => move(one(["send", "edit", "retry"])))]
      return withLab("walk", (lab) => converse(lab, moves, one(FORMATS), true))
    })
})

/** What free chat may ask of sampling. This Claude takes none: @ai-sdk/anthropic leaves a knob out of its request. */
const KNOBS = { temperature: 0.7, topP: 0.9 }

describe.concurrent("free chat", () => {
  for (const { format, effort } of grid)
    test(`${format(0)} at ${effort(0)}: sent, revised and asked again under the other vendors`, () =>
      withLab("play", (lab) => {
        const move = (kind: Move["kind"], i: number, at?: number): Move => {
          const knobs = i % 2 === 0 && format(i) !== "anthropic"
          return {
            kind,
            format: format(i),
            effort: effort(i),
            calls: [],
            ...(at !== undefined && { at }),
            ...(knobs && { sampling: KNOBS }),
          }
        }
        const back = { ...move("send", 0), sampling: undefined }
        return converse(
          lab,
          [
            move("send", 0),
            move("send", 1),
            back,
            move("edit", 2, 1),
            move("retry", 1, 2),
            move("edit", 0, 0),
            move("send", 2),
          ],
          format(1),
          false,
        )
      }))
})

describe.concurrent("a story asked in single requests", () => {
  // each vendor keeps the world in each of the three ways, thinking when it is asked through a tool
  for (const [i, { format, effort }] of grid.entries())
    test(`narrator ${format(0)}, worldkeeper ${format(1)} at ${effort(1)}, asked by ${WAYS[i % 3]}`, () =>
      withLab(
        "direct",
        (lab) =>
          perform(
            lab,
            {
              narrator: { format: format(0), effort: effort(0) },
              worldkeeper: { format: format(1), effort: effort(1) },
              sweep: { format: format(2), effort: effort(2) },
            },
            WAYS[i % 3],
          ),
        () => true,
      ))
})

describe.concurrent("a story", () => {
  // each vendor in each role, and in each role at each effort
  for (const { format, effort } of grid)
    test(`narrator ${format(0)} at ${effort(0)}, worldkeeper ${format(1)}, sweep ${format(2)}`, () =>
      withLab(
        "troupe",
        (lab) =>
          perform(lab, {
            narrator: { format: format(0), effort: effort(0) },
            worldkeeper: { format: format(1), effort: effort(1) },
            sweep: { format: format(2), effort: effort(2) },
          }),
        aside,
      ))

  for (let walk = 0; walk < WALKS; walk++)
    test(`cast ${walk} of seed ${seed}`, () => {
      const { one } = choices(seed + 1000 + walk)
      const cast = () => ({ format: one(FORMATS), effort: one(EFFORTS) })
      return withLab("cast", (lab) => perform(lab, { narrator: cast(), worldkeeper: cast(), sweep: cast() }), aside)
    })
})

const card = decodeCard(Bun.YAML.parse(scaffold("workshop")))
const state = {
  schema: { type: "object", properties: { a: { type: "integer", minimum: 0, maximum: 10 } }, required: ["a"] },
  initial: { a: 2 },
}
const outputs = {
  compile: { state, over: NESTED, bindings: [{ to: "fiction.setting.when", when: NESTED }] },
  sort: [{ paragraphs: [0], to: "fiction.harbor" }],
  review: [{ rule: "review:consistency", level: "warn", path: "fiction.setting", message: "两处说法不一。" }],
}
const inputs = {
  compile: { card, select: ["fiction.setting"], intent: "写出结局的条件" },
  sort: { card, source: "渡口的灯从不熄。" },
  review: { card },
}

describe.concurrent("the workshop", () => {
  for (const format of FORMATS)
    for (const structured of ["schema", "tool"] as const)
      test(`${format} answers compile, sort and review as a ${structured}`, () =>
        withLab(
          "workshop",
          async (lab) => {
            let answer: unknown
            const asked: string[][] = []
            lab.mock.on({ predicate: () => true }, (_req, sent) => {
              const body = sent!.body as any
              const [tool] = (body.tools ?? []).map(
                (t: any) => t.functionDeclarations?.[0].name ?? t.function?.name ?? t.name,
              ) as string[]
              asked.push(tool ? [tool] : [])
              // a tool takes an object: a list goes in under the name its schema gives it
              const schema = tool && (body.tools[0].input_schema ?? body.tools[0].function?.parameters)
              const [wrap] = Array.isArray(answer) && schema?.type === "object" ? Object.keys(schema.properties) : []
              const value = wrap ? { [wrap]: answer } : answer
              return (
                tool
                  ? { toolCalls: [{ id: `out_${asked.length}`, name: tool, arguments: value }] }
                  : { content: JSON.stringify(value) }
              ) as never
            })
            await lab.boot(undefined, async (base, lib) => {
              const { provider, model } = PAIRS[format]
              const known = lib.providers.list().find((p) => p.id === provider)!
              lib.providers.put({
                ...known,
                models: [{ id: ModelId.make(model), capabilities: { structured } }],
              })
              for (const effort of EFFORTS) {
                lib.agents.set(
                  "builtin:author",
                  onWorks("builtin:author", { model: pair(format), ...(effort && { effort }) }),
                )
                const run = async (operation: keyof typeof outputs) => {
                  answer = outputs[operation]
                  const res = await post(`${base}/author/${operation}`, inputs[operation])
                  assert.equal(res.status, 200, await res.clone().text())
                  return await res.json()
                }
                const compiled = await run("compile")
                assert.deepEqual([compiled.candidate.state, compiled.candidate.over], [state, NESTED])
                assert.deepEqual(compiled.candidate.fiction.find((f: any) => f.id === "setting").when, NESTED)
                assert.equal((await run("sort")).candidate.fiction.at(-1).text, "渡口的灯从不熄。")
                assert.deepEqual((await run("review")).diagnostics, outputs.review)
              }
            })
            const sent = lab.received()
            assert.ok(sent.length >= 9 && sent.every((r) => r.status === 200 && r.format === format))
            if (structured === "tool")
              assert.ok(
                asked.every(([tool]) => tool),
                "asked as a tool",
              )
          },
          () => true,
        ))
})
