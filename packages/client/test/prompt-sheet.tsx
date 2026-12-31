// The prompt editor (prompts-tab.tsx) and the two dialog shells beside it (controls.tsx `Modal`, sheet.tsx `Sheet`), on a
// touch screen in a real browser (test/ui.ts), under a finger's own drags. On a phone the editor is a true sheet: it
// stands on the screen's foot with nothing showing under it, stops short of the status bar, gives way to the keyboard,
// and is dragged away by its head or by its text once that is at its top. On a desktop it is a tall dialog in the
// middle. A window that crosses 72rem under an open dialog changes its size and not what it is. On a phone a folded
// palette holds the four prompts it stands on in one line, or two over two where their names are long.
import { PackId } from "@effect-tavern/runtime/src/ids.ts"
import { PALETTE_TAGS } from "@effect-tavern/runtime/src/layer.ts"
import { render } from "@solidjs/web"
import { dialogHandle, Modal } from "../src/controls.tsx"
import type { PromptItem } from "../src/pack.ts"
import { PromptsTab } from "../src/prompts-tab.tsx"
import { Sheet } from "../src/sheet.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, until } from "./settle.ts"
import type { InputCommand } from "./ui.ts"
import "../src/app.css"

const PHONE = [390, 844] as const
const TYPING = [390, 480] as const
const DESKTOP = [1280, 800] as const
const STATUS_BAR = 44
/** What shows of the page over a sheet, at most: enough to see that it is one. */
const BREATH = 24
/** Past the middle of a full sheet's way out, with no fling to carry it there. */
const DISMISS = 600

const prompt = (id: string, title: string, body: string): PromptItem => ({
  id,
  title,
  body,
  enabled: true,
  mode: "always",
  hint: "",
  position: "head",
  residency: "window",
  playerAccess: false,
  sections: [],
})
const prompts = [
  prompt("letter", "楔子", "当你读信时，想必正在那个偏僻乡镇的廉租公寓里。\n\n".repeat(60)),
  ...Array.from({ length: 12 }, (_, i) => prompt(`p${i}`, `第 ${i} 条`, "参考以下片段。")),
]

