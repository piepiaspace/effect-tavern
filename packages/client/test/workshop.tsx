// The workshop in a real browser (test/ui.ts builds this beside test/cards.tsx): its two pages as the app mounts them,
// over a stand-in for the server's shelf. Verifies the dual-tab ManuscriptPage (Tab 1: 卡面与开场, Tab 2: 提示词
// reusing PromptsTab(source="card")), POV/persona controls, lossless round-trip, read-only badges, access.player=false
// preservation on card lore, conflict handling, export/delete, and zero Solid 2.0 diagnostics.
import { render } from "@solidjs/web"
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { loreLayers, type Card } from "@effect-tavern/runtime/src/card.ts"
import { Show } from "solid-js"
import { read } from "../src/bridge.ts"
import { ImportCardDialog } from "../src/cards.tsx"
import { Confirm } from "../src/controls.tsx"
import { flip, locale } from "../src/i18n.ts"
import { close, onKey, open } from "../src/pages.ts"
import { page, type ShelfCard } from "../src/store.ts"
import { ManuscriptPage, Workshop } from "../src/workshop.tsx"
import { quiet, tracked, until, defects } from "./settle.ts"
import "../src/app.css"

const bridge = installDiagnosticsBridge()
bridge.begin()
if (locale() !== "zh-CN") flip()
addEventListener("keydown", onKey)

// ── the server's side, as far as these pages ask ──
const blank = (id: string, title?: string): Card => ({
  id,
  ...(title && { title }),
  fiction: [],
  greetings: [],
  rules: { fields: [], actions: [] },
  lore: [],
  guard: [],
})
/** A card made elsewhere: fiction with `when`, multi-layer lore, and a hidden on_demand lore entry. */
const made: Card = {
  ...blank("made", "盐道"),
  fiction: [
    { id: "town", label: "镇子", text: "盐道上的镇子。" },
    { id: "warm", text: "她笑了。", when: { path: "fields.warmth", op: "gte", value: 5 } },
    { id: "reply", text: "请进。", role: "assistant" },
  ],
  greetings: [{ note: "从雨里写起。" }],
  rules: { fields: [{ path: "warmth", type: "int", min: 0, max: 10, initial: 0 }], actions: [] },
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
const post = globalThis.fetch
const requests: string[] = []
const saves: Card[] = []
const exported: string[] = []
let failNextDelete = false
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  requests.push(`${method} ${path}`)
  const body = typeof init?.body === "string" ? init.body : ""
  if (method === "GET" && path === "/cards") return Response.json(shelf())
  if (method === "POST" && path === "/cards/new") {
    const card = blank("card-0001", (JSON.parse(body) as { title?: string }).title)
    put(card)
    origins.set(card.id, { via: "workshop" })
    return Response.json({ card: shelf().find((c) => c.id === card.id), cards: shelf() })
  }
  if (method === "POST" && path.startsWith("/cards")) {
    const id = /^id: (\S+)/m.exec(body)?.[1]
    if (!id) return Response.json({ error: "error schema $: no id", code: "card-invalid" }, { status: 400 })
    const card = blank(id, /^title: (.+)/m.exec(body)?.[1] ?? id)
    put(card)
    origins.set(card.id, { via: "file" })
    return Response.json({ card: shelf().find((c) => c.id === card.id), cards: shelf() })
  }
  if (method === "DELETE" && path.startsWith("/cards/")) {
    if (failNextDelete) {
      failNextDelete = false
      return Response.json({ error: "storage busy" }, { status: 503 })
    }
    const id = decodeURIComponent(path.slice(7))
    held.delete(id)
    origins.delete(id)
    return Response.json(shelf())
  }
  if (method === "GET" && path.endsWith("/export.yaml")) {
    const id = decodeURIComponent(path.slice(7, -12))
    const found = held.get(id)
    if (!found) return Response.json({ error: `no card ${id}` }, { status: 404 })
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
    if (!held.has(id)) return Response.json({ error: `no card ${id}` }, { status: 404 })
    return Response.json({ standing: { status: "clean", hash: "0".repeat(64), updatedAt: null }, rev: revOf(id) })
  }
  const whole = /^\/cards\/([^/]+)\/whole$/.exec(path)
  if (whole) {
    const id = decodeURIComponent(whole[1])
    if (!held.has(id)) return Response.json({ error: `no card ${id}` }, { status: 404 })
    if (method === "GET") return Response.json({ card: held.get(id), rev: revOf(id) })
    const { card, rev } = JSON.parse(body) as { card: Card; rev: string }
    if (rev !== revOf(id))
      return Response.json({ error: `card ${id} has changed since it was read`, code: "card-changed" }, { status: 409 })
    // the gate, as far as this page can trip it: a legacy macro in fiction or lore text
    const badFiction = card.fiction.find((f) => f.text?.includes("{{setvar"))
    const badLore = card.lore.find((e) => loreLayers(e).some((l) => l.includes("{{setvar")))
    if (badFiction || badLore)
      return Response.json(
        {
          error: `error unsupported-macro ${badFiction ? `fiction.${badFiction.id}.text` : `lore.${badLore!.id}.text`}: {{setvar}} is not supported`,
          code: "card-invalid",
        },
        { status: 400 },
      )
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
      </Show>
      <Show when={pg() === "manuscript"}>
        <ManuscriptPage />
      </Show>
      <ImportCardDialog />
      <Confirm />
    </div>
  ),
  document.getElementById("root")!,
)

