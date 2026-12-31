// What a story remembers across its passages (epoch.ts), over real wires: a chapter closes and is dreamt, its chronicle
// stands before the new scene and its words come back whole to a narrator with no tools, then a reset ends that life and
// only the state goes on. Every request that left is read as it left; wire-lab.ts holds each to its vendor's rules.
import assert from "node:assert/strict"
import { describe, test } from "vite-plus/test"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { HatId } from "@effect-tavern/runtime/src/ids.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import { collect } from "./helpers.ts"
import { FORMATS } from "./topology.ts"
import { breakpoints } from "./wire-contract.ts"
import { pair, withLab } from "./wire-lab.ts"

const VOW = "我以灯塔的火起誓，潮水退尽之前绝不离开。"
const ANSWER = "老人把铜铃系在门上，没有应声。\n\n「那就等潮水。」"
const NIGHT = "她吹熄了灯，枕着潮声睡去。"
/** Said to the narrator from outside the scene, by the player and by the card. */
const ASIDES = {
  vow: "旁白之一：写得克制",
  night: "旁白之二：收束这一夜",
  chapter: "段落指示：换一章",
  reset: "段落指示：重来",
}
/** What the dream keeps, answered newest first: it is told in the order it came about. */
const KEPT = {
  vow: "主角在灯塔起誓留守。",
  night: "主角在灯塔睡下。",
  note: "誓言与铜铃的旧事。",
  body: "铜铃是誓言的见证。",
}
const RELIC = "残页三张"
const HAT = {
  id: HatId.make("keeper"),
  name: "Keeper",
  narrate: {
    lead: [{ role: "system", text: "HAT_LEAD" }],
    head: [
      { role: "assistant", text: "HAT_HEAD_SAID" },
      { role: "user", text: "HAT_HEAD_LAST" },
    ],
  },
} as const

type Stage = "dream" | "lookup" | "record" | "narrate"
const stageOf = (raw: string): Stage =>
  raw.includes("long-term notes and optional chronicle")
    ? "dream"
    : raw.includes("Choose context for this turn")
      ? "lookup"
      : raw.includes("<state_schema>")
        ? "record"
        : "narrate"

/** A request's messages after its system text, each as its role and the texts in it; on Claude's wire, with the marks. */
const messagesOf = (format: Format, body: any): { role: string; parts: { text: string; marked: boolean }[] }[] =>
  (format === "gemini" ? body.contents : body.messages).map((m: any) => ({
    role: m.role,
    parts: (typeof m.content === "string" ? [{ text: m.content }] : (m.parts ?? m.content)).map((p: any) => ({
      text: p.text ?? "",
      marked: !!p.cache_control,
    })),
  }))

