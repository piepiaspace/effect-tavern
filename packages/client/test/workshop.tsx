import { t } from "../src/i18n.ts"
import { CardId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { CARD_BYTES, type CardRow as ShelfCard } from "@effect-tavern/runtime/src/library.ts"
// The workshop in a real browser (test/ui.ts builds this beside test/cards.tsx): its two pages as the app mounts them,
// over a stand-in for the server's shelf. Verifies the ManuscriptPage's tabs (卡面与开场, 提示词
// reusing PromptsTab(source="card"), 状态与产物 reusing ProductsTab(source="card") over the card's state and outputs), the
// one key to the assistant, POV/persona controls, lossless round-trip, access.player=false
// preservation on card lore, conflict handling, export/delete, and zero Solid 2.0 diagnostics.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import type { AgentDefinition } from "@effect-tavern/runtime/src/agents/index.ts"
import { loreLayers, type Card } from "@effect-tavern/runtime/src/card.ts"
import { Show } from "solid-js"
import { read } from "../src/bridge.ts"
import { ImportCardDialog } from "../src/cards.tsx"
import { OpenDraft } from "../src/chat-surfaces.tsx"
import { Confirm } from "../src/controls.tsx"
import { AppToasts } from "../src/toast.tsx"
import { flushDesk } from "../src/workshop-desk.ts"
import { close, editCard, onKey, open } from "../src/pages.ts"
import { registry } from "../src/atom.ts"
import { draftSettings } from "../src/chat-lines.ts"
import { agents } from "../src/library.ts"
import { activeOf, draftKeyOf, homeDrafts, page, tabs } from "../src/tab-state.ts"
import { DELAY } from "../src/card-desk.ts"
import { ManuscriptPage } from "../src/workshop.tsx"
import { Workshop } from "../src/workshop-shelf.tsx"
import { WorkshopOpenings } from "../src/workshop-openings.tsx"
import { createBrowserFixture } from "./fixture-runner.ts"
import { rolesOn } from "./fixtures.ts"
import { due, quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture
addEventListener("keydown", onKey)

// ── the server's side, as far as these pages ask ──
const blank = (id: string, title?: string): Card => ({
  id: CardId.make(id),
  ...(title && { title }),
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
})
/** A card made elsewhere: fiction with `when`, multi-layer lore, and a hidden on_demand lore entry. */
const made: Card = {
  ...blank("made", "盐道"),
  fiction: [
    { id: "town", label: "镇子", text: "盐道上的镇子。" },
    { id: "warm", text: "她笑了。", when: { path: "/warmth", op: "gte", value: 5 } },
    { id: "reply", text: "请进。", role: "assistant" },
  ],
  greetings: [{ note: "从雨里写起。" }],
  state: {
    schema: { type: "object", properties: { warmth: { type: "integer", minimum: 0, maximum: 10 } } },
    initial: { warmth: 0 },
  },
  lore: [
    { id: "信", layers: ["一封信。", "信是她写的。"], unlock: { all: [] }, offer: { any: [] } },
    { id: "暗格", title: "书房暗格", text: "暗格里藏着盐引。" },
  ],
}
const held = new Map<string, Card>([[made.id, made]])
/** A card's revision: moved by every write to it, here a count. */
const writes = new Map<string, number>()
const revOf = (id: string) => `r${writes.get(id) ?? 0}`
const put = (card: Card) => {
  held.set(card.id, card)
  writes.set(card.id, (writes.get(card.id) ?? 0) + 1)
}
const origins = new Map<string, ShelfCard["origin"]>([[made.id, { via: "file" }]])
const shelf = (): ShelfCard[] =>
  [...held.values()].map((c) => ({
    id: c.id,
    title: c.title ?? c.id,
    ...(c.summary && { summary: c.summary }),
    origin: origins.get(c.id)!,
  }))
const requests: string[] = []
const saves: Card[] = []
const exported: string[] = []
let failNextDelete = false
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  requests.push(`${method} ${path}`)
  // a card file goes up as its bytes (wire.ts importCard), every other write as JSON text
  const body =
    typeof init?.body === "string"
      ? init.body
      : init?.body instanceof ArrayBuffer
        ? new TextDecoder().decode(init.body)
        : ""
  if (method === "GET" && path === "/cards") return Response.json(shelf())
  if (path === "/drafts/revise") return Response.json({ draft: { base: { card: made.id }, summary: "改写盐道" } })
  if (path === "/drafts/revise/open") {
    put({ ...made, title: "新盐道" })
    return Response.json({ card: made.id, receipt: { receipt: { id: "rewrite" } } })
  }
  if (path === "/receipts/rewrite/undo") {
    put(made)
    return Response.json({ receipt: { targetKind: "card", targetId: made.id } })
  }
  if (method === "POST" && path === "/cards/new") {
    const card = blank("card-0001", (JSON.parse(body) as { title?: string }).title)
    put(card)
    origins.set(card.id, { via: "workshop" })
    return Response.json({ card: shelf().find((c) => c.id === card.id), cards: shelf() })
  }
  if (method === "POST" && path.startsWith("/cards")) {
    const id = /^id: (\S+)/m.exec(body)?.[1]
    if (!id) return Response.json({ message: "error schema $: no id", code: "card-invalid" }, { status: 400 })
    const card = blank(id, /^title: (.+)/m.exec(body)?.[1] ?? id)
    put(card)
    origins.set(card.id, { via: "file" })
    return Response.json({ card: shelf().find((c) => c.id === card.id), cards: shelf() })
  }
  if (method === "DELETE" && path.startsWith("/cards/")) {
    if (failNextDelete) {
      failNextDelete = false
      return Response.json({ message: "storage busy" }, { status: 503 })
    }
    const id = decodeURIComponent(path.slice(7))
    held.delete(id)
    origins.delete(id)
    return Response.json(shelf())
  }
  if (method === "GET" && path.endsWith("/export")) {
    const id = decodeURIComponent(path.slice(7, -7))
    const found = held.get(id)
    if (!found) return Response.json({ message: `no card ${id}` }, { status: 404 })
    exported.push(found.title ?? id)
    return new Response(`id: ${id}\ntitle: ${found.title ?? id}\n`, {
      headers: {
        "content-type": "application/yaml; charset=utf-8",
        "content-disposition": `attachment; filename="card.yaml"; filename*=UTF-8''${encodeURIComponent(`${found.title ?? id}.yaml`)}`,
      },
    })
  }
  const checkpoint = /^\/checkpoints\/card\/([^/]+)$/.exec(path)
  if (checkpoint && method === "GET") {
    const id = decodeURIComponent(checkpoint[1])
    if (!held.has(id)) return Response.json({ message: `no card ${id}` }, { status: 404 })
    return Response.json({ standing: { status: "clean", hash: "0".repeat(64), updatedAt: null }, rev: revOf(id) })
  }
  const whole = /^\/cards\/([^/]+)\/whole$/.exec(path)
  if (whole) {
    const id = decodeURIComponent(whole[1])
    if (!held.has(id)) return Response.json({ message: `no card ${id}` }, { status: 404 })
    if (method === "GET") return Response.json({ card: held.get(id), rev: revOf(id) })
    const { card, rev } = JSON.parse(body) as { card: Card; rev: string }
    if (rev !== revOf(id))
      return Response.json(
        { message: `card ${id} has changed since it was read`, code: "card-changed" },
        { status: 409 },
      )
    // the gate, as far as this page can trip it: a legacy macro in fiction or lore text
    const badFiction = card.fiction.find((f) => f.text?.includes("{{setvar"))
    const badLore = card.lore.find((e) => loreLayers(e).some((l) => l.includes("{{setvar")))
    if (badFiction || badLore) {
      const diagPath = badFiction ? `fiction.${badFiction.id}.text` : `lore.${badLore!.id}.text`
      return Response.json(
        {
          message: `error unsupported-macro ${diagPath}: {{setvar}} is not supported`,
          code: "card-invalid",
          diagnostics: [
            {
              level: "error",
              rule: "unsupported-macro",
              path: diagPath,
              message: "{{setvar}} is not supported",
            },
          ],
        },
        { status: 400 },
      )
    }
    saves.push(card)
    put(card)
    if (origins.get(id)!.via !== "workshop") origins.set(id, { ...origins.get(id)!, edited: true })
    const response = Response.json({ card: shelf().find((c) => c.id === id), cards: shelf(), rev: revOf(id) })
    return response
  }
  const view = /^\/cards\/([^/]+)$/.exec(path)
  if (view) return Response.json({ id: decodeURIComponent(view[1]), title: "", greetings: [], local: {} })
  return Response.json(path === "/stories" ? { current: null, stories: [] } : [])
})