const failures: string[] = []
const check = (ok: unknown, what: string) => ok || failures.push(what)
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
const settled = async () => {
  await until(() => document.querySelector(".workshop-standing")?.getAttribute("aria-busy") !== "true")
  await quiet()
}
const last = () => saves.at(-1)!

const run = async () => {
  open("workshop")
  await quiet()
  check(words().includes("盐道") && key("新建卡片"), `the list shows the shelf and New: ${words()}`)

  // New card opens on Tab 1 (卡面与开场) with POV pills, persona field, and openings
  await press("新建卡片")
  check(requests.includes("POST /cards/new") && held.has("card-0001"), `New makes a card: ${requests.join(", ")}`)
  check(fields("卡片名")[0]?.value === "未命名卡片", `the new card is open: ${fields("卡片名")[0]?.value}`)
  check(key("卡面与开场") && key("提示词"), "dual-tab bar renders 卡面与开场 and 提示词")
  check(fields("默认玩家人设").length === 1, "persona textarea shows when pov is not 自由叙事")

  // Switching POV to 自由叙事 shows 视角提示词 and hides persona textarea; switching to 第一人称 shows persona + {{user}}
  check(fields("视角提示词").length === 0, "pov prompt textarea hides under 跟随玩家")
  await press("自由叙事")
  check(fields("默认玩家人设").length === 0, "persona textarea hides under 自由叙事")
  check(fields("视角提示词").length === 1, "pov prompt textarea shows under 自由叙事")
  await type("视角提示词", "全知第三人称镜头。")
  await settled()
  check(
    last().pov === "none" && last().povText === "全知第三人称镜头。",
    `pov + povText saved: ${JSON.stringify(last())}`,
  )
  await press("第一人称")
  check(fields("默认玩家人设").length === 1 && fields("user").length === 1, "persona + {{user}} return under 第一人称")
  await type("user", "沈青")
  await type("默认玩家人设", "落魄书生")
  await type("卡片名", "雨夜")
  await settled()
  check(
    last().title === "雨夜" &&
      last().pov === "first" &&
      last().povText === undefined &&
      last().persona === "落魄书生" &&
      last().names?.user === "沈青",
    `Tab 1 fields saved: ${JSON.stringify(last())}`,
  )
  check(flat(document.querySelector(".workshop-standing")?.textContent) === "已保存", "the page says it is saved")

  // Add an opening, confirm empty opening is not saved until typed
  const beforeOpening = saves.length
  await press("添加开场")
  await settled()
  check(saves.length === beforeOpening && blocks("openings").length === 1, "empty opening is not saved")
  await type("开场白", "门开了。")
  await press("关闭")
  await settled()
  check(last().greetings[0]?.text === "门开了。", "opening saved")

  // A new, untitled standing prompt gets its display title from the body immediately.
  await press("提示词")
  await press("新建提示词")
  await type("提示词正文", "盐帮是城里最大的帮会。")
  await press("关闭")
  await settled()
  check(
    last().fiction.length === 0 &&
      last().lore[0]?.text === "盐帮是城里最大的帮会。" &&
      last().lore[0].activation === "always",
    `new standing prompt saved to card.lore: ${JSON.stringify(last())}`,
  )
  check(document.querySelector(".prompt-row-title")?.textContent === last().lore[0]?.text, "new prompt uses its hook")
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

  // Gate refusal on prompt text shows notice, and Play stays on the page
  const beforeRefuse = saves.length
  document.querySelector<HTMLButtonElement>(".prompt-row")?.click()
  await quiet()
  await type("提示词正文", "盐帮。{{setvar::x::1}}")
  await settled()
  const notice = flat(document.querySelector<HTMLElement>(".workshop-notice")?.innerText)
  check(
    notice.includes("没有保存") && notice.includes("unsupported-macro") && saves.length === beforeRefuse,
    `a refused save says why: ${notice}`,
  )
  await press("关闭")
  await press("去游玩")
  check(Boolean(document.querySelector(".workshop-notice")), "Play stays on a refused save")
  document.querySelector<HTMLButtonElement>(".prompt-row")?.click()
  await quiet()
  await type("提示词正文", "盐帮是城里最大的帮会。")
  await settled()
  check(!document.querySelector(".workshop-notice") && saves.length === beforeRefuse, "text put back clears the notice")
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
  await press("从雨里写起。")
  check(fields("开场指令")[0]?.value === "从雨里写起。", "note-only opening shows its direction")
  await type("开场指令", "从雪里写起。")
  await press("关闭")
  await settled()
  check(
    last().greetings[0]?.note === "从雪里写起。" && !last().greetings[0].text,
    "editing a direction keeps the dynamic opening",
  )

  await press("提示词")
  const listText = flat(document.querySelector<HTMLElement>(".prompt-list")?.innerText)
  check(
    ["仅叙事", "fields.warmth≥5", "assistant", "2层", "解锁", "never"].every((badge) => listText.includes(badge)),
    `fiction roles and conditions, layer counts and gates are visible: ${listText}`,
  )
  // Plain fiction ("镇子") has unlocked mode tabs (按需 is enabled)
  const plainFictionRow = [...document.querySelectorAll<HTMLButtonElement>(".prompt-row")].find((r) =>
    r.textContent?.includes("镇子"),
  )
  plainFictionRow?.click()
  await quiet()
  const autoTab = [...document.querySelectorAll<HTMLButtonElement>(".prompt-mode-tab")].find((b) =>
    b.textContent?.includes("按需"),
  )
  check(autoTab && !autoTab.disabled, "plain fiction allows switching to 按需")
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

  // Switch back to Tab 1 to test conflict / reread / preview / Back / Escape / export / delete
  await press("卡面与开场")
  const elsewhere = { ...last(), title: "终端装的", guard: ["不替玩家说话"] }
  put(elsewhere)
  const stood = saves.length
  await type("一句话简介", "这一页的旧稿")
  await settled()
  const stale = flat(document.querySelector<HTMLElement>(".workshop-notice")?.innerText)
  check(
    stale.includes("在别处被改过了") && saves.length === stood && held.get("made")!.title === "终端装的",
    `a card changed elsewhere is not written over: ${stale}`,
  )
  await press("请求预览")
  check(pg() === "manuscript" && words().includes("在别处被改过了"), "a conflict keeps Preview on the manuscript")
  await press("重新读取")
  check(
    await until(
      () =>
        fields("卡片名")[0]?.value === "终端装的" &&
        fields("一句话简介")[0]?.value === "" &&
        !document.querySelector(".workshop-notice"),
    ),
    `read again, the page is the shelf's card: ${fields("卡片名")[0]?.value}`,
  )

  // Preview flushes pending edit
  await type("一句话简介", "预览前的最后一笔")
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
    await until(() => pg() === "manuscript" && Boolean(document.querySelector(".workshop-notice"))),
    "failed delete surfaces error notice on ManuscriptPage",
  )
  await type("卡片名", "删失败后仍能保存")
  check(
    await until(() => held.get("made")?.title === "删失败后仍能保存"),
    "desk keeps saving edits after a failed delete",
  )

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

  const diagnostics = defects(bridge.end().diagnostics)
  check(diagnostics.length === 0, `Solid diagnostics: ${JSON.stringify(diagnostics)}`)
}
run()
  .catch((e) => failures.push(`threw: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`))
  .finally(() => {
    removeEventListener("keydown", onKey)
    const result = { failures, snapshot: requests }
    Object.assign(globalThis, { fixture: { result } })
    if (location.protocol !== "file:") void post("/result", { method: "POST", body: JSON.stringify(result) })
  })