describe("a chapter is remembered in its own words, and a reset forgets it", () => {
  for (const format of FORMATS)
    test(format, () =>
      withLab(
        "chronicle",
        async (lab) => {
          /** What the next record finds changed; every one after it, nothing. */
          let state: Record<string, unknown> = {}
          let old = -1
          lab.mock.on({ predicate: () => true }, (_req, sent) => {
            const raw = sent!.raw
            const json = (value: unknown) => ({ content: JSON.stringify(value) })
            switch (stageOf(raw)) {
              case "dream":
                if (!raw.includes(VOW)) return json({})
                return json({
                  notes: [{ key: "灯塔/誓言", summary: KEPT.note, body: KEPT.body, turnRefs: [old] }],
                  chronicle: [
                    { text: KEPT.night, turnRefs: [old + 1] },
                    { text: KEPT.vow, turnRefs: [old] },
                  ],
                })
              case "record": {
                const found = state
                state = {}
                return json({ state: found, events: [] })
              }
              case "narrate":
                return { content: raw.includes("睡吧") ? NIGHT : raw.includes(VOW) ? ANSWER : "晨光照进来。" }
              case "lookup": {
                const tool = (name: string, args: object) => ({
                  toolCalls: [{ id: `look_${lab.received().length}`, name, arguments: JSON.stringify(args) }],
                })
                if (!raw.includes("还记得")) return tool("commit", { deliver: [] })
                // asked to remember, in either life it searches, then hands on the old turn, then gives up
                const tried = new Set(raw.match(/look_\d+/g)).size
                if (!tried) return tool("history_search", { query: "起誓" })
                return tool("commit", { deliver: [], ...(tried === 1 && { historyRefs: [old] }) })
              }
            }
          })
          /** What was asked since the last time, by stage. */
          let read = 0
          const asked = () => {
            const now = lab.received().slice(read)
            read += now.length
            const of = (stage: Stage) => now.filter((r) => stageOf(JSON.stringify(r.body)) === stage).map((r) => r.body)
            return { lookup: of("lookup"), narrate: of("narrate"), record: of("record"), dream: of("dream") }
          }

          await lab.boot(undefined, async (_base, lib, data) => {
            data.hats.put(HAT)
            const model = { model: pair(format) }
            lib.agents.set("builtin:narrator", {
              works: { narrate: { ...model, hat: HAT.id } },
              packs: { narrate: false },
            })
            lib.agents.set("builtin:worldkeeper", {
              works: { lookup: model, record: model, dream: model, dreamPick: model },
              packs: { recall: true, settlement: false, memory: false },
            })
            const { id } = lib.cards.create()
            const set = (path: string, value: unknown) => ({ op: "replace" as const, path, value })
            lib.cards.save(id, {
              ...lib.cards.get(id),
              title: "灯塔",
              fiction: [{ id: "setting", text: "CARD_SETTING" }],
              greetings: [{ text: "雾起了。" }],
              lore: [
                {
                  id: "lamp",
                  title: "灯塔",
                  summary: "灯塔的来历",
                  layers: ["灯塔建于百年前。"],
                  activation: "on_demand",
                },
              ],
              state: {
                schema: {
                  type: "object",
                  properties: { clock: { type: "integer" }, omen: { type: "string" }, relic: { type: "string" } },
                  required: ["clock", "omen", "relic"],
                },
                initial: { clock: 7, omen: "平静", relic: "无" },
              },
              passages: [
                {
                  when: { path: "clock", op: "gte", value: 24 },
                  note: ASIDES.chapter,
                  boundary: "chapter",
                  patches: [set("/clock", 7)],
                },
                {
                  when: { path: "omen", is: "血月" },
                  note: ASIDES.reset,
                  boundary: "reset",
                  patches: [set("/omen", "平静")],
                },
              ],
              pipeline: {
                lookup: true,
                narrate: true,
                record: true,
                dream: true,
                offstage: true,
                theater: false,
                polish: false,
              },
            })
            const s = lib.stories.create(id)
            const path = () => data.store<Turn>(s).read()!.nodes
            const play = async (text: string, note?: string) => {
              const input = { text, ...(note && { note }) }
              const events = await collect(lib.submit(s, { kind: "advance", input }))
              assert.deepEqual(
                events.filter((e) => e.kind === "error"),
                [],
              )
              return path().at(-1)!
            }
            const vow = await play(VOW, ASIDES.vow)
            old = vow.id
            state = { clock: 24, relic: RELIC }
            const before = asked()
            assert.equal(before.narrate.length, 1)

            // ── the night, and the chapter it closes ──
            const chapter = await play("睡吧。", ASIDES.night)
            assert.equal(chapter.boundary, "chapter")
            for (let i = 0; !path().some((t) => t.dreamt); i++) {
              assert.ok(i < 400, "the chapter was never dreamt")
              await new Promise((r) => setTimeout(r, 5))
            }
            const closing = asked()
            assert.equal(closing.dream.length, 1)
            const dreamt = JSON.stringify(closing.dream[0])
            for (const seen of [VOW, "那就等潮水", NIGHT, "晨光照进来。"]) assert.ok(dreamt.includes(seen), seen)
            for (const aside of Object.values(ASIDES)) assert.ok(!dreamt.includes(aside), aside)
            // the narrator, for whom they are meant, was given each
            const directed = JSON.stringify([before.narrate, closing.narrate])
            for (const aside of [ASIDES.vow, ASIDES.night, ASIDES.chapter]) assert.ok(directed.includes(aside), aside)

            // ── the new chapter reaches back ──
            const recalled = await play("你还记得吗？")
            assert.deepEqual([recalled.recalledHistory, recalled.boundary], [[old], undefined])
            const chapterTwo = asked()
            const [narrate] = chapterTwo.narrate
            const all = messagesOf(format, narrate).flatMap((m) => m.parts.map((p) => ({ ...p, role: m.role })))
            const head = all.findIndex((p) => p.text === "HAT_HEAD_LAST")
            const [last, chronicle] = all.slice(head)
            assert.deepEqual([last.role, chronicle.role], ["user", "user"])
            assert.match(chronicle.text, new RegExp(`^<chronicle>[^]*${KEPT.vow}\\n\\n${KEPT.night}\\n</chronicle>$`))
            if (format === "anthropic") {
              assert.ok(last.marked, "the head is still cached to its own last word")
              assert.ok(breakpoints(narrate) <= 4)
            }
            const material = all.map((p) => p.text).join("\n")
            const [passage = ""] = /<recalled_history>[^]*<\/recalled_history>/.exec(material) ?? []
            assert.ok(passage.includes(`Player's line: ${VOW}\n\n${ANSWER}`), passage)
            assert.equal(material.split(VOW).length, 2, "the vow is there once")
            assert.ok(material.indexOf(chronicle.text) < material.indexOf("晨光照进来。"))
            assert.ok(material.indexOf("晨光照进来。") < material.indexOf(passage))
            assert.ok(!material.includes(ASIDES.vow))

            // ── the reset, and the first line of the life after it ──
            state = { omen: "血月" }
            const reset = await play("月亮红了。")
            assert.equal(reset.boundary, "reset")
            const turned = asked()
            const morning = await play("你还记得吗？")
            assert.deepEqual([morning.recalledHistory, morning.boundary], [undefined, undefined])
            const after = asked()
            await collect(lib.submit(s, { kind: "dream", node: morning.id }))
            const { dream } = asked()
            assert.equal(dream.length, 1)
            assert.ok(!JSON.stringify(dream).includes(ASIDES.reset))
            const life = { lookup: [...after.lookup], narrate: [turned.narrate.at(-1), ...after.narrate] }
            assert.deepEqual([life.lookup.length, life.narrate.length], [3, 2], "the old turn is refused it")
            for (const body of [...life.lookup, ...life.narrate, ...after.record, ...dream]) {
              const text = JSON.stringify(body)
              for (const gone of [VOW, "那就等潮水", NIGHT, "月亮红了", ...Object.values(KEPT), "灯塔/誓言"])
                assert.ok(!text.includes(gone), `${stageOf(text)}: ${gone}`)
              assert.ok(!/<chronicle>\\n|<recalled_history>\\n/.test(text))
            }
            for (const body of life.narrate) assert.ok(JSON.stringify(body).includes(RELIC), "what it holds goes on")
          })
          assert.ok(lab.received().every((r) => r.status === 200))
        },
        // the lookup is the one loop here: a single request names no conversation to a relay
        (raw) => stageOf(raw) !== "lookup",
      ),
    )
})