const pg = read(page)
render(
  () => (
    <div style={{ position: "relative", height: "100vh" }}>
      <Show when={pg() === "workshop"}>
        <Workshop />
        <OpenDraft id="revise" />
      </Show>
      <Show when={pg() === "manuscript"}>
        <ManuscriptPage />
      </Show>
      <ImportCardDialog />
      <Confirm />
      <AppToasts />
    </div>
  ),
  document.getElementById("root")!,
)

const flat = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, "")
const words = () => flat(document.querySelector<HTMLElement>(".workshop-page")?.innerText)
const key = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>("button")].find(
    (b) => b.getClientRects().length > 0 && (b.getAttribute("aria-label") === name || flat(b.innerText) === name),
  )
const press = async (name: string, within?: ParentNode) => {
  const b = key(name, within)
  check(
    b,
    `no key "${name}" showing: ${[...document.querySelectorAll("button")].map((x) => flat(x.innerText) || x.getAttribute("aria-label")).join(" | ")}`,
  )
  b?.click()
  await quiet()
}
const fields = (name: string) =>
  [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].filter(
    (f) => f.getClientRects().length > 0 && f.getAttribute("aria-label") === name,
  )
const type = async (name: string, value: string, nth = 0) => {
  const f = fields(name)[nth]
  check(f, `no field "${name}" (${nth}) showing`)
  if (!f) return
  f.focus()
  f.value = value
  f.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
}
const blocks = (part?: string) => [
  ...document.querySelectorAll<HTMLElement>(`${part ? `[aria-labelledby="workshop-${part}"] ` : ""}.workshop-block`),
]
/** Every edit handed to the desk (a dialog hands its text over once it has closed), then the desk's own delay over,
 *  then every write it sent answered. */
const save = due(DELAY)
const settled = async () => {
  await quiet()
  save()
  await quiet()
}
const last = () => saves.at(-1)!
/** The toast standing over the page while its text is not on the shelf. */
const unsaved = () =>
  Boolean(document.querySelector('.app-toast[aria-describedby*="workshop:unsaved"]:not([data-ending-style])'))

