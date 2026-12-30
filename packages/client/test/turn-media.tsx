// A turn's media companions in the reader (#382), in the whole App over a real library, a real MCP server whose tools
// answer when the fixture says (test/ui.ts) and a scripted model: the turn is over and the next is written while a
// picture is drawn, each companion's work is one quiet line with its own way out, what it made stands in the prose and
// under it, one item is made again, given up or taken off its turn with the rest as it was, and a run that failed says so
// with the way on.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { type NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { App } from "../src/App.tsx"
import { registry } from "../src/atom.ts"
import { t } from "../src/i18n.ts"
import { agents, making } from "../src/library.ts"
import { boot, open, openStory } from "../src/pages.ts"
import { page } from "../src/tab-state.ts"
import { log, openStreams, working } from "../src/turn-state.ts"
import { fetchStories } from "../src/wire.ts"
import { strayCorners } from "./corners.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { rolesOn } from "./fixtures.ts"
import { overreach, pointerCursors, ragged } from "./reach.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check, post }) => {
  globalThis.fetch = tracked(post)
  const story = StoryId.make(Number(await (await post("/__fixture/story")).text()))
  const tools = (to: "hold" | "answer" | "fail") => post(`/__fixture/tools?${to}`, { method: "POST" })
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
  // the greeting is the first turn
  const turnOf = (n: number) => t("readings.turnOf", { n })
  const pictureOf = (n: number) => t("readings.pictureOf", { n, i: 1 })
  const soundOf = (n: number) => t("readings.soundOf", { n, i: 1 })
  const cancelOf = (what: string, name: string) =>
    [t("common.cancel"), what, t("readings.making", { name })].join(" · ")
  const distinct = (what: string) => {
    const keys = all(document, ".illust button, .turn-media button, .settlement button").map((el) => el.ariaLabel)
    for (const key of new Set(keys))
      check(keys.filter((other) => other === key).length === 1, `${what}: two keys are named ${key}`)
  }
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
  await press(cancelOf(turnOf(3), illustrator), at(second))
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
  check(named(`${t("externalMcp.play")} · ${soundOf(2)} · 船夫的话`, at(first)), "and is played by name")
  check(!lines(first).length && !pictures(second).length, "no line is left, and what was given up made nothing")
  measure("with both made")
  block.querySelector<HTMLElement>(".media-hit")!.click()
  check(await until(() => document.querySelector(".lightbox[data-open]")), "the picture opens in the lightbox")
  await until(() => ((history.state as { back?: number } | null)?.back ?? 0) > 0)
  history.back()
  check(await until(() => !document.querySelector(".lightbox[data-open]")), "and closes")
  await quiet()

  // ── one made again: the old one stands until the new one is there ──
  const again = t("readings.makeAgain", { name: pictureOf(2) })
  const src = () => pictures(first)[0]?.getAttribute("src")
  const was = src()
  await tools("hold")
  await press(again, at(first))
  check(await until(() => lines(first).length === 1), "its redrawing says so")
  check(named(again, at(first))?.disabled && src() === was, "its die rests and the old one still stands")
  check(
    named(t("readings.makeAgain", { name: soundOf(2) }), at(first))?.disabled === false,
    "the sound's own die is free",
  )
  await press(cancelOf(pictureOf(2), illustrator), at(first))
  check(await until(() => !lines(first).length), "given up, the line goes")
  check(src() === was && !named(again, at(first))?.disabled, "and the old one is as it was")
  await tools("answer")
  await press(again, at(first))
  check(await until(() => src() && src() !== was), "made again, the new one takes its place")
  check(pictures(first).length === 1 && !!sound(), "alone, with the sound untouched")

  // ── asked for on a turn that has none, from its own menu, while another turn is being written ──
  await until(() => !registry.get(making).length)
  await quiet()
  registry.set(openStreams, 1)
  const outputs = t("readings.asideOf", { n: 3 })
  const more = () =>
    all<HTMLButtonElement>(document, "button[aria-haspopup=menu]").find((el) => el.ariaLabel === outputs)
  check(
    await until(() => more()?.disabled === false),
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
  check(item()?.closest('[role="group"]')?.textContent?.includes(t("readings.media")), "under a heading of their own")
  item()?.click()
  check(await until(() => pictures(second).length === 1), "and it is made, with a turn still in flight")
  registry.set(openStreams, 0)
  await quiet()
  measure("with a picture on each")
  distinct("with a picture on each")

  // ── a run that fails says who and why on its turn, and leaves the turn and the composer alone ──
  const faults = (node: NodeId) => all(at(node), ".settlement[role=group]")
  const ofFault = (act: string, item: string, who: string) => `${act} · ${item} · ${who}`
  await tools("fail")
  await press(t("readings.makeAgain", { name: soundOf(2) }), at(first))
  check(await until(() => faults(first).length === 1), "a sound that could not be made again says so")
  await press(again, at(first))
  check(await until(() => faults(first).length === 2), "and so does the picture, each on its own")
  await quiet()
  check(
    // the studio's own fault, which is the log's to word: where to read it
    faults(first).every((el) => el.querySelector(".detail")?.textContent?.includes(`故事 ${story}`)),
    `with the reason: ${faults(first)
      .map((el) => el.textContent)
      .join("; ")}`,
  )
  check(pictures(first).length === 1 && !!sound(), "what stood still stands")
  check(!registry.get(log).nodes.get(first)?.stages?.record?.code, "no stage of the turn is called failed for it")
  check(
    !document.querySelector<HTMLTextAreaElement>(".composer textarea:not(.note)")?.disabled,
    "the composer is as free as before",
  )
  check(
    named(ofFault(t("chat.incident"), pictureOf(2), illustrator), at(first)) &&
      named(ofFault(t("promptTree.jumpInspector"), soundOf(2), voice), at(first)),
    "the newest failed call can be analyzed, the one before it is read in the Inspector",
  )
  measure("with two failed")
  distinct("with two failed")
  const roles = registry.get(agents)
  registry.set(agents, rolesOn())
  const setUp = ofFault(t("readings.setUp"), pictureOf(2), illustrator)
  check(await until(() => named(setUp, at(first))), "one that has no model leads to where it is given one")
  check(!named(ofFault(t("common.retry"), pictureOf(2), illustrator), at(first)), "and is not offered another go")
  registry.set(agents, roles)
  await tools("answer")
  const stood = src()
  await press(ofFault(t("common.retry"), pictureOf(2), illustrator), at(first))
  check(await until(() => src() && src() !== stood), "another go makes it")
  check(await until(() => faults(first).length === 1), "and its failure goes with it")
  await press(ofFault(t("common.retry"), soundOf(2), voice), at(first))
  check(await until(() => !faults(first).length && !registry.get(making).length), "as does the other's")

  // ── the Inspector: a picture the turn still has is shown by the step that made it, one replaced since is not ──
  open({ inspect: first })
  const rows = () => all(document, ".trace .ln").filter((el) => el.offsetParent)
  const painted = () => rows().filter((el) => el.querySelector(".nm")?.textContent?.includes("Paint a scene"))
  check(await until(() => painted().length >= 3), `every drawing is a step off-stage: ${painted().length}`)
  await quiet()
  const nm = (el: Element) => el.querySelector(".nm")?.textContent?.trim()
  check(
    rows().some((el) => nm(el) === t("inspector.offstage")),
    "what companions made stands off-stage",
  )
  check(
    rows().some((el) => el.textContent?.includes(t("inspector.pictures", { n: 1 }))) &&
      rows().some((el) => el.textContent?.includes(t("inspector.sounds", { n: 1 }))),
    "each with how much it made",
  )
  let shown = 0
  const back = () => all(document, ".trace .panes .seg-pill-item")[0]
  for (let i = 0; i < painted().length; i++) {
    painted()[i].click()
    await quiet()
    const frames = all(document, ".trace .dscroll .media-frame")
    shown += frames.length
    check(!document.querySelector(".trace .dscroll .media-fallback"), "no step shows a picture that is gone")
    if (back()?.offsetParent) {
      back().click()
      await quiet()
    }
  }
  check(shown === 1, `the one picture kept is shown once: ${shown}`)
  open("reader")
  await until(() => at(first)?.offsetParent)
  await quiet()

  // ── one item taken off its turn ──
  await press(t("readings.removeMedia", { name: pictureOf(2) }), at(first))
  const sure = () => document.querySelector<HTMLElement>(".confirm [data-agent-confirm]")
  check(await until(sure), "taking one off asks first")
  sure()?.click()
  check(await until(() => !pictures(first).length), "the picture is gone")
  check(!!sound() && pictures(second).length === 1, "and nothing else with it")
  await quiet()
  measure("at the end")
  distinct("at the end")
})
