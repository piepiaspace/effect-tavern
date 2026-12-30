// A turn's media companions in the reader (#382), in the whole App over a real library, a real MCP server whose tools
// answer when the fixture says (test/ui.ts) and a scripted model: the turn is over and the next is written while a
// picture is drawn, each companion's work is one quiet line with its own way out, what it made stands in the prose and
// under it, and one item is made again, or that given up, with the rest as it was.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { type NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { App } from "../src/App.tsx"
import { registry } from "../src/atom.ts"
import { t } from "../src/i18n.ts"
import { making } from "../src/library.ts"
import { boot, openStory } from "../src/pages.ts"
import { page } from "../src/tab-state.ts"
import { log, working } from "../src/turn-state.ts"
import { fetchStories } from "../src/wire.ts"
import { strayCorners } from "./corners.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { overreach, pointerCursors, ragged } from "./reach.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check, post }) => {
  globalThis.fetch = tracked(post)
  const story = StoryId.make(Number(await (await post("/__fixture/story")).text()))
  const tools = (to: "hold" | "answer") => post(`/__fixture/tools?${to}`, { method: "POST" })
  await boot()
  render(() => <App />, document.getElementById("root")!)
  touch()
  await openStory(story)
  await until(() => registry.get(page) === "reader")
  await quiet()

  const agent = createAgent({ allow: () => true })
  const illustrator = t("agents.illustrator")
  const voice = t("agents.voice")
  const at = (node: NodeId) => document.querySelector<HTMLElement>(`#node-${node}`)!
  const all = <T extends HTMLElement>(root: ParentNode, selector: string) => [...root.querySelectorAll<T>(selector)]
  const named = (label: string, root: ParentNode = document) =>
    all<HTMLButtonElement>(root, "button").find((el) => el.getAttribute("aria-label") === label)
  const press = async (label: string, root?: ParentNode) => {
    if (!(await until(() => named(label, root)))) throw new Error(`no key named ${label}`)
    named(label, root)!.click()
  }
  const lines = (node: NodeId) => all(at(node), ".turn-making").map((el) => el.innerText.replace(/\s+/g, " ").trim())
  const cancelOf = (name: string) => `${t("common.cancel")} · ${t("readings.making", { name })}`
  const pictures = (node: NodeId) => all<HTMLImageElement>(at(node), ".illust[data-state=ready] img")
  const advance = async (text: string) => {
    const before = registry.get(log).head
    const box = document.querySelector<HTMLTextAreaElement>(".composer textarea:not(.note)")!
    box.value = text
    box.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await until(() => named(t("composer.send"))?.disabled === false)
    named(t("composer.send"))?.click()
    check(await until(() => registry.get(log).head !== before && !registry.get(working)), `"${text}" settles`)
    return registry.get(log).head!
  }
  const measure = (what: string) => {
    for (const stray of [...strayCorners(), ...overreach(), ...ragged(), ...pointerCursors()])
      check(false, `${what}: ${stray}`)
    for (const el of agent.snapshot().filter((x) => !x.offPage)) check(el.label, `${what}: ${el.ref} has no name`)
    const wide = document.documentElement.scrollWidth
    check(wide <= innerWidth, `${what} stays in its column: ${wide} in ${innerWidth}`)
  }

  // ── the turn is over while its picture is drawn ──
  await tools("hold")
  const first = await advance("抬头看。")
  await fetchStories()
  if (!(await until(() => lines(first).length === 2)))
    throw new Error(
      `each companion at work says so: ${lines(first).join("; ")} of ${JSON.stringify(registry.get(making))}`,
    )
  await (await post("/__fixture/reached")).text()
  await fetchStories()
  check(
    await until(() => lines(first)[0]?.includes("Paint a scene") && lines(first)[1]?.includes("Speak a line")),
    `and what it waits on: ${lines(first).join("; ")}`,
  )
  check(
    lines(first)[0]?.startsWith(t("readings.making", { name: illustrator })) &&
      lines(first)[1]?.startsWith(t("readings.making", { name: voice })),
    `by name, in their order: ${lines(first).join("; ")}`,
  )
  measure("two at work")
  const second = await advance("继续走。")
  await fetchStories()
  check(second !== first && at(second), "the next turn is taken and written meanwhile")
  check(!pictures(first).length, "with nothing drawn yet")
  await press(cancelOf(illustrator), at(second))
  check(
    await until(() => lines(second).length === 1 && lines(second)[0].startsWith(t("readings.making", { name: voice }))),
    `one is given up and the other goes on: ${lines(second).join("; ")}`,
  )

  // ── what they made lands by itself, where it belongs ──
  await tools("answer")
  check(await until(() => pictures(first).length === 1, 20_000), "the picture lands without being asked after")
  check(await until(() => !registry.get(making).length), "nobody is at work any more")
  await quiet()
  const [picture] = pictures(first)
  const block = picture.closest(".illust")!
  check(picture.getAttribute("src")?.startsWith("/__media/"), "it is served from the store")
  check(picture.getAttribute("alt") === "江边的灯", `it is named by what it shows: ${picture.getAttribute("alt")}`)
  check(
    !!block.previousElementSibling?.textContent?.startsWith("第一段") &&
      !!block.nextElementSibling?.textContent?.startsWith("第二段"),
    "it stands after the paragraph it was given",
  )
  const sound = () => at(first).querySelector<HTMLAudioElement>(".turn-sound audio")
  check(await until(() => (sound()?.duration ?? 0) > 0), "the sound loads under the prose")
  check(named(`${t("externalMcp.play")} · 船夫的话`, at(first)), "and is played by name")
  check(!lines(first).length && !pictures(second).length, "no line is left, and what was given up made nothing")
  measure("with both made")
  block.querySelector<HTMLElement>(".media-hit")!.click()
  check(await until(() => document.querySelector(".lightbox[data-open]")), "the picture opens in the lightbox")
  await until(() => ((history.state as { back?: number } | null)?.back ?? 0) > 0)
  history.back()
  check(await until(() => !document.querySelector(".lightbox[data-open]")), "and closes")
  await quiet()

  // ── one made again: the old one stands until the new one is there ──
  const again = t("readings.makeAgain", { name: illustrator })
  const src = () => pictures(first)[0]?.getAttribute("src")
  const was = src()
  await tools("hold")
  await press(again, at(first))
  check(await until(() => lines(first).length === 1), "its redrawing says so")
  check(named(again, at(first))?.disabled && src() === was, "its die rests and the old one still stands")
  check(!named(t("readings.makeAgain", { name: voice }), at(first))?.disabled, "the sound's own die is free")
  await press(cancelOf(illustrator), at(first))
  check(await until(() => !lines(first).length), "given up, the line goes")
  check(src() === was && !named(again, at(first))?.disabled, "and the old one is as it was")
  await tools("answer")
  await press(again, at(first))
  check(await until(() => src() && src() !== was), "made again, the new one takes its place")
  check(pictures(first).length === 1 && !!sound(), "alone, with the sound untouched")

  // ── asked for on a turn that has none, from its own menu ──
  await until(() => !registry.get(making).length)
  await quiet()
  const more = () => all(document, "button[aria-haspopup=menu]").find((el) => el.ariaLabel === stages)
  const stages = t("readings.stagesOf", { n: 3 })
  check(
    await until(more),
    `the turn has a menu: ${all(document, "[aria-haspopup=menu]")
      .map((el) => el.ariaLabel)
      .join()}`,
  )
  more()?.click()
  const item = () =>
    all(document, ".popup-list[data-open] .item").find(
      (el) => el.textContent?.trim() === t("readings.make", { name: illustrator }),
    )
  check(await until(item), "a turn's menu offers what its companions can make")
  item()?.click()
  check(await until(() => pictures(second).length === 1), "and it is made")
  await quiet()
  measure("at the end")
})
