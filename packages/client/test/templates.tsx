import { CardId, HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
// The settings page's 提示词模板 section in a real browser (test/ui.ts): a template's delivery, its messages by slot in
// the page and in the dialog, the roles it is worn on and what it meets on their models, a save under way as the page is
// left, and names that stay unique.
import { render } from "@solidjs/web"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { t } from "../src/i18n.ts"
import { parseHatFile, serializeHat } from "../src/hat-file.ts"
import { Settings } from "../src/settings.tsx"
import { openSettings, pickedAtom, setPane } from "../src/settings-navigation.ts"
import { activeOf, page, tabs } from "../src/tab-state.ts"
import { builtinRoles, hatTasks, NARRATOR, roleOf, settingsOf, workName, WORLDKEEPER } from "../src/agents.ts"
import { agents, cards, hats, providers } from "../src/library.ts"
import { registry } from "../src/atom.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { buildPreviewRequest, getPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { rolesHost, running } from "./fixtures.ts"
import { quiet, tracked, until } from "./settle.ts"
import { settingsRead } from "./settings-reads.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const provider: Provider = {
  id: ProviderId.make("p"),
  name: "Relay",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://relay.example/v1" } },
  models: [
    { id: ModelId.make("m-main"), capabilities: { prefill: false } },
    { id: ModelId.make("m-notools"), capabilities: { tools: false } },
  ],
}
registry.set(providers, [provider])
registry.set(hats, [
  { id: HatId.make("hat-claude"), name: "Claude 续写", narrate: { tail: [{ role: "assistant", text: "好的，" }] } },
  { id: HatId.make("hat-gemini"), name: "Gemini 引导", narrate: { head: [{ role: "system", text: "继续" }] } },
  {
    id: HatId.make("hat-tool"),
    name: "工具续写",
    deliver: "tool",
    narrate: { tail: [{ role: "assistant", text: "开场" }] },
  },
])
const pair = (model: string) => ({ provider: ProviderId.make("p"), model: ModelId.make(model) })
const host = rolesHost({ [NARRATOR]: running(pair("m-main"), "narrate", "polish") })
registry.set(agents, host.list())
const hatOf = (id: string, work: string) => settingsOf(roleOf(registry.get(agents), id), work).hat
/** The narration on another model, wearing the template at hand. */
const narratorOn = (model: string) => {
  host.put(NARRATOR, { works: { narrate: { model: pair(model), hat: HatId.make("hat-gemini") } } })
  registry.set(agents, host.list())
}

const hatWrites: Hat[] = []
const otherHatWrites: Hat[] = []
/** Holds the next writes of a role open. */
let roleHold: Promise<void> | undefined
let roleWaits = 0
let hatResponse: Promise<Response>
/** Holds the next write of any other template open. */
let otherHatHold: Promise<void> | undefined
let refuseHat = false
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  if (path.startsWith("/agents")) {
    if (method === "PUT" && roleHold) {
      roleWaits++
      await roleHold
    }
    return host.answer(method, path, init?.body as string) ?? Response.json({}, { status: 404 })
  }
  if (method === "PUT" && path === "/hats/hat-gemini") {
    hatWrites.push({
      id: HatId.make("hat-gemini"),
      ...JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
    } as Hat)
    return hatResponse
  }
  // any other template: stored and the list answered as the server orders it (by name, then id)
  const hatAt = method === "PUT" && /^\/hats\/([^/]+)$/.exec(path)
  if (hatAt) {
    const written = {
      id: HatId.make(decodeURIComponent(hatAt[1])),
      ...JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
    } as Hat
    otherHatWrites.push(written)
    if (refuseHat) return Response.json({ message: "raw failure" }, { status: 500 })
    const held = otherHatHold
    otherHatHold = undefined
    await held
    const order = (a: Hat, b: Hat) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    return Response.json([...registry.get(hats).filter((h) => h.id !== written.id), written].sort(order))
  }
  return (method === "GET" ? settingsRead(url) : undefined) ?? Response.json({})
})
openSettings("templates")

render(() => <Settings />, document.getElementById("root")!)