runBrowserFixture(async ({ check, post }) => {
  const input = (cmd: InputCommand) => post("/__input", { method: "POST", body: JSON.stringify(cmd) })
  const size = async ([width, height]: readonly [number, number]) => {
    await input({ kind: "size", width, height })
    await until(() => innerWidth === width && innerHeight === height)
    await quiet()
  }
  const swipeDown = async (el: Element, by: number) => {
    const { left, top, width } = el.getBoundingClientRect()
    await input({ kind: "swipe", x: left + width / 2, y: top + 24, deltaY: by })
    await quiet()
  }

  document.documentElement.style.setProperty("--safe-top", `${STATUS_BAR}px`)
  const modal = dialogHandle()
  const sheet = dialogHandle()
  render(
    () => (
      <>
        <PromptsTab source="card" prompts={prompts} reload={0} onChange={() => {}} />
        <Modal title="模型设置" controller={modal}>
          <div class="modal-body">正文</div>
        </Modal>
        <Sheet heading="记录" controller={sheet}>
          <div class="record">正文</div>
        </Sheet>
      </>
    ),
    document.getElementById("root")!,
  )
  await quiet()

  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][data-open]')
  const gone = () => until(() => !document.querySelector('[role="dialog"]'))
  const canvas = () => document.querySelector<HTMLElement>(".prompt-modal-canvas")!
  const box = () => {
    const { top, right, bottom, left } = dialog()!.getBoundingClientRect()
    return { top, right: innerWidth - right, bottom: innerHeight - bottom, left }
  }
  const near = (a: number, b: number) => Math.abs(a - b) < 1
  const openEditor = () => document.querySelector<HTMLElement>(".prompt-row")!.click()
  const opened = async (open: () => unknown, name: string) => {
    void open()
    if (!(await until(dialog))) throw new Error(`${name} did not open`)
    await quiet()
  }
  const is = (presentation: "sheet" | "dialog", name: string) => {
    const { top, right, bottom, left } = box()
    const at = `${dialog()!.dataset.presentation}, ${JSON.stringify(box())} in ${innerWidth}x${innerHeight}`
    check(dialog()!.dataset.presentation === presentation, `${name} is a ${presentation}: ${at}`)
    check(near(left, right), `${name} stands in the middle: ${at}`)
    if (presentation === "sheet") check(near(bottom, 0), `${name} stands on the screen's foot: ${at}`)
    else check(top > 0 && bottom > 0, `${name} stands clear of the screen's edges: ${at}`)
  }

  // the editor on a phone, at rest and over the keyboard
  await opened(openEditor, "the editor")
  for (const [screen, name] of [
    [PHONE, "the editor"],
    [TYPING, "the editor over the keyboard"],
  ] as const) {
    await size(screen)
    is("sheet", name)
    const { top, left } = box()
    check(near(left, 0), `${name} is as wide as the screen: ${left}`)
    check(top >= STATUS_BAR && top <= STATUS_BAR + BREATH, `${name} fills the screen under the status bar: ${top}`)
    check(dialog()!.contains(document.elementFromPoint(innerWidth / 2, innerHeight - 2)), `${name} hides the list`)
  }
  await size(PHONE)

  // its head drags it away
  await swipeDown(document.querySelector(".prompt-modal-head")!, DISMISS)
  check(await gone(), "a swipe down from the head closes the editor")

  // its text scrolls first, and once that is at its top the next pull takes the sheet with it
  await opened(openEditor, "the editor")
  canvas().scrollTop = 300
  await quiet()
  await swipeDown(canvas(), DISMISS)
  check(canvas().scrollTop === 0, `a swipe scrolls the text to its top: ${canvas().scrollTop}`)
  is("sheet", "the editor whose text scrolled")
  await swipeDown(canvas(), DISMISS)
  check(await gone(), "a swipe down from the top of the text closes the editor")

  // the editor on a desktop: tall, and in the middle
  await size(DESKTOP)
  await opened(openEditor, "the editor")
  is("dialog", "the editor on a desktop")
  check(near(box().top, box().bottom), `the editor stands in the middle, top to bottom: ${JSON.stringify(box())}`)
  check(box().top <= STATUS_BAR, `the editor is as tall as the window lets it: ${JSON.stringify(box())}`)
  await input({ kind: "key", key: "Escape" })
  await gone()

  // a window that crosses 72rem under each of them
  for (const [open, name] of [
    [openEditor, "the editor"],
    [() => modal.open(), "a modal"],
    [() => sheet.open(), "a reading's sheet"],
  ] as const)
    for (const [from, to, presentation] of [
      [PHONE, DESKTOP, "sheet"],
      [DESKTOP, PHONE, "dialog"],
    ] as const) {
      await size(from)
      await opened(open, name)
      await size(to)
      is(presentation, `${name} opened at ${from[0]}px, now ${to[0]}px wide,`)
      await input({ kind: "key", key: "Escape" })
      check(await gone(), `${name} closes`)
    }

  // the folded palette on every width a phone has
  for (const [titles, want] of [
    [["第三人称", "转述输入", "自由代写", "详细篇幅"], "4"],
    [["第三人称贴身视角", "转述输入再续写", "自由代写玩家言行", "详细篇幅铺陈"], "2,2"],
  ] as const) {
    const at = document.createElement("div")
    document.body.prepend(at)
    const entries = PALETTE_TAGS.map((tag, i) => ({ id: tag, tag, title: titles[i], text: titles[i] }))
    const pack = { id: PackId.make("palette"), name: "调色盘", entries: [...entries, { id: "plain", text: "正文" }] }
    const dispose = render(
      () => <PromptsTab source="pack" pack={pack} reload={0} onSave={() => Promise.resolve()} />,
      at,
    )
    for (const width of [360, 390, 414]) {
      await size([width, 844])
      const chips = [...at.querySelectorAll<HTMLElement>(".prompt-palette-head .tag")]
      const tops = chips.map((chip) => Math.round(chip.getBoundingClientRect().top))
      const stood = [...new Set(tops)].map((top) => tops.filter((other) => other === top).length).join()
      check(stood === want, `at ${width}px ${titles.join()} stand in rows of ${want}: ${stood}`)
      check(
        chips.every((chip) => chip.scrollWidth <= chip.clientWidth),
        `at ${width}px each of ${titles.join()} is whole`,
      )
    }
    dispose()
    at.remove()
  }
})
