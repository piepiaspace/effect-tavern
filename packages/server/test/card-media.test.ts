// Two cards beside a player whose media companions are set up in full, a real store and a real outside server under
// them: life-of-pi, which asks for no media and is given none, and the letters of stream-letters, whose own companion
// draws what a letter describes and whose view puts it under that letter alone.
import { test, vi } from "vite-plus/test"
import assert from "node:assert/strict"
import { readerLine, type TurnMedia } from "@effect-tavern/runtime/src/frontend/history.ts"
import { projectFrontendSnapshot } from "@effect-tavern/runtime/src/frontend/project.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { readCard } from "@effect-tavern/runtime/support/author.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import type { FakeCall } from "@effect-tavern/provider"
import { call } from "./chat-driver.ts"
import { collect, withTempDir } from "./helpers.ts"
import { commits, ILLUSTRATOR, made, PAINT, said, sees, SPEAK, staged, VOICE } from "./media-studio.ts"
import { openPage } from "./view-page.ts"

const root = new URL("../../../", import.meta.url)
const lifeOfPi = await readCard(new URL("samples/life-of-pi/life-of-pi.yaml", root))
const letters = await readCard(new URL("skills/card-author/examples/stream-letters.yaml", root))
const SKETCHER = `card:${letters.id}:sketcher`

test("a player's companions, set up in full, make nothing for a card they are not mounted on, and its day goes by", () =>
  withTempDir("media-pi-", async (dir) => {
    let clock = 0
    const t = await staged(
      dir + "/db",
      (o) =>
        made(o)
          ? commits(
              sees(o, PAINT)
                ? { illustrations: [{ mediaRef: "media:1", afterParagraph: 1 }] }
                : { audio: [{ mediaRef: "media:1" }] },
            )
          : call(sees(o, PAINT) ? PAINT : SPEAK, { subjects: ["asgard"] }, "make"),
      {
        of: lifeOfPi,
        grants: { [ILLUSTRATOR]: ["paint"], [VOICE]: ["speak"] },
        mounted: [],
        narrate: (o) => {
          const doc = readStage(o)
          return doc.phase === "narrate"
            ? { text: "小派把收音机拧到最响。\n\n“听，创世之初的沙沙声。”" }
            : defaultAnswer(doc, { state: { 钟点: clock } })
        },
      },
    )
    try {
      const path = () => Log.path(t.lib.session(t.story).log).map((n) => t.lib.session(t.story).node(n.id))
      const clocks = () => path().map((n) => (n.state as { 钟点: number }).钟点)
      clock = 11
      await t.turn("出门走走。")
      clock = 9
      await t.turn("再坐一会儿。")
      assert.deepEqual(clocks(), [7, 11, 12], "the clock never goes back: the card's logic moves it on")
      clock = 24
      const midnight = await t.turn("一直聊到零点。")
      const head = path().at(-1)!
      assert.equal(head.id, midnight)
      assert.equal(t.told(midnight), t.told(path()[0].id), "the same morning")
      assert.deepEqual(head.state, {
        钟点: 7,
        今日试探: 0,
        闪断冷却: "平稳",
        裂隙: 0,
        往日: ["平常"],
        残留: [],
      })
      assert.equal(t.making(), undefined)
      assert.equal(t.asked.length, 0)
      assert.ok(!t.remote.requests.some((r) => r.body.includes('"tools/call"')))
      assert.deepEqual(t.blobs(), [])

      // what was set up does work: the player's own ask has it make both
      const day = path()[1].id
      await collect(t.lib.submit(t.story, { kind: "media", node: day }))
      await t.settled()
      assert.deepEqual([t.shown(day)?.illustrations?.length, t.shown(day)?.audio?.length], [1, 1])
    } finally {
      await t.end()
    }
  }))

const SHELL = `陈默：

海胆壳是灰紫色的，晒了三天褪成了灰白，对着光能看见上面一圈圈的小孔，像谁拿针扎过。

苏禾
十一月八日`
const FOGHORN = `陈默：

雾笛的声音说不太清。很低，长长的一声，尾巴往下沉。

苏禾
十一月十九日`