const run = async () => {
  await quiet()

  // The text change and preview click can arrive together. The editor stays until the PUT succeeds.
  openSettings("templates", "hat-gemini")
  await quiet()
  check(document.querySelector(".settings")?.getAttribute("data-pane") === "detail", "a template link opens its detail")

  // The arrows walk the list by its focus alone, and stop at its ends; Enter is the row's own press.
  const listRows = () => [...document.querySelectorAll<HTMLElement>(".master-list .p-row")]
  const walk = (key: string) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
  if (matchMedia("(min-width: 72rem)").matches) throw new Error("this fixture's list is a phone's")
  setPane("list")
  await quiet()
  listRows()[0].focus()
  const walked = ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "ArrowUp", "End"].map(
    (key) => (walk(key), listRows().indexOf(document.activeElement as HTMLElement)),
  )
  check(walked.join() === "1,2,2,1,0,0,2", `the arrows, Home and End walk the list: ${walked.join()}`)
  check(
    document.querySelector('.p-row[aria-selected="true"] .p-name')?.textContent === "Gemini 引导",
    "walking the list opens nothing",
  )
  setPane("detail")
  await quiet()

  // Hat prose delivery segmented control (`text` omitted vs `tool` saved), modal message add, and lightweight mounting
  const slotLabels = [...document.querySelectorAll<HTMLElement>(".hat-stack .hat-slot")].map((el) =>
    el.getAttribute("aria-label"),
  )
  check(
    !!document.querySelector(".hat-deliver-bar") &&
      !document.querySelector(".hat-settings-card") &&
      !document.querySelector(".hat-asks-row") &&
      !document.getElementById("root")?.textContent?.includes("措辞覆盖"),
    "Hat template detail renders a clean single-row .hat-deliver-bar with no 措辞覆盖",
  )
  check(
    JSON.stringify(slotLabels) === JSON.stringify(["最前导", "前置引导", "输入前导", "尾部预填", "审阅引导"]),
    `expected the 5 message slots in protocol order, got ${JSON.stringify(slotLabels)}`,
  )
  check(
    document.querySelectorAll(".hat-stack .hat-slot-empty").length === 4,
    `expected 4 unconfigured slots collapsed as slim empty bars, got ${document.querySelectorAll(".hat-stack .hat-slot-empty").length}`,
  )
  const segItem = (groupLabel: string, itemText: string) =>
    [
      ...(document
        .querySelector(`[data-slot="segmented-control"][aria-label="${groupLabel}"]`)
        ?.querySelectorAll<HTMLButtonElement>('[data-slot="segmented-control-item"]') ?? []),
    ].find((el) => el.textContent?.trim() === itemText)
  check(segItem("正文交付", "纯文本")?.hasAttribute("data-checked"), "hat deliver starts on 纯文本")
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) => (h.id === "hat-gemini" ? { ...h, deliver: "tool", toolChoice: "auto" } : h)),
    ),
  )
  segItem("正文交付", "工具调用")?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.deliver === "tool" &&
      hatWrites.at(-1)?.toolChoice === "auto" &&
      segItem("正文交付", "工具调用")?.hasAttribute("data-checked") &&
      segItem("调用方式", "自动")?.hasAttribute("data-checked"),
    "tool delivery starts in auto",
  )
  const selectedRow = document.querySelector<HTMLButtonElement>('.master-list .p-row[aria-selected="true"]')
  check(
    !!selectedRow?.querySelector('.tool-mark[role="img"][aria-label="工具调用"]') &&
      ![...(selectedRow?.querySelectorAll(".tag") ?? [])].some((el) => el.textContent?.trim() === "工具调用") &&
      !document.querySelector(".detail-card .note"),
    "tool delivery uses compact ToolMark icon in template list and renders no persistent .note banner",
  )
  hatResponse = Promise.resolve(
    Response.json(registry.get(hats).map((h) => (h.id === "hat-gemini" ? { ...h, toolChoice: "force" } : h))),
  )
  segItem("调用方式", "强制")?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.toolChoice === "force" && segItem("调用方式", "强制")?.hasAttribute("data-checked"),
    "force choice saved",
  )
  check(hatWrites.at(-1)?.deliver === "tool", `expected deliver=tool written, got ${JSON.stringify(hatWrites.at(-1))}`)
  check(
    document.querySelector('[aria-label="尾部预填"] .hat-slot-empty')?.classList.contains("muted"),
    "empty tail slot dims while deliver=tool",
  )
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) => {
        if (h.id !== "hat-gemini") return h
        const { deliver: _, toolChoice: __, ...rest } = h
        return rest
      }),
    ),
  )
  segItem("正文交付", "纯文本")?.click()
  await quiet()
  check(
    segItem("正文交付", "纯文本")?.hasAttribute("data-checked") &&
      hatWrites.at(-1)?.toolChoice === undefined &&
      !("deliver" in hatWrites.at(-1)!),
    `expected deliver omitted when switched back to text, got ${JSON.stringify(hatWrites.at(-1))}`,
  )

  openSettings("templates", "hat-tool")
  await quiet()
  check(
    !segItem("正文交付", "纯文本")?.hasAttribute("data-checked") &&
      segItem("正文交付", "工具调用")?.hasAttribute("data-checked") &&
      segItem("调用方式", "自动")?.hasAttribute("data-checked") &&
      !segItem("调用方式", "强制")?.hasAttribute("data-checked"),
    "tool delivery without an explicit choice selects auto",
  )
  openSettings("templates", "hat-gemini")
  await quiet()

  // Adding a message opens the focused modal (`+ 添加` -> Modal -> `完成`), never inserting a blank inline card
  const addTailBtn = document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="添加消息"]')
  check(addTailBtn, "missing + 添加 button on 尾部预填")
  addTailBtn?.click()
  await quiet()
  const modalBox = document.querySelector<HTMLTextAreaElement>(".modal .hat-modal-text")
  check(modalBox, "clicking + 添加 opens the message modal")
  check(
    document.querySelector('.modal [data-slot="segmented-control-item"][data-checked]')?.textContent?.trim() ===
      "Assistant",
    "trailing slot defaults modal role to Assistant",
  )
  if (modalBox) {
    modalBox.value = "〈续〉"
    modalBox.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await quiet()
  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) =>
          h.id === "hat-gemini"
            ? { ...h, narrate: { ...h.narrate, tail: [{ role: "assistant" as const, text: "〈续〉" }] } }
            : h,
        ),
    ),
  )
  ;[...document.querySelectorAll<HTMLButtonElement>(".modal .modal-foot .btn.primary")][0]?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.narrate?.tail?.[0]?.text === "〈续〉" && !document.querySelector(".modal"),
    `modal commit saves new trailing message and closes: ${JSON.stringify(hatWrites.at(-1))}`,
  )

  for (const action of ["primary", "danger"]) {
    openSettings("templates", "hat-claude")
    await quiet()
    document.querySelector<HTMLButtonElement>('.msg-capsule button[aria-label="全屏编辑"]')?.click()
    await quiet()
    openSettings("templates", "hat-gemini")
    await quiet()
    const before = hatWrites.length
    const button = document.querySelector<HTMLButtonElement>(`.modal-foot .${action}`)
    check(button, `stale dialog still offers ${action}`)
    button?.click()
    await quiet()
    check(
      hatWrites.length === before && !document.querySelector(".modal"),
      `stale dialog closes without writing on ${action}`,
    )
  }

  // The mount popover in the template's header: a tick each task that wears one, under its role, aligned and snug
  document.querySelector<HTMLButtonElement>(".hat-mount-btn")?.click()
  await quiet()
  const mountItems = [...document.querySelectorAll<HTMLElement>(".hat-mount-pop .hat-mount-item")]
  const heads = [...document.querySelectorAll(".hat-mount-pop h4")].map((el) => el.textContent).join()
  check(heads === "主笔,世界书记,创作搭档,杂务", `the popover lists the roles: ${heads}`)
  const names = mountItems.map((el) => el.textContent?.trim()).join()
  const expected = hatTasks(builtinRoles(host.list()))
    .map((task) => workName(task.work))
    .join()
  check(
    names === expected && !names.includes("对话") && !names.includes("命名对话"),
    `and under each the tasks that wear one, a chat and a title not: ${names}`,
  )
  const popBox = document.querySelector<HTMLElement>(".hat-mount-pop")!.getBoundingClientRect()
  const boxes = mountItems.map((el) => ({
    cb: el.querySelector<HTMLElement>(".checkbox")!.getBoundingClientRect(),
    txt: el.querySelector<HTMLElement>("span")!.getBoundingClientRect(),
  }))
  check(
    boxes.every((b) => Math.abs(b.cb.left - boxes[0].cb.left) < 1 && Math.abs(b.txt.left - boxes[0].txt.left) < 1),
    "its rows align both checkboxes and names",
  )
  check(
    boxes[0].txt.left - boxes[0].cb.right <= 12 && popBox.width < 200,
    `the popover stays compact (gap=${boxes[0].txt.left - boxes[0].cb.right}, width=${popBox.width})`,
  )
  const firstMount = Promise.withResolvers<void>()
  roleHold = firstMount.promise
  const mount = (n: number) => mountItems[n].querySelector<HTMLElement>('[data-slot="checkbox"]')?.click()
  mount(0)
  await until(() => roleWaits > 0)
  mount(1)
  firstMount.resolve()
  roleHold = undefined
  await quiet()
  check(
    host.puts.length === 2 &&
      ["narrate", "polish"].every((work) => hatOf(NARRATOR, work) === "hat-gemini") &&
      !hatOf(WORLDKEEPER, "lookup"),
    `consecutive mount clicks keep both tasks, and reach no other: ${JSON.stringify(host.puts)}`,
  )
  check(
    ["narrate", "polish"].every((work) => host.of(NARRATOR).works?.[work]?.model?.model === "m-main"),
    "and each task's model",
  )
  mount(1)
  await quiet()
  check(!hatOf(NARRATOR, "polish") && !!hatOf(NARRATOR, "narrate"), "a second press takes it off that task alone")
  check(
    [...document.querySelectorAll<HTMLElement>(".hat-scroll > .warn")].some((w) =>
      w.textContent?.includes("已关闭预填"),
    ),
    "mounting an assistant-tail template onto prefill=false main model shows inline warning right on the template",
  )
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  await quiet()
  // Clean up tail message so remaining hat-gemini assertions start with 1 head capsule
  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) =>
          h.id === "hat-gemini"
            ? { id: "hat-gemini", name: "Gemini 引导", narrate: { head: [{ role: "system", text: "继续" }] } }
            : h,
        ),
    ),
  )
  document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="移除消息"]')?.click()
  await quiet()

  // Reasoning-only Assistant message in `尾部预填` commits cleanly and triggers prefill warning on m-main (`prefill: false`)
  document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="添加消息"]')?.click()
  await quiet()
  const reasonToggle = document.querySelector<HTMLButtonElement>(".modal .hat-reason-btn")
  check(
    reasonToggle && !document.querySelector(".modal .hat-modal-subtext"),
    "Assistant modal keeps reasoning collapsed by default",
  )
  reasonToggle?.click()
  await quiet()
  const modalReason = document.querySelector<HTMLTextAreaElement>(".modal .hat-modal-subtext")
  check(modalReason, "clicking 思考 reveals reasoning textarea in modal")
  if (modalReason) {
    modalReason.value = "先构思场景"
    modalReason.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await quiet()
  const doneBtn = () => document.querySelector<HTMLButtonElement>(".modal .modal-foot .btn.primary")
  check(doneBtn() && !doneBtn()!.disabled, "reasoning-only Assistant message enables 完成")
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) =>
        h.id === "hat-gemini"
          ? {
              ...h,
              narrate: {
                ...h.narrate,
                tail: [{ role: "assistant" as const, text: "", reasoning: "先构思场景" }],
              },
            }
          : h,
      ),
    ),
  )
  doneBtn()?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.narrate?.tail?.[0]?.reasoning === "先构思场景" &&
      [...document.querySelectorAll<HTMLElement>(".hat-scroll > .warn")].some((w) =>
        w.textContent?.includes("已关闭预填"),
      ),
    `reasoning-only assistant tail persists and triggers prefill warning: ${JSON.stringify(hatWrites.at(-1))}`,
  )

  // Tool handshake in `输入前导` (`turn`): JSON validation, save, and `handshake_tools` conflict on `m-notools`
  document.querySelector<HTMLButtonElement>('[aria-label="输入前导"] button[aria-label="添加消息"]')?.click()
  await quiet()
  ;[...document.querySelectorAll<HTMLButtonElement>('.modal [data-slot="segmented-control-item"]')]
    .find((el) => el.textContent?.trim() === "Tool")
    ?.click()
  await quiet()
  const toolNameInput = document.querySelector<HTMLInputElement>('.modal input[aria-label="工具名"]')
  const toolArgsInput = document.querySelector<HTMLTextAreaElement>('.modal textarea[aria-label="调用参数"]')
  const toolOutInput = document.querySelector<HTMLTextAreaElement>('.modal textarea[aria-label="返回结果"]')
  check(toolNameInput && toolArgsInput && toolOutInput, "Tool role modal renders 工具名, 调用参数, 返回结果")
  if (toolNameInput && toolArgsInput && toolOutInput) {
    toolNameInput.value = "read_file"
    toolNameInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    toolArgsInput.value = "{bad"
    toolArgsInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet()
    check(
      doneBtn()?.disabled && document.querySelector(".modal .hat-json-warn")?.textContent?.includes("JSON"),
      "broken toolInput JSON shows inline warning and disables 完成",
    )
    toolArgsInput.value = '{"path":"lore.md"}'
    toolArgsInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    toolOutInput.value = "世界设定已加载"
    toolOutInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet()
    check(!doneBtn()?.disabled, "valid toolName + JSON object enables 完成")
  }
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) =>
        h.id === "hat-gemini"
          ? {
              ...h,
              narrate: {
                ...h.narrate,
                turn: [
                  {
                    role: "tool" as const,
                    toolName: "read_file",
                    toolInput: '{"path":"lore.md"}',
                    text: "世界设定已加载",
                  },
                ],
              },
            }
          : h,
      ),
    ),
  )
  doneBtn()?.click()
  await quiet()
  const savedTurnEntry = hatWrites.at(-1)?.narrate?.turn?.[0]
  check(
    savedTurnEntry?.role === "tool" &&
      savedTurnEntry.toolName === "read_file" &&
      savedTurnEntry.toolInput === '{"path":"lore.md"}' &&
      savedTurnEntry.text === "世界设定已加载",
    `Tool handshake saved on narrate.turn: ${JSON.stringify(savedTurnEntry)}`,
  )
  narratorOn("m-notools")
  await quiet()
  check(
    [...document.querySelectorAll<HTMLElement>(".hat-scroll > .warn")].some((w) =>
      w.textContent?.includes("工具握手消息"),
    ),
    "handshake_tools warning shown when the role's model has tools=false",
  )
  narratorOn("m-main")
  await quiet()

  // Inline capsule regressions:
  // 1) Invalid `toolInput` JSON in inline capsule stays local and never leaks into `draft()` / `PUT` / exported JSON
  const inlineToolArgs = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="输入前导"] textarea[aria-label="调用参数"]',
  )
  const inlineToolOut = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="输入前导"] textarea[aria-label="返回结果"]',
  )
  if (inlineToolArgs && inlineToolOut) {
    inlineToolArgs.value = "{bad"
    inlineToolArgs.dispatchEvent(new InputEvent("input", { bubbles: true }))
    inlineToolArgs.dispatchEvent(new Event("change", { bubbles: true }))
    await quiet()
    check(
      !!document.querySelector('[aria-label="输入前导"] .hat-json-warn'),
      "inline broken toolInput shows JSON warning",
    )
    inlineToolOut.value = "更新后的返回"
    inlineToolOut.dispatchEvent(new InputEvent("input", { bubbles: true }))
    hatResponse = Promise.resolve(
      Response.json(
        registry.get(hats).map((h) =>
          h.id === "hat-gemini"
            ? {
                ...h,
                narrate: {
                  ...h.narrate,
                  turn: [
                    {
                      role: "tool" as const,
                      toolName: "read_file",
                      toolInput: '{"path":"lore.md"}',
                      text: "更新后的返回",
                    },
                  ],
                },
              }
            : h,
        ),
      ),
    )
    inlineToolOut.dispatchEvent(new Event("change", { bubbles: true }))
    await quiet()
    check(inlineToolArgs.value === "{bad", "editing the result keeps unfinished arguments in the same capsule")
    const afterInlinePut = hatWrites.at(-1)
    const afterTurn = afterInlinePut?.narrate?.turn?.[0]
    check(
      afterTurn?.role === "tool" &&
        afterTurn.toolInput === '{"path":"lore.md"}' &&
        afterInlinePut !== undefined &&
        parseHatFile(serializeHat(afterInlinePut), "Fallback") !== null,
      `broken inline toolInput never leaks into PUT or breaks export/import: ${JSON.stringify(afterTurn)}`,
    )
  }

  // A half-written argument belongs to the original handshake when two equal defaults swap positions.
  const beforeSwap = registry.get(hats)
  const swapHat: Hat = {
    id: HatId.make("swap-tools"),
    name: "Swap",
    narrate: { turn: ["second", "second"].map((toolName) => ({ role: "tool", toolName, text: "ok" })) },
  }
  registry.set(hats, [...beforeSwap, swapHat])
  openSettings("templates", swapHat.id)
  await quiet()
  const firstArgs = () => document.querySelector<HTMLTextAreaElement>("textarea.hat-tool-input")!
  firstArgs().value = "{"
  firstArgs().dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  check(firstArgs().classList.contains("invalid"), "unfinished arguments are visible on the first handshake")
  document.querySelector<HTMLButtonElement>('.msg-capsule [aria-label="下移"]')!.click()
  await quiet()
  const moved = otherHatWrites.at(-1)?.narrate?.turn?.[0]
  check(
    moved?.role === "tool" && moved.toolName === "second" && firstArgs().value === "{}",
    "reordering keeps the second handshake's own arguments",
  )
  check(
    document.querySelectorAll<HTMLTextAreaElement>("textarea.hat-tool-input")[1].value === "{",
    "the draft follows its row even when the two entries are identical",
  )
  // The answer to one field's save brings the messages back as new objects while another field is half typed.
  const answered = Promise.withResolvers<void>()
  otherHatHold = answered.promise
  const result = document.querySelector<HTMLTextAreaElement>('.msg-capsule textarea[aria-label="返回结果"]')!
  result.value = "ok, saved"
  result.dispatchEvent(new InputEvent("input", { bubbles: true }))
  result.dispatchEvent(new Event("change", { bubbles: true }))
  await until(() => !otherHatHold)
  firstArgs().value = '{"path'
  firstArgs().dispatchEvent(new InputEvent("input", { bubbles: true }))
  answered.resolve()
  await quiet()
  check(firstArgs().value === '{"path', `a save's answer keeps the arguments being typed: ${firstArgs().value}`)
  registry.set(hats, beforeSwap)
  openSettings("templates", "hat-gemini")
  await quiet()

  // 2) Clearing inline `思考` to whitespace strips `reasoning` and collapses cleanly
  const inlineReason = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="尾部预填"] textarea[aria-label="思考"]',
  )
  const inlineTailText = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="尾部预填"] textarea[aria-label="消息内容"]',
  )
  if (inlineReason && inlineTailText) {
    inlineTailText.value = "保留正文"
    inlineTailText.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet() // a person's two edits are two tasks: the first is staged before the second reads the message
    inlineReason.value = "   "
    inlineReason.dispatchEvent(new InputEvent("input", { bubbles: true }))
    hatResponse = Promise.resolve(
      Response.json(
        registry.get(hats).map((h) =>
          h.id === "hat-gemini"
            ? {
                ...h,
                narrate: {
                  ...h.narrate,
                  tail: [{ role: "assistant" as const, text: "保留正文" }],
                },
              }
            : h,
        ),
      ),
    )
    inlineReason.dispatchEvent(new Event("change", { bubbles: true }))
    await quiet()
    const savedTail = hatWrites.at(-1)?.narrate?.tail?.[0]
    check(
      savedTail?.text === "保留正文" &&
        !("reasoning" in savedTail) &&
        !document.querySelector('[aria-label="尾部预填"] textarea[aria-label="思考"]'),
      `whitespace-only inline reasoning strips reasoning and collapses: ${JSON.stringify(savedTail)}`,
    )
  }

  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) => (h.id === "hat-gemini" ? { ...h, narrate: { head: h.narrate?.head, tail: h.narrate?.tail } } : h)),
    ),
  )
  document.querySelector<HTMLButtonElement>('[aria-label="输入前导"] button[aria-label="移除消息"]')?.click()
  await quiet()
  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) =>
          h.id === "hat-gemini"
            ? { id: "hat-gemini", name: "Gemini 引导", narrate: { head: [{ role: "system", text: "继续" }] } }
            : h,
        ),
    ),
  )
  document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="移除消息"]')?.click()
  await quiet()

  hatWrites.length = 0
  const field = document.querySelector<HTMLTextAreaElement>(".msg-capsule textarea.msg-text")!
  check(
    document.querySelectorAll('.detail-card [aria-label="请求预览"]').length === 1,
    "the template has one Prompt Tree entry, in its header",
  )
  field.focus()
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }))
  check(document.activeElement === field, "Escape during IME composition keeps the message focused")
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  check(document.activeElement !== field, "Escape outside composition blurs the message")
  const preview = document.querySelector<HTMLButtonElement>('.detail-header [aria-label="请求预览"]')!
  const response = Promise.withResolvers<Response>()
  hatResponse = response.promise
  field.value = "留在编辑器里的新文字"
  field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  field.dispatchEvent(new Event("change", { bubbles: true }))
  preview.click()
  await until(() => hatWrites.length === 1)
  check(registry.get(page) === "settings", "Preview waits for the blur write")
  response.resolve(Response.json({ message: "save failed" }, { status: 500 }))
  await quiet()
  check(registry.get(page) === "settings" && hatWrites.length === 1, "one refused write keeps the editor open")
  check(
    field.value === "留在编辑器里的新文字" && document.querySelector('[role="alert"]'),
    "failure keeps the text and shows its reason",
  )
  hatResponse = Promise.resolve(Response.json([hatWrites[0]]))
  // the tab is on a card and the shelf has cards: the template's preview still names none (#277)
  const strip = registry.get(tabs)
  registry.set(tabs, {
    ...strip,
    list: strip.list.map((t) => (t.id === strip.active ? { ...t, card: CardId.make("life-of-pi") } : t)),
  })
  registry.set(cards, [{ id: CardId.make("life-of-pi"), title: "Life of Pi", origin: { via: "file" } }])
  preview.click()
  await quiet()
  const previewState = getPromptTreeMemory(activeOf(registry.get(tabs)).id)
  check(
    registry.get(page) === "prompt-tree" &&
      previewState?.owner === "hat" &&
      previewState.hatId === "hat-gemini" &&
      previewState.cardId === null,
    "retry opens the saved Hat",
  )
  check(
    previewState && JSON.stringify(buildPreviewRequest(previewState)) === '{"facet":"hat","hatId":"hat-gemini"}',
    `the Hat entrance sends the template alone: ${previewState && JSON.stringify(buildPreviewRequest(previewState))}`,
  )
  check(
    hatWrites.length === 2 && hatWrites[1]?.narrate?.head?.[0]?.text === field.value,
    "retry persists the edited text",
  )

  // A touch/Safari section change can unmount the text field without dispatching change.
  field.focus()
  field.value = "卸载前最后一次输入"
  field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  hatResponse = Promise.resolve(
    Response.json([{ ...hatWrites[1], narrate: { head: [{ role: "system", text: field.value }] } }]),
  )
  openSettings("agents")
  await quiet()
  check(
    hatWrites.length === 3 && hatWrites[2]?.narrate?.head?.[0]?.text === "卸载前最后一次输入",
    "unmount flushes the unblurred template once",
  )

  // Template names stay unique, and the template edited stays shown. `+ 新建模板` twice names 新模板 and 新模板 2; renaming
  // 新模板 2 onto 新模板 keeps 新模板 2 with no write, and the name box shows it again. With nothing picked the detail is
  // the list's first (新模板); renaming it to 终稿模板 (after 新模板 2 in the server's byte order) re-sorts the list,
  // and the detail must stay on it rather than fall to the new first row.
  const unpick = () =>
    registry.update(pickedAtom, (p) => {
      const { templates: _, ...rest } = p
      return rest
    })
  registry.set(hats, [])
  otherHatWrites.length = 0
  unpick()
  openSettings("templates")
  await quiet()
  const newHatButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".master-foot .btn")].find((b) =>
      b.textContent?.includes("新建模板"),
    )
  const listed = () => [...document.querySelectorAll<HTMLElement>(".master-list .p-name")].map((e) => e.textContent)
  const selected = () => document.querySelector<HTMLElement>('.master-list .p-row[aria-selected="true"] .p-name')
  const nameBox = () => document.querySelector<HTMLInputElement>('.hat-detail-header input[aria-label="模板名称"]')
  newHatButton()?.click()
  await quiet()
  newHatButton()?.click()
  await quiet()
  check(
    JSON.stringify(listed()) === JSON.stringify(["新模板", "新模板 2"]) &&
      JSON.stringify(otherHatWrites.map((h) => h.name)) === JSON.stringify(["新模板", "新模板 2"]),
    `two new templates get distinct names: ${JSON.stringify(listed())}`,
  )
  check(nameBox()?.value === "新模板 2", `the second new template opens: ${nameBox()?.value}`)
  const before = otherHatWrites.length
  const box = nameBox()
  if (box) {
    box.value = "新模板"
    box.dispatchEvent(new Event("change", { bubbles: true }))
  }
  await quiet()
  check(
    nameBox()?.value === "新模板 2" &&
      otherHatWrites.length === before &&
      JSON.stringify(listed()) === JSON.stringify(["新模板", "新模板 2"]),
    `renaming onto a taken name keeps its own, unwritten, and the box shows it: ${nameBox()?.value}, ${otherHatWrites.length - before} writes`,
  )
  const blank = nameBox()
  if (blank) {
    blank.value = "   "
    blank.dispatchEvent(new Event("change", { bubbles: true }))
  }
  await quiet()
  check(
    nameBox()?.value === "新模板 2" && otherHatWrites.length === before,
    "a blank name is not written, the box restored",
  )
  unpick()
  await quiet()
  check(nameBox()?.value === "新模板", `with nothing picked the first template shows: ${nameBox()?.value}`)
  const first = nameBox()!
  refuseHat = true
  first.focus()
  first.value = "终稿模板"
  first.dispatchEvent(new InputEvent("input", { bubbles: true }))
  first.dispatchEvent(new Event("change", { bubbles: true }))
  first.blur()
  await quiet()
  check(first.value === "终稿模板" && listed()[0] === "新模板", "a refused rename preserves the name being typed")
  check(
    document.querySelector(".hat-scroll [role=alert]")?.textContent === t("common.actionFailed"),
    "a refusal is localized",
  )
  refuseHat = false
  first.focus()
  first.blur()
  await quiet()
  check(
    JSON.stringify(listed()) === JSON.stringify(["新模板 2", "终稿模板"]) &&
      otherHatWrites.at(-1)?.name === "终稿模板" &&
      nameBox()?.value === "终稿模板" &&
      selected()?.textContent === "终稿模板",
    `the renamed template stays shown after the list re-sorts: list ${JSON.stringify(listed())}, detail ${nameBox()?.value}, selected ${selected()?.textContent}`,
  )

  // A touch tap on another template's row leaves the focused message unblurred: the pick commits it first.
  registry.update(hats, (l) =>
    l.map((h) => (h.name === "终稿模板" ? { ...h, narrate: { head: [{ role: "system", text: "旧" }] } } : h)),
  )
  await quiet()
  const typed = document.querySelector<HTMLTextAreaElement>(".msg-capsule textarea.msg-text")!
  typed.focus()
  typed.value = "切换前未失焦的输入"
  typed.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  const writesBefore = otherHatWrites.length
  ;[...document.querySelectorAll<HTMLButtonElement>(".master-list .p-row")]
    .find((b) => b.textContent?.includes("新模板 2"))
    ?.click()
  await quiet()
  check(
    otherHatWrites.length === writesBefore + 1 &&
      otherHatWrites.at(-1)?.name === "终稿模板" &&
      otherHatWrites.at(-1)?.narrate?.head?.[0]?.text === "切换前未失焦的输入" &&
      nameBox()?.value === "新模板 2",
    `picking another template commits the unblurred message: ${JSON.stringify(otherHatWrites.slice(writesBefore))}`,
  )
}

fixture.run(run, { snapshot: () => [...hatWrites, ...otherHatWrites] })