const run = async () => {
  const openingsHost = document.createElement("div")
  openingsHost.style.cssText = "width: 600px; height: 600px; display: flex"
  document.body.append(openingsHost)
  const closeOpenings = render(
    () => (
      <WorkshopOpenings
        deskEl={() => undefined}
        openings={Array.from({ length: 8 }, (_, index) => ({ key: index + 1, title: "", text: `开场${index + 1}` }))}
        onAdd={() => {}}
        onOpen={() => {}}
        onRemove={() => {}}
      />
    ),
    openingsHost,
  )
  await quiet()
  const openingsCarousel = openingsHost.querySelector('[aria-roledescription="carousel"]')
  check(
    openingsCarousel?.getAttribute("aria-label") === "开场" &&
      openingsHost.querySelectorAll('[aria-roledescription="slide"]').length === 2,
    "opening pages use the named ui-sdk carousel",
  )
  openingsHost.querySelector<HTMLButtonElement>('[aria-label="下一页"]')?.click()
  check(
    await until(() => openingsHost.querySelector(".workshop-openings-pager span")?.textContent === "2 / 2"),
    "opening carousel advances with its accessible next control",
  )
  closeOpenings()
  openingsHost.remove()

  open("workshop")
  await quiet()
  check(words().includes("盐道") && key("新建卡片"), `the list shows the shelf and New: ${words()}`)

  await press(t("chat.openDraft"))
  const confirm = document.querySelector<HTMLElement>(".confirm")!
  check(!key(t("chat.openDraft"), confirm)?.classList.contains("danger"), "applying an editable draft is reversible")
  await press(t("chat.openDraft"), confirm)
  check(fields("卡片名")[0]?.value === "新盐道", "the draft opens on the revised card")
  await press(t("chat.undo"))
  check(await until(() => fields("卡片名")[0]?.value === made.title), "undo restores the open card")
  await type("卡片名", "盐道续")
  await settled()
  check(held.get(made.id)?.title === "盐道续", "the next edit saves against the restored revision")
  await type("卡片名", made.title!)
  await settled()
  close()
  await quiet()

  // New card opens on Tab 1 (卡面与开场) with the player character, the persona's name and row, and openings
  await press("新建卡片")
  check(requests.includes("POST /cards/new") && held.has("card-0001"), `New makes a card: ${requests.join(", ")}`)
  check(fields("卡片名")[0]?.value === "未命名卡片", `the new card is open: ${fields("卡片名")[0]?.value}`)
  check(
    [...document.querySelectorAll('.wtabs [role="tab"]')].map((tab) => flat(tab.textContent)).join("/") ===
      "卡面与开场/提示词/状态与产物",
    "the tab bar holds 卡面与开场, 提示词 and 状态与产物",
  )
  check(key("角色设定"), "the persona's row shows on Tab 1")
  // a long text is written full size, saved as it is typed, and shows with the character name on the page
  const persona = "落魄书生，寄居在城南的旧书铺里。\n".repeat(60).trim()
  await press("角色设定")
  await type("角色名", "沈青")
  await type("角色设定", persona)
  await settled()
  check(
    last().persona?.text === persona && last().persona?.name === "沈青",
    "the persona's name and text are saved with its editor still open",
  )
  const tall = fields("角色设定")[0]?.clientHeight ?? 0
  check(tall > innerHeight / 2, `its editor takes most of the screen: ${tall} of ${innerHeight}`)
  await press("关闭")
  const row = key("角色设定")
  const high = row?.clientHeight ?? 0
  check(
    row?.innerText.includes("沈青") && row?.innerText.includes("落魄书生") && high > 0 && high <= 120,
    `its row previews name and gist within fixed card height: ${high}px`,
  )
  await type("卡片名", "雨夜")
  await settled()
  check(
    last().title === "雨夜" && last().persona?.text === persona && last().persona?.name === "沈青",
    `Tab 1 fields saved: ${JSON.stringify(last())}`,
  )

  // Custom aliases: add up to 3 (single-row cap hides add slot), edit/rename, and delete via Modal
  for (const [k, v] of [
    ["char", "谢明昭"],
    ["city", "雾港"],
    ["org", "观测站"],
  ] as const) {
    await press(t("workshop.addAlias"))
    await type(t("workshop.aliasKey"), k)
    await type(t("workshop.aliasValue"), v)
    await press(t("common.done"))
  }
  await settled()
  check(
    last().names?.char === "谢明昭" && last().names?.city === "雾港" && last().names?.org === "观测站",
    `aliases saved: ${JSON.stringify(last().names)}`,
  )
  check(!key(t("workshop.addAlias")), "add alias slot hides once 3 aliases exist")
  await press(t("workshop.editAlias", { key: "org" }))
  await type(t("workshop.aliasKey"), "guild")
  await type(t("workshop.aliasValue"), "盐帮")
  await press(t("common.done"))
  await settled()
  check(last().names?.guild === "盐帮" && !last().names?.org, `alias renamed: ${JSON.stringify(last().names)}`)
  await press(t("workshop.editAlias", { key: "guild" }))
  await press(t("common.delete"))
  await press(t("common.delete"), document.querySelector(".confirm")!)
  await settled()
  check(!last().names?.guild && !!key(t("workshop.addAlias")), "deleting an alias restores the add slot")

  // Add an opening, confirm empty opening is not saved until typed
  const beforeOpening = saves.length
  await press("添加开场")
  await settled()
  check(saves.length === beforeOpening && blocks("openings").length === 1, "empty opening is not saved")
  await type("开场白", "门开了。")
  await type("开场标题", "第一夜 · 暴风雪封馆")
  await press("关闭")
  await settled()
  check(
    JSON.stringify(last().greetings) === JSON.stringify([{ title: "第一夜 · 暴风雪封馆", text: "门开了。" }]),
    `opening saved with its title: ${JSON.stringify(last().greetings)}`,
  )
  check(blocks("openings")[0]?.innerText.includes("第一夜 · 暴风雪封馆"), "the opening's row is named by its title")
  await press("1第一夜·暴风雪封馆门开了。")
  await type("开场标题", "")
  await press("关闭")
  await settled()
  check(JSON.stringify(last().greetings) === '[{"text":"门开了。"}]', "clearing the title removes its key")

  // An untitled standing prompt stays unnamed after saving its body.
  await press("提示词")
  await press("添加")
  await type("提示词正文", "盐帮是城里最大的帮会。")
  await press("关闭")
  await settled()
  check(
    last().fiction.length === 0 &&
      last().lore[0]?.text === "盐帮是城里最大的帮会。" &&
      last().lore[0].activation === "always",
    `new standing prompt saved to card.lore: ${JSON.stringify(last())}`,
  )
  check(document.querySelector(".prompt-row-title")?.textContent === "未命名", "untitled prompt uses a localized label")
  const standingId = last().lore[0]?.id
  document.querySelector<HTMLButtonElement>(".prompt-row")?.click()
  await quiet()
  await press("进阶设置")
  await press("仅叙事")
  await settled()
  check(last().fiction[0]?.id === standingId && !last().lore.length, "narration only moves the entry to fiction")
  await press("仅叙事")
  await settled()
  check(last().lore[0]?.id === standingId && !last().fiction.length, "turning narration only off restores shared lore")
  await press("进阶设置")
  await press("关闭")

  // Gate refusal on prompt text shows a toast + diagnostic modal, and Play stays on the page
  const beforeRefuse = saves.length
  document.querySelector<HTMLButtonElement>(".prompt-row")?.click()
  await quiet()
  await type("提示词正文", "盐帮。{{setvar::x::1}}")
  await settled()
  check(unsaved() && saves.length === beforeRefuse, "a refused save says so in a toast")
  await press("关闭")
  await press(t("inspector.detail"))
  const notice = flat(document.querySelector<HTMLElement>('[role="dialog"]')?.innerText)
  check(notice.includes("没有保存") && notice.includes("unsupported-macro"), `a refused save modal says why: ${notice}`)
  await press("关闭")
  check(unsaved(), "closing the diagnostics leaves the refused save said")
  await press(t("common.dismiss"))
  check(!unsaved(), "the toast can be put away")
  await press("去游玩")
  check(unsaved(), "Play stays on a refused save")
  document.querySelector<HTMLButtonElement>(".prompt-row")?.click()
  await quiet()
  await type("提示词正文", "盐帮是城里最大的帮会。")
  await settled()
  check(!unsaved() && saves.length === beforeRefuse, "text put back takes the toast away")
  await press("关闭")

  // Check accessible names on Tab 2
  for (const b of document.querySelectorAll<HTMLElement>(
    ".workshop-page button, .workshop-page input, .workshop-page textarea",
  )) {
    if (b.getAttribute("aria-hidden") === "true" || b.closest('[aria-hidden="true"]')) continue
    if (b.getClientRects().length > 0)
      check(b.getAttribute("aria-label") || b.innerText?.trim(), `a control with no name: ${b.outerHTML.slice(0, 120)}`)
  }

  // Back to list, open `made` card: untouched open saves nothing; Tab 2 shows badges and preserves access.player=false
  await press("返回")
  check(words().includes("雨夜") && words().includes("盐道"), `the list names both cards: ${words()}`)
  await press("盐道")
  const untouched = saves.length
  await settled()
  check(saves.length === untouched, "opening a card saves nothing")
  await press("1从雨里写起。")
  check(fields("开场指令")[0]?.value === "从雨里写起。", "note-only opening shows its direction")
  await type("开场指令", "从雪里写起。")
  await press("关闭")
  await settled()
  check(
    last().greetings[0]?.note === "从雪里写起。" && !last().greetings[0].text,
    "editing a direction keeps the dynamic opening",
  )

  await press("提示词")
  // Plain fiction ("镇子") has unlocked mode tabs (按需 is enabled)
  const plainFictionRow = [...document.querySelectorAll<HTMLButtonElement>(".prompt-row")].find((r) =>
    r.textContent?.includes("镇子"),
  )
  plainFictionRow?.click()
  await quiet()
  const autoTab = [...document.querySelectorAll<HTMLButtonElement>('.prompt-modal-head [role="radio"]')].find((b) =>
    b.textContent?.includes("按需"),
  )
  check(
    autoTab && !autoTab.disabled && autoTab.getAttribute("aria-disabled") !== "true",
    "plain fiction allows switching to 按需",
  )
  await press("关闭")
  const layered = [...document.querySelectorAll<HTMLButtonElement>(".prompt-row")].find((r) =>
    r.textContent?.includes("一封信"),
  )
  layered?.click()
  await quiet()
  const beforeBlank = saves.length
  await type("提示词正文", "")
  await settled()
  check(fields("提示词正文")[0]?.value === "" && saves.length === beforeBlank, "blank layer stays in the editor")
  await type("提示词正文", "一封旧信。")
  await press("关闭")
  await settled()
  check(last().lore[0]?.layers?.join("") === "一封旧信。信是她写的。", "rewriting one layer preserves the other")
  // Open hidden on_demand lore ("书房暗格") and edit ONLY its title -> access.player stays false
  const secretRow = [...document.querySelectorAll<HTMLButtonElement>(".prompt-row")].find((r) =>
    r.textContent?.includes("书房暗格"),
  )
  check(secretRow, "hidden card lore row exists")
  secretRow?.click()
  await quiet()
  await type("提示词标题", "密室暗格")
  await press("关闭")
  await settled()
  const savedSecret = last().lore.find((e) => e.id === "暗格")
  check(
    savedSecret?.title === "密室暗格" && savedSecret?.access?.player === false,
    `editing hidden card lore title keeps access.player=false: ${JSON.stringify(savedSecret)}`,
  )

  // 条件: an agent's gate is a fact here, and the author's sentence is written beside it
  const rows = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".prompt-row")].filter((r) => r.textContent?.includes(text))
  const openRow = async (text: string) => {
    check(rows(text).length === 1, `one row reads "${text}": ${rows(text).length}`)
    rows(text)[0]?.click()
    await quiet()
  }
  const filter = async (name: string) => {
    const b = [...document.querySelectorAll<HTMLElement>(".workbench-filter-btn")].find((f) =>
      flat(f.innerText).startsWith(name),
    )
    check(b, `no filter "${name}"`)
    b?.click()
    await quiet()
  }
  const modalHead = () => document.querySelector<HTMLElement>(".prompt-modal-head")!
  const pickMode = async (name: string) => {
    ;[...modalHead().querySelectorAll<HTMLElement>('[role="radio"]')].find((b) => flat(b.textContent) === name)?.click()
    await quiet()
  }
  // what of an item no field edits stands under its words as JSON: one block, or none
  const sources = () => [...document.querySelectorAll('[role="dialog"] .code code')].map((code) => code.textContent)
  const showsOnly = (value: unknown) => sources().length === 1 && sources()[0] === JSON.stringify(value, null, 2)
  await openRow("她笑了")
  check(showsOnly({ when: made.fiction[1].when }), `a wired entry shows its gate under its words: ${sources().join()}`)
  check(
    !modalHead().querySelector('[role="radio"]') && flat(modalHead().innerText).includes("条件·已编排"),
    `a wired entry states its mode and offers no switch: ${flat(modalHead().innerText)}`,
  )
  await type(t("prompts.condition"), "渐渐熟稔时")
  await press("关闭")
  await settled()
  const warm = () => last().fiction.find((f) => f.id === "warm")
  check(
    warm()?.condition === "渐渐熟稔时" && JSON.stringify(warm()?.when) === JSON.stringify(made.fiction[1].when),
    `the sentence of a wired entry is edited over its wiring: ${JSON.stringify(warm())}`,
  )
  await openRow("镇子")
  check(!sources().length, "an entry with no gate shows no source")
  await press("关闭")
  const companion = () => document.querySelector<HTMLButtonElement>(".companion-key")!
  const says = (n: number) => {
    const name = [t("chat.mode.agent"), ...(n ? [t("prompts.waitingCount", { n })] : [])].join(" · ")
    const el = companion()
    return el.ariaLabel === name && el.dataset.tip === name && (el.dataset.waiting === "true") === n > 0
  }
  check(says(0), `nothing waits, so the assistant's key says nothing of it: ${companion().outerHTML}`)

  // a new entry under 条件 waits behind a closed gate; its words outlast a change of mind while the editor is open
  await filter("条件")
  check(rows("镇子").length === 0 && rows("渐渐熟稔时").length === 1, "条件 lists the conditional entries alone")
  await press("添加")
  await type("提示词标题", "微醺")
  await type(t("prompts.condition"), "喝了酒的时候")
  await type("提示词正文", "她的脸有些红。")
  const pickGroup = async (name: string) => {
    document.querySelector<HTMLElement>(`.prompt-fields [aria-label="${t("prompts.group")}"]`)?.click()
    await quiet()
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (o) => flat(o.textContent) === name,
    )
    check(option, `no group option "${name}"`)
    option?.click()
    await quiet()
  }
  await pickGroup(t("prompts.newGroup"))
  check(
    await until(() => document.activeElement === fields(t("prompts.groupName"))[0]),
    "a new group is named in its row",
  )
  await type(t("prompts.groupName"), "态度")
  fields(t("prompts.groupName"))[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  await quiet()
  check(!fields(t("prompts.groupName")).length, "Enter settles the group's name")
  await pickMode("按需")
  check(
    fields(t("prompts.hintLabel")).length === 1 && fields(t("prompts.condition"))[0]?.value === "喝了酒的时候",
    "conditional mode can be switched to on-demand",
  )
  await pickMode("常驻")
  const flipCondition = async () => {
    document.querySelector<HTMLElement>(`.prompt-field [aria-label="${t("prompts.modeConditional")}"]`)?.click()
    await quiet()
  }
  await flipCondition()
  check(fields(t("prompts.condition")).length === 0, "the switch takes the condition off")
  await flipCondition()
  check(fields(t("prompts.condition"))[0]?.value === "喝了酒的时候", "条件 again brings the words back")
  await press("关闭")
  await settled()
  const tipsy = () => last().fiction.find((f) => f.label === "微醺")
  check(
    JSON.stringify(tipsy()?.when) === '{"any":[]}' &&
      tipsy()?.condition === "喝了酒的时候" &&
      tipsy()?.group === "态度",
    `a new conditional entry is fiction behind a closed gate: ${JSON.stringify(tipsy())}`,
  )

  // groups: search opens what it matches, one field renames, and clearing sets the entries free
  await filter("全部")
  const groupHead = (name: string) =>
    [...document.querySelectorAll<HTMLElement>(".prompt-group .prompt-palette-card-trigger")].find((g) =>
      g.textContent?.includes(name),
    )
  if (groupHead("态度")?.getAttribute("aria-expanded") === "true") groupHead("态度")!.click()
  await quiet()
  check(groupHead("态度")?.getAttribute("aria-expanded") === "false", "a group folds")
  await type(t("prompts.searchLabel"), "喝了酒")
  check(groupHead("态度")?.getAttribute("aria-expanded") === "true", "search opens the group it matches in")
  await type(t("prompts.searchLabel"), "")
  await press(t("prompts.editGroup", { name: "态度" }))
  await type(t("prompts.groupName"), "心情")
  fields(t("prompts.groupName"))[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  await settled()
  check(tipsy()?.group === "心情" && groupHead("心情"), `a group is renamed: ${JSON.stringify(tipsy())}`)
  await press(t("prompts.editGroup", { name: "心情" }))
  await press(t("prompts.ungroup"))
  await settled()
  check(tipsy() && !("group" in tipsy()!) && !groupHead("心情"), "a cleared group leaves its entries on their own")

  await filter("条件")
  await press("添加")
  await type("提示词标题", "霜降")
  await type("提示词正文", "窗棂结霜。")
  await pickMode("手动")
  await press("关闭")
  await settled()
  const frost = last().lore.find((entry) => entry.title === "霜降")
  check(
    frost?.access?.model === false &&
      frost.access.player &&
      rows("霜降")[0]?.textContent?.includes(t("prompts.waiting")),
    "a manual entry with a blank condition still waits",
  )

  // what waits is said on its row and by the one key to the assistant, which names the card and leaves the box no words
  check(says(2), `the key counts the conditions waiting: ${companion().outerHTML}`)
  await openRow("微醺")
  check(!sources().length, "an entry still waiting has no gate to show")
  await type(t("prompts.condition"), "喝了两杯以后")
  await press("关闭")
  const beforeTalk = requests.length
  companion().click()
  await quiet()
  const talk = activeOf(registry.get(tabs))
  const boxed = registry.get(homeDrafts)[draftKeyOf(talk)]
  check(pg() === "manuscript" && talk.beside === "draft", "the assistant opens beside the workshop")
  check(
    !boxed?.text && boxed?.refs?.map((ref) => ref.id).join() === "made",
    `its box names the card and holds no words: ${JSON.stringify(boxed)}`,
  )
  check(registry.get(draftSettings)[draftKeyOf(talk)]?.mode === "agent" && says(0), "it is an agent's, its key at rest")
  check(
    !requests.slice(beforeTalk).some((r) => r.startsWith("POST")),
    `nothing is sent on its own: ${requests.slice(beforeTalk).join(", ")}`,
  )
  companion().click()
  await quiet()
  check(says(2), "closed again, the key says what waits")
  check(
    (await flushDesk()) === true && tipsy()?.condition === "喝了两杯以后",
    "the desk is saved before a line beside it goes out",
  )

  // Switch back to Tab 1 to test conflict / reread / preview / Back / Escape / export / delete
  await press("卡面与开场")
  put({ ...last(), title: "终端装的", guard: ["不替玩家说话"] })
  await press("一句话简介")
  await type("一句话简介", "本地摘要")
  await press("关闭")
  await settled()
  check(last().summary === "本地摘要" && last().title === "终端装的", "independent edits merge on retry")
  const elsewhere = { ...last(), summary: "外部摘要" }
  put(elsewhere)
  const stood = saves.length
  await press("一句话简介")
  await type("一句话简介", "这一页的旧稿")
  await press("关闭")
  await settled()
  check(
    unsaved() && saves.length === stood && held.get("made")!.title === "终端装的",
    "a card changed elsewhere is not written over",
  )
  await press("请求预览")
  check(pg() === "manuscript" && unsaved(), "a conflict keeps Preview on the manuscript")
  await press(t("inspector.detail"))
  const stale = flat(document.querySelector<HTMLElement>('[role="dialog"]')?.innerText)
  check(
    ["在别处被改过了", "/summary", "外部摘要"].every((s) => stale.includes(s)),
    `the conflict is named by its field and the shelf's text: ${stale}`,
  )
  await press("重新读取")
  check(
    await until(
      () => fields("卡片名")[0]?.value === "终端装的" && !unsaved() && held.get("made")?.summary === "外部摘要",
    ),
    `read again, the page is the shelf's card: ${fields("卡片名")[0]?.value}`,
  )

  // Preview flushes pending edit
  await press("一句话简介")
  await type("一句话简介", "预览前的最后一笔")
  await press("关闭")
  await press("请求预览")
  check(pg() === "prompt-tree" && last().summary === "预览前的最后一笔", "preview flushes the pending edit")
  close()
  await quiet()

  // Browser export immediately after typing flushes pending edits; failed delete keeps desk alive
  await type("卡片名", "刚改完立刻导出")
  document.querySelector<HTMLAnchorElement>('a[aria-label="导出卡片"]')!.click()
  check(
    await until(() => exported.at(-1) === "刚改完立刻导出"),
    `browser export flushes pending edit before downloading: ${JSON.stringify(exported)}`,
  )
  failNextDelete = true
  await press("删除卡片")
  await press("删除", document.querySelector(".confirm")!)
  check(
    await until(
      () =>
        pg() === "manuscript" &&
        !unsaved() &&
        document.querySelector(".app-toast")?.textContent?.includes(t("workshop.removeFailed")),
    ),
    "failed delete notifies via toast without polluting autosave standing on ManuscriptPage",
  )
  await type("卡片名", "删失败后仍能保存")
  check(
    await until(() => held.get("made")?.title === "删失败后仍能保存"),
    "desk keeps saving edits after a failed delete",
  )

  // Storybook secondary entry: clicking WorkshopRow opens import modal; invalid state path shows inline alert; valid mounts & removes
  const agent = createAgent({ allow: () => true })
  await press("管理外挂剧本")
  check(
    await until(() => Boolean(document.querySelector('.import-modal .import-card input[type="file"]'))),
    "storybook import modal opens via distinct trigger label",
  )
  const modalSnap = agent.snapshot()
  const modalLabels = modalSnap.map((e) => e.label).filter(Boolean)
  const dupLabels = modalLabels.filter((l, i) => modalLabels.indexOf(l) !== i)
  check(dupLabels.length === 0, `storybook modal has no duplicate accessible names: ${dupLabels.join(", ")}`)

  const sendBookFile = (file: File) => {
    const bookInput = document.querySelector<HTMLInputElement>('.import-modal .import-card input[type="file"]')!
    const dtBook = new DataTransfer()
    dtBook.items.add(file)
    bookInput.files = dtBook.files
    bookInput.dispatchEvent(new Event("change", { bubbles: true }))
  }
  const sendBook = (obj: unknown, name: string) =>
    sendBookFile(new File([JSON.stringify(obj)], name, { type: "application/json" }))

  // Oversized file hits shared StructuredFileDrop file-too-large check
  sendBookFile(new File([new Uint8Array(CARD_BYTES + 1)], "huge.storybook.json", { type: "application/json" }))
  check(
    await until(() =>
      flat(document.body.textContent).includes(flat(t("cards.tooLarge", { n: CARD_BYTES / (1024 * 1024) }))),
    ),
    "storybook modal reports file-too-large via shared StructuredFileDrop",
  )

  sendBook(
    {
      knots: [
        {
          id: "s",
          kind: "start",
          title: "起点",
          brief: "开局",
          diverts: [{ to: "e", when: { path: "/ghost", is: 1 } }],
        },
        { id: "e", kind: "end", title: "终局", brief: "结束" },
      ],
    },
    "bad.storybook.json",
  )
  check(
    await until(() => {
      const alert = document.querySelector('.import-modal [role="alert"]')
      const pre = alert?.querySelector("pre.mono")
      return (
        !held.get("made")?.storybook &&
        Boolean(alert?.textContent?.includes(t("workshop.storybookInvalid"))) &&
        Boolean(pre?.textContent?.includes("storybook.knots.s.diverts[0].when"))
      )
    }),
    "workshop refuses storybook with invalid state path inline in modal with monospace diagnostic block",
  )
  sendBook(
    {
      knots: [
        {
          id: "s",
          kind: "start",
          title: "盐道启程",
          pipeline: { narrate: false },
          brief: "开局",
          diverts: [{ to: "e", when: { path: "/warmth", op: "gte", value: 5 } }],
        },
        { id: "e", kind: "end", title: "终局", brief: "结束" },
      ],
    },
    "good.storybook.json",
  )
  check(
    await until(
      () => held.get("made")?.storybook?.knots.length === 2 && flat(document.body.textContent).includes("盐道启程"),
    ),
    "workshop mounts valid storybook and displays summary in WorkshopRow",
  )
  const setStage = async (stage: "narrate" | "lookup", on: boolean) => {
    const ref = `${t("policy.title")} · ${t(`policy.${stage}`)}`
    const result = await agent.act({ steps: [{ ref, action: "setChecked", args: [on] }] })
    check(result.ok, `set the card's ${stage}: ${result.error?.message}`)
  }
  const pipeline = () => held.get("made")?.pipeline
  const lookup = document.querySelector(`[aria-label="${t("policy.title")} · ${t("policy.lookup")}"]`)
  const restore = `${t("policy.title")} · ${t("policy.reset")}`
  check(!key(restore), "a card that declares no stage has nothing to restore")
  await setStage("lookup", false)
  check(await until(() => pipeline()?.lookup === false), "a stage turned off is written into the card")
  await setStage("lookup", true)
  check(await until(() => pipeline()?.lookup === true), "back on it is the card's own word")
  check(lookup?.closest("li")?.dataset.from === "card", "read as the card's, never as something laid over it")
  check(!document.querySelector(".policy-stage button:not([role=switch])"), "a row holds its switch alone")
  await press(restore)
  check(
    await until(() => !pipeline() && held.get("made")?.storybook?.knots[0]?.pipeline?.narrate === false),
    "restored, the card declares nothing, and a knot keeps its own",
  )
  check(!key(restore), "and there is nothing left to restore")
  await setStage("narrate", false)
  check(await until(() => pipeline()?.narrate === false), "workshop closes narration")
  check(lookup?.closest("li")?.dataset.from === "unasked", "undeclared lookup idles")
  await setStage("lookup", true)
  check(await until(() => pipeline()?.lookup === true), "turned on there it is asked for explicitly")
  await press("管理外挂剧本")
  check(
    await until(
      () =>
        Boolean(document.querySelector('[aria-label="导出外挂剧本"]')) &&
        Boolean(document.querySelector('[aria-label="移除外挂剧本"]')),
    ),
    "storybook modal shows Export and Remove buttons when mounted",
  )
  await press("移除外挂剧本")
  check(await until(() => held.get("made")?.storybook === undefined), "removing storybook clears Card.storybook")

  // Deleting from ManuscriptPage returns to Workshop list
  await press("删除卡片")
  await press("删除", document.querySelector(".confirm")!)
  check(
    await until(() => pg() === "workshop" && !held.has("made")),
    `deleting from ManuscriptPage returns to Workshop list: ${words()}`,
  )
  await press("导入卡片")
  const fileInput = document.querySelector<HTMLInputElement>('.import-card input[type="file"]')!
  const dt = new DataTransfer()
  dt.items.add(new File(["id: imported\ntitle: 导入卡\n"], "imported.yaml"))
  fileInput.files = dt.files
  fileInput.dispatchEvent(new Event("change", { bubbles: true }))
  check(
    await until(() => !document.querySelector(".import-card") && words().includes("导入卡")),
    `importing directly in Workshop adds the card to the list: ${words()}`,
  )

  // 衍生产物: what the card's code relies on is a fact here, its words and trigger the author's; the rest is free
  const inner = {
    id: ProductId.make("inner"),
    label: "理的心声",
    schema: { type: "object", properties: { mood: { type: "string" } }, required: ["mood"] },
    text: "写出她的心绪。",
  }
  const gatedAside = {
    id: ProductId.make("aside"),
    label: "雨夜旁白",
    text: "写一段雨声。",
    inputPhase: "postState" as const,
    when: { path: "/warmth", op: "gte" as const, value: 5 },
  }
  const arbiter: AgentDefinition = {
    id: "arbiter",
    name: "裁判",
    description: "裁定争议",
    knowledge: [],
    capabilities: [],
    works: {
      product: {
        prompt: { parts: [{ kind: "input", slot: "task" }] },
        packs: [],
        completion: { kind: "json" },
        cadence: "oneshot",
        budget: {},
      },
    },
  }
  const wired: Card = {
    ...blank("wired", "圣女手记"),
    state: made.state,
    agents: [arbiter],
    theaters: [inner, gatedAside],
    views: [{ id: ProductId.make("hud"), html: "<p></p>", consumes: [inner.id] }],
  }
  put(wired)
  origins.set(wired.id, { via: "file" })
  await editCard(wired.id, "products", { itemId: "inner" })
  await quiet()
  check(
    await until(() => document.activeElement?.getAttribute("data-pack-item") === "inner"),
    "an output asked for by id has the focus in its tab",
  )
  const outputRow = (id: string) => flat(document.querySelector<HTMLElement>(`[data-pack-item="${id}"]`)?.innerText)
  check(
    outputRow("inner").endsWith(t("writing.kindView") + t("packs.everyTurn")) &&
      outputRow("aside").endsWith(t("prompts.modeConditional") + t("writing.kindTheater") + t("packs.everyTurn")),
    `rows say what the card makes of each output: ${outputRow("inner")} / ${outputRow("aside")}`,
  )
  const beforeWired = saves.length
  const act = async (...steps: { ref: string; action: string; args?: unknown[] }[]) => {
    const result = await agent.act({ steps })
    check(result.ok, `${steps.map((s) => s.ref).join(", ")}: ${result.error?.message}`)
    await quiet()
  }
  const openOutput = (name: string) => act({ ref: t("packs.editTheater", { name }), action: "press" })
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
  const kinds = () => dialog().querySelector(`[role="radiogroup"][aria-label="${t("packs.kind")}"]`)
  await openOutput("理的心声")
  check(showsOnly({ schema: inner.schema }), `an output of its own shape shows it: ${sources().join()}`)
  check(!kinds() && !key(t("common.delete"), dialog()), "a bound output offers neither another kind nor Delete")
  await act({ ref: t("common.save"), action: "press" })
  await settled()
  check(saves.length === beforeWired, "saving an output as it was read writes nothing")
  await openOutput("理的心声")
  await act(
    { ref: t("packs.prompt"), action: "setValue", args: ["写出{{mentor}}的心绪。"] },
    { ref: t("packs.trigger"), action: "setValue", args: [t("packs.manual")] },
    { ref: t("common.save"), action: "press" },
  )
  await settled()
  check(
    JSON.stringify(last().theaters) ===
      JSON.stringify([{ ...inner, text: "写出{{mentor}}的心绪。", trigger: "demand" }, gatedAside]),
    `a bound output keeps its schema through an edit: ${JSON.stringify(last().theaters)}`,
  )
  await openOutput("雨夜旁白")
  check(showsOnly({ when: gatedAside.when }), `a conditional output shows what it waits for: ${sources().join()}`)
  check(!kinds() && key(t("common.delete"), dialog()), "a conditional output keeps its kind and can be deleted")
  await act({ ref: t("common.cancel"), action: "press" })
  await press(t("common.add"))
  check(kinds(), "a new output picks its kind")
  await act(
    { ref: t("packs.kind"), action: "setValue", args: [t("writing.kindComposer")] },
    { ref: t("writing.name"), action: "setValue", args: ["接下来"] },
    { ref: t("packs.prompt"), action: "setValue", args: ["给出三条行动。"] },
    { ref: t("common.save"), action: "press" },
  )
  await settled()
  const made3 = () => last().theaters?.[2]
  const { id: ownId } = made3()!
  check(
    ownId.startsWith("th") && made3()?.surface === "composer" && !made3()?.inputPhase && !made3()?.agentRef,
    `a card's own action options have an id of their own, and say no more than was picked: ${JSON.stringify(made3())}`,
  )
  const rekind = async (kind: "writing.kindTheater" | "writing.kindComposer") => {
    await openOutput("接下来")
    await act({ ref: t("packs.kind"), action: "setValue", args: [t(kind)] }, { ref: t("common.save"), action: "press" })
    await settled()
    return made3()
  }
  const asTheater = await rekind("writing.kindTheater")
  check(
    asTheater?.id === ownId && !asTheater.surface && last().theaters?.length === 3,
    `another kind keeps the id: ${JSON.stringify(asTheater)}`,
  )
  await rekind("writing.kindComposer")

  // when it is written, and by whom: a placeholder of the state decides the first, and gives it back as it goes
  const timing = () =>
    [...dialog().querySelectorAll<HTMLElement>(`[aria-label="${t("packs.timing")}"] [role="radio"]`)].map(
      (radio) =>
        `${flat(radio.innerText)}${radio.getAttribute("aria-checked") === "true" ? "*" : ""}${radio.matches(":disabled, [aria-disabled='true']") ? "-" : ""}`,
    )
  const [scene, post] = [flat(t("packs.withProse")), flat(t("packs.afterState"))]
  const showsTiming = (...now: string[]) => check(timing().join() === now.join(), `timing: ${timing().join()}`)
  await openOutput("接下来")
  showsTiming(`${scene}*`, post)
  const prompt = (words: string) => act({ ref: t("packs.prompt"), action: "setValue", args: [words] })
  const reads = () => dialog().querySelector(".product-reads")?.textContent ?? ""
  const because = (...what: ("packs.readsWhen" | "packs.readsHole")[]) =>
    [t("packs.readsState"), ...what.map((key) => t(key))].join(" · ")
  check(reads() === "", `one that reads no state gives no reason: ${reads()}`)
  await prompt("潮位 {{state.warmth}}，给出三条行动。")
  showsTiming(`${scene}-`, `${post}*`)
  check(reads() === because("packs.readsHole"), `one that has to wait says what of it reads the state: ${reads()}`)
  await prompt("给出三条行动。")
  showsTiming(`${scene}*`, post)
  // whoever writes it with no model for the work: a key beside the pick leads to it, the output kept on the way
  const pickModel = `${t("packs.writer")} · ${t("policy.pickModel")}`
  check(!key(pickModel, dialog()), "with nothing known of the roles nothing is said")
  registry.set(agents, rolesOn())
  await quiet()
  await prompt("给出四条行动。")
  await press(pickModel, dialog())
  check(await until(() => registry.get(page) === "settings"), "it opens the role's settings")
  await settled()
  check(made3()?.text === "给出四条行动。", `with what was written kept: ${JSON.stringify(made3())}`)
  registry.set(agents, [])
  close()
  await quiet()
  await openOutput("接下来")
  await prompt("给出三条行动。")
  await act({ ref: t("packs.timing"), action: "setValue", args: [t("packs.afterState")] })
  const writer = () => dialog().querySelector<HTMLElement>(`button[aria-label="${t("packs.writer")}"]`)!
  check(flat(writer().innerText) === t("agents.worldkeeper"), `the default writes it: ${writer().innerText}`)
  writer().click()
  await quiet()
  const roles = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  check(
    roles()
      .map((row) => flat(row.innerText))
      .join() === [t("agents.worldkeeper"), t("agents.sweep"), "裁判"].join(),
    `the card's companion stands among them: ${roles()
      .map((row) => row.innerText)
      .join()}`,
  )
  roles().at(-1)!.click()
  await quiet()
  await act({ ref: t("common.save"), action: "press" })
  await settled()
  check(
    made3()?.inputPhase === "postState" && made3()?.agentRef === "arbiter",
    `both picks are kept, the companion by its local name: ${JSON.stringify(made3())}`,
  )
  check(outputRow(ownId).includes(post), `its row says it waits for the state: ${outputRow(ownId)}`)
  check(
    outputRow(ownId).includes("裁判") && !outputRow("inner").includes(flat(t("agents.worldkeeper"))),
    `and who writes it, where that is not the default: ${outputRow(ownId)}`,
  )
  await openOutput("雨夜旁白")
  showsTiming(`${scene}-`, `${post}*`)
  check(reads() === because("packs.readsWhen"), `a condition is a reason too: ${reads()}`)
  await act({ ref: t("common.cancel"), action: "press" })
  await openOutput("接下来")
  check(!sources().length, "a plain output shows no source")
  await press(t("common.delete"), dialog())
  await press(t("common.delete"), document.querySelector(".confirm")!)
  await settled()
  check(last().theaters?.length === 2, "an unbound output is deleted")

  // 状态: each entry at the top of the card's state is one row, its two texts edited over the source of the rest
  const tidal: Card = {
    ...blank("tidal", "潮渡"),
    state: {
      schema: {
        type: "object",
        "x-kept": [{ of: "the author" }],
        $defs: { air: { "x-prompt": "雾气怎样压着人", type: "string", maxLength: 12 } },
        properties: {
          tide: { "x-prompt": "晚潮漫上石阶加 1", type: "integer", minimum: 0, maximum: 3, "x-label": "潮位" },
          boat: {
            type: "object",
            "x-prompt": "渡船停在哪里",
            properties: { moor: { enum: ["岸边", "江心"], "x-label": "泊处" }, aboard: { type: "boolean" } },
            required: ["moor"],
          },
          purse: { type: "integer", "x-authority": "logic", "x-label": "钱袋", "x-hidden": true },
          bank: { $ref: "#/$defs/air" },
          stream: { $ref: "#/$defs/air" },
        },
        required: ["tide", "boat"],
      },
      initial: { tide: 1, boat: { moor: "岸边", aboard: false }, purse: 12, bank: "薄", stream: "浓" },
    },
    logic: "export function act(state) { return { state } }",
    theaters: [gatedAside],
  }
  const still = blank("still", "静物")
  for (const card of [tidal, still]) {
    put(card)
    origins.set(card.id, { via: "file" })
  }
  await editCard(tidal.id, "products", { itemId: "state:/tide" })
  await quiet()
  check(
    await until(() => document.activeElement?.getAttribute("data-pack-item") === "state:/tide"),
    "a state field asked for by its place has the focus",
  )
  const listed = () =>
    [...document.querySelectorAll<HTMLElement>("[data-pack-item]")].map((row) => row.getAttribute("data-pack-item"))
  const pills = () =>
    [...document.querySelectorAll<HTMLElement>(".workbench-filter-btn")].map((pill) => flat(pill.innerText)).join("/")
  const FIELDS = ["tide", "boat", "purse", "bank", "stream"].map((at) => `state:/${at}`)
  check(
    listed().join() === [...FIELDS, "aside"].join(),
    `the state stands over the outputs, an object one row whatever it holds: ${listed().join()}`,
  )
  check(pills() === "全部6/状态5/每轮1/按需0/手动0", `each filter counts what it shows: ${pills()}`)
  check(
    outputRow("state:/tide") === "潮位晚潮漫上石阶加1数值0–3初始1" &&
      outputRow("state:/boat") === "boat渡船停在哪里对象" &&
      outputRow("state:/purse") === "钱袋数值初始12逻辑托管" &&
      outputRow("state:/stream") === "stream雾气怎样压着人文本初始浓",
    `a row says the name, the guidance, the shape and the start: ${FIELDS.map(outputRow).join(" / ")}`,
  )
  await filter("状态")
  check(listed().join() === FIELDS.join(), `状态 lists the state alone: ${listed().join()}`)
  await filter("每轮")
  check(listed().join() === "aside", `a trigger lists outputs alone: ${listed().join()}`)
  await filter("全部")
  await type(t("writing.searchEntries"), "渡船停在")
  check(listed().join() === "state:/boat", `a search reads the guidance: ${listed().join()}`)
  await type(t("writing.searchEntries"), "")

  const openField = (name: string) => act({ ref: t("workshop.editState", { name }), action: "press" })
  const beforeState = saves.length
  await openField("潮位")
  check(
    dialog().querySelectorAll("input, textarea").length === 2 &&
      !dialog().querySelector('[role="radio"]') &&
      dialog().querySelector<HTMLInputElement>("input")?.value === "潮位",
    "a field opens on its name and its guidance, and edits nothing of its structure",
  )
  check(
    showsOnly({ key: "tide", schema: { type: "integer", minimum: 0, maximum: 3 }, initial: 1 }),
    `under them stands the rest of it, the key included and the two texts not said twice: ${sources().join()}`,
  )
  await act({ ref: t("common.save"), action: "press" })
  await settled()
  check(saves.length === beforeState, "saving a field as it was read writes nothing")
  await openField("潮位")
  await act(
    { ref: t("writing.name"), action: "setValue", args: ["晚潮"] },
    { ref: t("workshop.statePrompt"), action: "setValue", args: ["江水漫过石阶加 1，退落减 1"] },
    { ref: t("common.save"), action: "press" },
  )
  await settled()
  check(
    JSON.stringify(last()) ===
      JSON.stringify(tidal).replace("晚潮漫上石阶加 1", "江水漫过石阶加 1，退落减 1").replace("潮位", "晚潮"),
    `an edit moves the field's two texts and nothing else: ${JSON.stringify(last().state)}`,
  )
  check(outputRow("state:/tide").startsWith("晚潮江水漫过石阶"), `the row follows: ${outputRow("state:/tide")}`)

  // an object is named and guided whole; what it holds is read below, its options and its start as the card has them
  await openField("boat")
  check(
    dialog().querySelector<HTMLInputElement>("input")?.value === "boat",
    "a field without x-label opens with its key as its name",
  )
  check(
    showsOnly({
      key: "boat",
      schema: {
        type: "object",
        properties: { moor: { enum: ["岸边", "江心"], "x-label": "泊处" }, aboard: { type: "boolean" } },
        required: ["moor"],
      },
      initial: { moor: "岸边", aboard: false },
    }),
    `an object's fields are read in its source: ${sources().join()}`,
  )
  await act(
    { ref: t("writing.name"), action: "setValue", args: ["渡船"] },
    { ref: t("workshop.statePrompt"), action: "setValue", args: ["渡船停在哪里，你在不在船上"] },
    { ref: t("common.save"), action: "press" },
  )
  await settled()
  check(
    outputRow("state:/boat") === "渡船渡船停在哪里，你在不在船上对象",
    `its row says its name: ${outputRow("state:/boat")}`,
  )

  // a `$ref` field's words are its definition's: written there, read by every field that names it
  await openField("stream")
  check(
    showsOnly({
      key: "stream",
      schema: { $ref: "#/$defs/air" },
      initial: "浓",
      $defs: { air: { type: "string", maxLength: 12 } },
    }),
    `a reference stands with what it refers to: ${sources().join()}`,
  )
  await act(
    { ref: t("workshop.statePrompt"), action: "setValue", args: ["江上的雾有多浓；没写到就不变"] },
    { ref: t("common.save"), action: "press" },
  )
  await settled()
  check(
    ["bank", "stream"].every((at) => outputRow(`state:/${at}`).startsWith(`${at}江上的雾有多浓`)),
    `both fields of the definition follow: ${outputRow("state:/bank")} / ${outputRow("state:/stream")}`,
  )
  check(
    JSON.stringify(last().state) ===
      JSON.stringify(tidal.state)
        .replace("晚潮漫上石阶加 1", "江水漫过石阶加 1，退落减 1")
        .replace("潮位", "晚潮")
        .replace("渡船停在哪里", "渡船停在哪里，你在不在船上")
        .replace('"required":["moor"]', '"required":["moor"],"x-label":"渡船"')
        .replace("雾气怎样压着人", "江上的雾有多浓；没写到就不变"),
    `the card has the edited words, each where the schema held it: ${JSON.stringify(last().state)}`,
  )

  // a field card.logic owns takes a name, never guidance no one would read
  await openField("钱袋")
  check(
    dialog().querySelectorAll("input, textarea").length === 1 &&
      flat(dialog().innerText).includes(t("workshop.stateLogic")) &&
      flat(dialog().innerText).includes(t("workshop.stateHidden")),
    `a field of the logic's says so and asks for no guidance: ${flat(dialog().innerText)}`,
  )
  await act({ ref: t("writing.name"), action: "setValue", args: ["盘缠"] }, { ref: t("common.save"), action: "press" })
  await settled()
  check(outputRow("state:/purse").startsWith("盘缠"), `its name is saved: ${outputRow("state:/purse")}`)

  await editCard(still.id, "products")
  await quiet()
  check(
    words().includes(flat(t("workshop.noProducts"))) && !listed().length,
    `a card with neither says so in one line: ${words()}`,
  )
}
fixture.run(
  async () => {
    try {
      await run()
    } finally {
      removeEventListener("keydown", onKey)
    }
  },
  { snapshot: () => requests },
)