test("a letter's sketch and voice land, are made again and are taken off under that letter alone, the reader where they were", () =>
  withTempDir("media-letters-", async (dir) => {
    let painted = 0
    const t = await staged(
      dir + "/db",
      (o) => {
        if (sees(o, SPEAK))
          return made(o)
            ? commits({ audio: [{ mediaRef: "media:1", label: "回信" }] })
            : call(SPEAK, { subjects: ["reply"] }, "speak")
        // a letter with nothing in it to draw goes without
        if (!said(o).includes("海胆壳是灰紫色的")) return commits({})
        return made(o)
          ? commits({
              illustrations: [{ mediaRef: "media:1", afterParagraph: 2, label: "灰白的海胆壳", aspect: "3 / 4" }],
            })
          : call(PAINT, { subjects: [`shell ${++painted}`] }, "paint")
      },
      {
        of: letters,
        grants: { [SKETCHER]: ["paint"], [VOICE]: ["speak"] },
        mounted: [],
        narrate: (o: FakeCall) => {
          const doc = readStage(o)
          if (doc.phase === "narrate") return { text: said(o).includes("雾笛是什么声音") ? FOGHORN : SHELL }
          return defaultAnswer(doc, { state: { postmark: "十一月八日 · 起雾" }, enclosed: [] })
        },
      },
    )
    try {
      const shell = await t.turn("你捡到的海胆壳是什么颜色的？")
      const fog = await t.turn("雾笛是什么声音？我想听。")
      assert.equal(t.asked.length, 0, "the letters go on with nobody to draw them")

      const view = letters.views![0]
      const media: TurnMedia = { address: (path) => `https://app.test${path}` }
      const snapshot = () => {
        const { nodes, head, revision } = t.lib.session(t.story).timeline()
        const byId = new Map(nodes.map((n) => [n.id, n]))
        const path = []
        for (let n = byId.get(head!); n; n = byId.get(n.parent!)) path.unshift(n)
        const { line } = readerLine(path, undefined, media)
        return projectFrontendSnapshot({
          view,
          latest: true,
          interactive: true,
          status: { phase: "idle", busy: false, streaming: false, runId: null },
          revision,
          state: path.at(-1)!.state,
          turn: line.at(-1)!,
          history: line,
          names: letters.names,
        })
      }
      const opened: string[][] = []
      const page = openPage(view, snapshot(), "letters", { onLightbox: (role, item) => void opened.push([role, item]) })
      const [opening, first, second] = page.rows.children
      assert.equal(page.rows.children.length, 3)
      const letter = first.querySelector(".body")
      const words = [opening, first, second].map((row) => row.textContent)

      // the reader is on the last letter; what lands under the one above moves nothing on their screen
      page.scroller.scrollTop = page.scroller.scrollHeight
      const reading = second.getBoundingClientRect().top
      const settled = async (done: () => void) => {
        await t.settled()
        page.host.pushSnapshot("update", snapshot())
        await vi.waitFor(done)
        assert.deepEqual(page.rows.children, [opening, first, second], "no letter is drawn anew")
        assert.equal(first.querySelector(".body"), letter)
        assert.equal(second.getBoundingClientRect().top, reading)
        assert.deepEqual([opening.textContent, second.textContent], [words[0], words[2]])
      }
      const ask = (command: object) => collect(t.lib.submit(t.story, { kind: "media", node: shell, ...command }))
      const hash = (kind: "illustrations" | "audio") => {
        const [item] = t.shown(shell)![kind]!
        assert.ok("hash" in item)
        return item
      }

      await ask({ agent: SKETCHER })
      await settled(() => assert.equal(first.querySelectorAll("img").length, 1))
      const [img] = first.querySelectorAll("img")
      const drawn = hash("illustrations")
      assert.equal(img.getAttribute("src"), `https://app.test/__media/${drawn.hash}.png`)
      assert.equal(img.style["aspectRatio"], "3 / 4", "its box is the picture's before it loads")
      assert.equal(first.querySelector("figcaption").textContent, "灰白的海胆壳")
      first.querySelector(".sketch").querySelector("button").click()
      await vi.waitFor(() => assert.deepEqual(opened, [[SKETCHER, drawn.itemId]]))

      await ask({ agent: VOICE })
      await settled(() => assert.equal(first.querySelectorAll("audio").length, 1))
      const [audio] = first.querySelectorAll("audio") as unknown as (HTMLAudioElement & {
        attributes: Map<string, string>
      })[]
      assert.deepEqual([audio.controls, audio.preload, audio.autoplay], [true, "none", undefined], "played by hand")
      const heard = audio.getAttribute("src")

      await ask({ item: drawn.itemId })
      await settled(() => assert.notEqual(img.getAttribute("src"), `https://app.test/__media/${drawn.hash}.png`))
      assert.equal(first.querySelectorAll("img")[0], img, "made again in its place")
      assert.equal(img.getAttribute("src"), `https://app.test/__media/${hash("illustrations").hash}.png`)
      assert.equal((first.querySelectorAll("audio") as unknown[])[0], audio)
      assert.equal(audio.getAttribute("src"), heard)

      await collect(t.lib.submit(t.story, { kind: "removeMedia", node: shell, itemId: drawn.itemId }))
      await settled(() => assert.equal(first.querySelectorAll("img").length, 0))
      assert.equal((first.querySelectorAll("audio") as unknown[])[0], audio)
      await collect(t.lib.submit(t.story, { kind: "removeMedia", node: shell, itemId: hash("audio").itemId }))
      await settled(() => assert.equal(first.querySelectorAll("audio").length, 0))
      assert.equal(first.textContent, words[1])

      // the letter about a sound asks nothing of the painter, and no prose was touched for any of it
      await collect(t.lib.submit(t.story, { kind: "media", node: fog, agent: SKETCHER }))
      await t.settled()
      assert.equal(t.shown(fog), undefined)
      assert.equal(painted, 2)
      assert.deepEqual([t.told(shell), t.told(fog)], [SHELL, FOGHORN])
      assert.match(said(t.asked[0]), /一封信至多一张/)
      assert.doesNotMatch(said(t.asked[0]), /\{\{/, "a role's own words are not filled: the card writes the name out")
      page.host.close()
    } finally {
      await t.end()
    }
  }))
