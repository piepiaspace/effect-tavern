// Real editors and the HTTP/SQLite library. The second editor uses the same HTTP endpoints.
import { createAgent } from "@ui-sdk/solid/agent"
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { read } from "../src/bridge.ts"
import { CardPage } from "../src/card.tsx"
import { chooseLocale, t } from "../src/i18n.ts"
import { paletteLabel } from "../src/pack.ts"
import { close, newCard } from "../src/pages.ts"
import { PromptTreePage } from "../src/prompt-tree.tsx"
import { openPromptTree } from "../src/prompt-tree-state.ts"
import { Settings } from "../src/settings.tsx"
import { openSettings } from "../src/settings-navigation.ts"
import { cards, packs, personas } from "../src/library.ts"
import { page } from "../src/tab-state.ts"
import { registry } from "../src/atom.ts"
import { fetchHats, fetchPacks, fetchPersonas } from "../src/wire.ts"
import { AppToasts } from "../src/toast.tsx"
import { ManuscriptPage } from "../src/workshop.tsx"
import { quiet, tracked, until, withheld } from "./settle.ts"
import "../src/app.css"

const network = globalThis.fetch
const requests: { path: string; method: string; body?: string; status: number }[] = []
let failRead = ""
let failPut = ""
let holdPut: { path: string; release: Promise<void> } | undefined
globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input, location.href).pathname
  const method = init?.method ?? "GET"
  let response: Response
  if (method === "GET" && path === failRead) {
    failRead = ""
    response = new Response(null, { status: 503 })
  } else if (method === "PUT" && path === failPut) {
    failPut = ""
    response = new Response("save unavailable", { status: 503 })
  } else response = await network(input, init)
  requests.push({ path, method, body: typeof init?.body === "string" ? init.body : undefined, status: response.status })
  if (method === "PUT" && holdPut?.path === path) {
    const { release } = holdPut
    holdPut = undefined
    await withheld(release)
  }
  return response
})
const at = read(page)
render(
  () => (
    <>
      <AppToasts />
      <Show when={at() === "settings"}>
        <Settings />
      </Show>
      <Show when={at() === "manuscript"}>
        <ManuscriptPage />
      </Show>
      <Show when={at() === "prompt-tree"}>
        <PromptTreePage />
      </Show>
      <Show when={at() === "card"}>
        <CardPage />
      </Show>
    </>
  ),
  document.getElementById("root")!,
)

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why)
}
/** The language switched while a refusal stands (the command palette does it over any page), and back: it follows. */
const follows = async (selector: string, said: () => string) => {
  const before = said()
  chooseLocale("en")
  await quiet()
  const shown = el(selector).textContent
  check(said() !== before && shown === said(), `${selector} follows the language: ${shown}`)
  chooseLocale("zh-CN")
  await quiet()
  check(el(selector).textContent === before, `${selector} follows it back`)
}
const el = <T extends HTMLElement>(selector: string) => {
  const e = document.querySelector<T>(selector)
  check(e, selector)
  return e
}
const click = async (label: string) => {
  const btn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getClientRects().length && (b.getAttribute("aria-label") === label || b.textContent.trim() === label),
  )
  check(btn && !btn.disabled, "Expected enabled button: " + label)
  btn.click()
  await quiet()
}
const change = (field: HTMLTextAreaElement | HTMLInputElement, text: string) => {
  field.focus()
  field.value = text
  field.dispatchEvent(new InputEvent("input", { bubbles: true }))
}
const put = async (path: string, body: unknown) => {
  const response = await network("/api/" + path, { method: "PUT", body: JSON.stringify(body) })
  check(response.ok, await response.text())
}
const requestsTo = (path: string, method: string) =>
  requests.filter((r) => r.path === "/api/" + path && r.method === method)
async function editPrompts() {
  await fetchPacks()
  openSettings("packs")
  await quiet()
  await click(t("packs.newPack"))
  const pack = registry.get(packs).find((p) => p.name === t("packs.newPack"))!
  const path = "packs/" + pack.id
  const stored = async () => {
    const rows: (typeof pack)[] = await (await network("/api/packs")).json()
    return rows.find((p) => p.id === pack.id)!
  }
  await click(t("prompts.tab"))
  await click(t("prompts.add"))
  const title = el<HTMLInputElement>(".prompt-title-input")
  const body = el<HTMLTextAreaElement>(".prompt-editor-textarea")
  change(title, "雨夜")
  const gate = Promise.withResolvers<void>()
  holdPut = { path: "/api/" + path, release: gate.promise }
  change(body, "第一句。")
  check(await until(() => !holdPut), "SQLite saved the first sentence while its acknowledgement is held")
  change(body, "第一句。第二句。")
  body.blur() // queue the second write behind the first
  change(body, "第一句。第二句。第三句。")
  gate.resolve()
  check(await until(() => requestsTo(path, "PUT").some((r) => r.body?.includes("第三句。"))), "latest draft was sent")
  await quiet()
  check(
    document.activeElement === body && body.value === "第一句。第二句。第三句。",
    "old acknowledgements preserve text and focus",
  )
  const first = (await stored()).entries![0]
  check(first.text === body.value, "the complete draft reached SQLite")
  const agent = createAgent()
  const choosePalette = async (name: string) => {
    const result = await agent.act({ steps: [{ ref: t("prompts.standTag"), action: "setValue", args: [name] }] })
    check(result.ok, result.error?.message ?? "palette group selection")
    await quiet()
  }
  await choosePalette(paletteLabel("perspective"))
  change(title, "雨夜改名")
  title.blur()
  await quiet()
  check((await stored()).entries![0].id === first.id, "renaming during the same edit keeps the saved resource id")

  await click(t("packs.addSection"))
  change(el<HTMLInputElement>(".prompt-sec-title-input"), "细节")
  const sectionBody = el<HTMLTextAreaElement>(".prompt-editor-textarea")
  change(sectionBody, "分节正文。")
  check(await until(() => requestsTo(path, "PUT").some((r) => r.body?.includes("分节正文。"))), "section was saved")
  await quiet()
  check(
    document.activeElement === sectionBody && sectionBody.value === "分节正文。",
    "acknowledgement keeps the active section",
  )
  await click(t("packs.addSection"))
  change(el<HTMLInputElement>(".prompt-sec-title-input"), "临时提纲")
  await click(t("common.close"))
  check((await stored()).entries![0].sections?.length === 1, "only the section with text was saved")
  check(
    el(".prompt-list").textContent.includes(t("packs.sectionsCount", { n: 1 })),
    "the closed list agrees with storage",
  )
  const rowSwitch = el<HTMLButtonElement>(".prompt-row-switch .switch")
  rowSwitch.click()
  await quiet()
  check(
    rowSwitch.getAttribute("aria-checked") === "false" && (await stored()).entries![0].enabled === false,
    "row switch toggles off",
  )
  rowSwitch.click()
  await quiet()
  check(
    rowSwitch.getAttribute("aria-checked") === "true" && (await stored()).entries![0].enabled === undefined,
    "row switch toggles back on",
  )
  el<HTMLButtonElement>(".prompt-row").click()
  await quiet()
  check(
    el<HTMLTextAreaElement>(".prompt-editor-textarea").value === first.text,
    "reopening reads the complete overview",
  )
  check(
    el(".prompt-fields .label").textContent === paletteLabel("perspective") &&
      (await stored()).entries![0].tag === "perspective",
    "the saved palette group survives editing and reopening",
  )
  await click(t("common.close"))

  await click(t("prompts.add"))
  change(el<HTMLInputElement>(".prompt-title-input"), "收束")
  change(el<HTMLTextAreaElement>(".prompt-editor-textarea"), "留一个线索。")
  await choosePalette(paletteLabel("agency"))
  check((await stored()).entries?.[1].tag === "agency", "choosing a group saves its stable key")
  await choosePalette(t("prompts.noPaletteGroup"))
  check(!("tag" in (await stored()).entries![1]), "clearing the group omits tag on disk")
  await click(t("prompts.advanced"))
  await click(t("prompts.positionTail"))
  check(
    el<HTMLInputElement>(".prompt-title-input").value === "收束",
    "conversion to a tail entry keeps the editor open",
  )
  const tailEntry = async () => (await stored()).entries?.find((e) => e.at === "tail")
  check((await tailEntry())?.text === "留一个线索。", "the tail is present in SQLite")
  el<HTMLButtonElement>(".prompt-more-trigger").click()
  await quiet()
  const tail = el<HTMLTextAreaElement>(".prompt-editor-textarea")
  failPut = "/api/" + path
  change(tail, "失败后继续编辑。")
  check(await until(() => document.querySelector(".prompt-modal [role=alert]")), "a rejected save is visible")
  check(tail.value === "失败后继续编辑。" && (await tailEntry())?.text === "留一个线索。", "failure keeps the draft")
  await click(t("common.retry"))
  check((await tailEntry())?.text === tail.value, "retry saved the retained text")

  const leave = Promise.withResolvers<void>()
  holdPut = { path: "/api/" + path, release: leave.promise }
  change(tail, "切包前的最后一句。")
  openSettings("packs", "starter")
  check(await until(() => !holdPut), "switching packs flushes the old pack's debounce")
  openSettings("packs", pack.id)
  leave.resolve()
  await quiet()
  check((await tailEntry())?.text === "切包前的最后一句。", "the last edit belongs to the original pack")
  check(
    el(".prompt-list").textContent.includes("切包前的最后一句。"),
    "reopening waits for the previous editor's last save",
  )
  await click(t("checkpoint.title"))
  await click(t("checkpoint.revert"))
  await click(t("checkpoint.confirmRevert"))
  check(!document.querySelector(".prompt-row") && !(await stored()).entries?.length, "reverting reloads the empty pack")
}

async function transferItems() {
  const theaters = [{ id: "slot", label: "Aside", text: "Scene" }]
  await put("packs/transfer-source", {
    name: "Source",
    theaters,
    entries: [{ id: "rain", title: "Rain", text: "{{city}}" }],
  })
  await put("packs/transfer-target", { name: "Target", theaters })
  await fetchPacks()
  openSettings("packs", "transfer-source")
  await quiet()
  const agent = createAgent()
  const dialog = () => el<HTMLElement>("[role=dialog]")
  // Move the prompt entry from inside its editor modal via the standalone move-to-pack icon.
  el<HTMLButtonElement>('[data-pack-item="rain"]').click()
  await quiet()
  const movedPrompt = await agent.act({
    steps: [
      { ref: t("packs.moveToPack"), action: "press" },
      { ref: t("packs.destination"), action: "setValue", args: ["Target"] },
    ],
  })
  check(movedPrompt.ok, "agent moves the prompt entry: " + movedPrompt.error?.message)
  await quiet()
  // Switch to the products tab and move the colliding product from inside its edit modal.
  await click(t("packs.tabProducts"))
  el<HTMLButtonElement>('[data-pack-item="slot"]').click()
  await quiet()
  const movedProduct = await agent.act({
    steps: [
      { ref: t("packs.moveToPack"), action: "press" },
      { ref: t("packs.destination"), action: "setValue", args: ["Target"] },
    ],
  })
  check(movedProduct.ok, "agent moves the colliding product: " + movedProduct.error?.message)
  await quiet()
  const latest = () => registry.get(packs)
  const moved = latest().find((p) => p.id === "transfer-target")
  check(moved?.entries?.[0]?.text === "{{city}}", "moving keeps raw name holes")
  check(moved?.theaters?.length === 2 && moved.theaters[1].id !== "slot", "collision creates a second theater slot")
  check(!latest().find((p) => p.id === "transfer-source")?.entries?.length, "the source lost its selected entry")
  check(
    document.querySelector(".pack-detail-card [role=status]")?.textContent.includes(moved.theaters[1].id),
    "new result slot is visible",
  )
  if (!el(".pack-foot").getClientRects().length) await click(t("controls.backToList"))
  check(
    agent.snapshot().some((e) => !e.offPage && e.label === t("writing.import")),
    "import action is reachable from the pack list",
  )
  const file = el<HTMLInputElement>(".pack-foot input[type=file]")
  const upload = (body: string) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([body], "Extract.pack.json", { type: "application/json" }))
    file.files = transfer.files
    file.dispatchEvent(new Event("change", { bubbles: true }))
  }
  upload("{")
  check(
    await until(() => document.querySelector(".pack-foot [role=alert]")?.textContent === t("packs.invalidFile")),
    "invalid JSON has a localized error",
  )
  upload(
    JSON.stringify({
      entries: [
        { id: "x", text: "valid" },
        { id: "bad", text: "" },
      ],
    }),
  )
  check(await until(() => document.querySelector("[role=dialog] .select")), "import asks for the destination")
  const submitImport = async () => {
    await quiet()
    const pressed = await agent.act({ steps: [{ ref: t("packs.confirmImport"), action: "press" }] })
    check(pressed.ok, "import submits through the agent: " + pressed.error?.message)
  }
  await submitImport()
  check(
    await until(
      () =>
        dialog().querySelector("[role=alert]")?.textContent ===
        t("packs.invalidItem", { section: t("prompts.tab"), n: 2 }),
    ),
    "the invalid item is identified in the current language",
  )
  await follows("[role=dialog] [role=alert]", () => t("packs.invalidItem", { section: t("prompts.tab"), n: 2 }))
  await click(t("common.close"))
  upload(JSON.stringify({ entries: moved.entries }))
  check(await until(() => document.querySelector("[role=dialog] .select")), "reopening clears the old error")
  await submitImport()
  check(
    await until(() => latest().some((p) => p.name === "Extract" && p.entries?.[0]?.id === "rain")),
    "partial import creates a new pack",
  )
  await quiet()
}

const run = async () => {
  await editPrompts()
  await transferItems()
  await put("personas/first", { name: "First", text: "" })
  await put("personas/writer", { name: "Writer", text: "original", default: false })
  await fetchPersonas()
  openSettings("personas", "writer")
  await quiet()
  const text = el<HTMLTextAreaElement>(".persona-text")
  change(text, "new text")
  const star = el<HTMLButtonElement>('[aria-label="默认人设"].icon')
  text.dispatchEvent(new Event("change", { bubbles: true }))
  star.focus()
  star.click()
  await quiet()
  const writes = requestsTo("personas/writer", "PUT")
  check(
    writes.length === 2 && JSON.parse(writes[1].body!).text === "new text" && JSON.parse(writes[1].body!).default,
    "the default star preserves the text just edited",
  )

  openSettings("personas")
  await quiet()
  await click(t("settings.newPersona"))
  const newName = el<HTMLInputElement>(".detail-header .name input")
  const selected = () => el<HTMLElement>('.p-row[aria-selected="true"]')
  check(await until(() => document.activeElement === newName), "new persona focuses its name")
  check(
    newName.value === "" && selected().textContent.includes(t("settings.unnamedPersona")),
    "new persona starts empty",
  )
  change(newName, "阿青")
  newName.dispatchEvent(new Event("change", { bubbles: true }))
  await quiet()
  check(selected().querySelector(".p-name")?.textContent === "阿青", "a name alone labels the persona")
  change(newName, "{{foo}}")
  newName.dispatchEvent(new Event("change", { bubbles: true }))
  check(
    await until(() => newName.value === "{{foo}}" && !!document.querySelector(".detail-header [role=alert]")),
    "a rejected name remains available for correction",
  )
  const profile = el<HTMLTextAreaElement>(".persona-text")
  change(profile, "你是行脚僧。途经此地。")
  profile.dispatchEvent(new Event("change", { bubbles: true }))
  await quiet()
  // Leaving one field saves it; its answer can land while the next is being typed.
  const personaPath = "/api/personas/" + registry.get(personas).find((p) => p.name === "阿青")!.id
  const answer = async (typing: () => void) => {
    const gate = Promise.withResolvers<void>()
    holdPut = { path: personaPath, release: gate.promise }
    typing()
    check(await until(() => !holdPut), "the persona's write is on its way")
    gate.resolve()
    await quiet()
  }
  await answer(() => {
    change(profile, "你是行脚僧。途经此地。天色已晚。")
    profile.dispatchEvent(new Event("change", { bubbles: true }))
    change(newName, "阿青大")
  })
  check(
    newName.matches(":focus") && newName.value.length === 3,
    "the profile's answer keeps the name being typed: " + newName.value,
  )
  await answer(() => {
    newName.dispatchEvent(new Event("change", { bubbles: true }))
    change(profile, "你是行脚僧。途经此地。雨")
  })
  check(
    profile.value === "你是行脚僧。途经此地。雨",
    "the name's answer keeps the profile being typed: " + profile.value,
  )
  failPut = personaPath
  profile.dispatchEvent(new Event("change", { bubbles: true }))
  await quiet()
  change(newName, "阿青")
  newName.dispatchEvent(new Event("change", { bubbles: true }))
  await quiet()
  check(profile.value === "你是行脚僧。途经此地。雨", "a failed save keeps the text typed, whatever is saved after it")
  profile.focus()
  change(profile, "你是行脚僧。途经此地。")
  profile.dispatchEvent(new Event("change", { bubbles: true }))
  change(newName, "")
  newName.dispatchEvent(new Event("change", { bubbles: true }))
  await quiet()
  await fetchPersonas()
  await quiet()
  check(
    newName.value === "" &&
      selected().querySelector(".p-name")?.textContent === "你是行脚僧。" &&
      selected().querySelector(".avatar svg"),
    "a cleared name persists and the profile labels its icon",
  )

  const hat = {
    name: "Tools",
    deliver: "tool",
    tool: { name: "story_tool" },
    narrate: { turn: [{ role: "tool", toolName: "read", text: "ok" }] },
  }
  await put("hats/tools", hat)
  await fetchHats()
  openSettings("templates", "tools")
  await quiet()
  change(el<HTMLTextAreaElement>("textarea.hat-tool-input"), "{")
  await click(t("checkpoint.title"))
  check(
    el<HTMLButtonElement>(".checkpoint-actions button").disabled &&
      el(".checkpoint-pop").textContent.includes(t("checkpoint.unsaved")),
    "invalid template fields allow only Revert on a clean baseline",
  )
  await click(t("checkpoint.revert"))
  await click(t("checkpoint.confirmRevert"))
  check(
    requestsTo("checkpoints/hat/tools", "POST")[0]?.status === 200 &&
      el(".hat-tool-badge code").textContent === "story_tool" &&
      el<HTMLTextAreaElement>("textarea.hat-tool-input").value === "{}",
    "Revert restores the tool JSON even when only the local fields had changed",
  )

  await newCard("Baseline")
  await quiet()
  const id = registry.get(cards).find((c) => c.title === "Baseline")!.id
  const cp = "checkpoints/card/" + id
  const whole = "cards/" + id + "/whole"
  const title = () => el<HTMLInputElement>('[aria-label="卡片名"]')
  change(title(), "Editor A")
  await click(t("checkpoint.title"))
  await click(t("checkpoint.revert"))
  const other = await (await network("/api/" + whole)).json()
  const seen = await (await network("/api/" + cp)).json()
  await put(whole, { card: { ...other.card, title: "Editor B" }, rev: other.rev })
  const reads = requestsTo(cp, "GET").length
  const wholeReads = requestsTo(whole, "GET").length
  await click(t("checkpoint.confirmRevert"))
  const rejected = requestsTo(cp, "POST").at(-1)!
  const expected = JSON.parse(rejected.body!)
  check(
    rejected.status === 409 &&
      expected.rev === seen.rev &&
      expected.expectedWorkingHash === seen.standing.workingHash &&
      expected.expectedAnchorHash === seen.standing.anchorHash,
    "Revert checks the version shown on opening",
  )
  check(
    requestsTo(cp, "GET").length === reads &&
      requestsTo(whole, "GET").length === wholeReads &&
      title().value === "Editor A" &&
      el('.checkpoint-pop [role="alert"]').textContent.includes(t("checkpoint.conflictChanged")),
    "conflict preserves the manuscript and prompts for review",
  )
  await click(t("checkpoint.title"))
  change(title(), "local edit on stale revision")
  await click(t("checkpoint.title"))
  check(
    !document.querySelector(".checkpoint-actions") &&
      el('.checkpoint-pop [role="alert"]').textContent.includes(t("checkpoint.conflictChanged")),
    "a rejected workshop revision blocks snapshot actions",
  )
  await click(t("checkpoint.title"))
  await click(t("inspector.detail"))
  await click(t("workshop.reread"))
  check(title().value === "Editor B", "reread shows the other editor's saved text")

  await click(t("prompts.tab"))
  await click(t("prompts.add"))
  change(el<HTMLTextAreaElement>(".prompt-editor-textarea"), "{{setvar::x::1}}")
  await click("关闭")
  await click(t("workshop.tabCard"))
  await click(t("checkpoint.title"))
  check(el<HTMLButtonElement>(".checkpoint-actions button").disabled, "invalid workshop draft cannot be pinned")
  await click(t("checkpoint.revert"))
  failRead = "/api/" + whole
  await click(t("checkpoint.confirmRevert"))
  const posts = requestsTo(cp, "POST").length
  const written = requestsTo(whole, "PUT").length
  check(
    el('.checkpoint-pop [role="alert"]').textContent === t("checkpoint.reloadFailed"),
    "reload failure stays visible",
  )
  await follows('.checkpoint-pop [role="alert"]', () => t("checkpoint.reloadFailed"))
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }))
  document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }))
  document.body.click()
  await quiet()
  const trigger = el<HTMLButtonElement>(".checkpoint-trigger")
  check(
    !trigger.hasAttribute("data-open") &&
      trigger.dataset["tip"] === t("checkpoint.reloadFailed") &&
      getComputedStyle(el(".checkpoint-dot")).opacity === "1",
    "dismissing the panel keeps the reload warning on the trigger",
  )
  await click(t("checkpoint.title"))
  // Switching browser tabs normally saves this desk, including when its last save failed.
  Object.defineProperty(document, "hidden", { configurable: true, value: true })
  document.dispatchEvent(new Event("visibilitychange"))
  Reflect.deleteProperty(document, "hidden")
  await quiet()
  const beforeRetry = requestsTo(whole, "GET").length
  await click(t("checkpoint.retryReload"))
  check(
    requestsTo(cp, "POST").length === posts &&
      requestsTo(whole, "GET").length === beforeRetry + 1 &&
      requestsTo(whole, "PUT").length === written,
    "recovery reads the restored manuscript once without resubmitting the draft or the revert",
  )
  check(
    !document.querySelector('[aria-labelledby="workshop-openings"] .workshop-block') &&
      !document.querySelector('.app-toast[aria-describedby*="workshop:unsaved"]:not([data-ending-style])') &&
      title().value === "Baseline" &&
      trigger.dataset.status === "clean" &&
      trigger.title !== t("checkpoint.reloadFailed") &&
      registry.get(cards).find((c) => c.id === id)?.title === "Baseline",
    "workshop and shelf both show the restored card",
  )
  await click("去游玩")
  check(
    await until(() => at() === "card" && document.querySelector("h1")?.textContent === "Baseline"),
    "the play page shows the restored title",
  )

  // Regression (#278): toggling A -> B -> A while B's write has not answered yet (the pack list still says A) and
  // A's PUT fails must still retry A against the live props.pack (B), not skip against lagging basePack (A).
  openSettings("packs", "starter")
  await quiet()
  const rowToggle = () => el<HTMLButtonElement>('.prompt-row-switch [role="switch"]')
  const starterStored = async () =>
    ((await (await network("/api/packs")).json()) as { id: string; entries?: { enabled?: boolean }[] }[]).find(
      (p) => p.id === "starter",
    )
  const initialEnabled = (await starterStored())?.entries?.[0]?.enabled !== false
  const answerHold = Promise.withResolvers<void>()
  holdPut = { path: "/api/packs/starter", release: answerHold.promise }
  rowToggle().click()
  check(await until(() => !holdPut), "write1 PUT reached the server and its answer is held")
  rowToggle().click()
  await quiet()
  failPut = "/api/packs/starter"
  answerHold.resolve()
  check(
    await until(() => document.querySelector('[role="alert"]')),
    "failed revert back to A shows save error after write1 answers",
  )
  await click(t("common.retry"))
  await quiet()
  check(
    ((await starterStored())?.entries?.[0]?.enabled !== false) === initialEnabled &&
      rowToggle().getAttribute("aria-checked") === String(initialEnabled),
    "retrying a failed revert back to A persists A instead of silently reverting to B",
  )

  // Follow the compiled sentence from the live preview into its pack and back to the same card preview.
  await put("packs/voice", {
    name: "Voice",
    entries: [{ id: "voice", title: "Third person", text: "Trace this voice.", activation: "always" }],
  })
  await put(`cards/${id}/local/pack`, { pack: "voice" })
  await fetchPacks()
  close()
  openPromptTree({ owner: "card", cardId: id })
  const span = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".rv-span-row")].find((b) =>
      b.textContent.includes("Trace this voice."),
    )
  check(await until(span), "Prompt Tree renders the mounted pack's switch sentence")
  span()!.click()
  await quiet()
  await click(t("promptTree.jumpPack"))
  check(
    await until(() => document.activeElement?.getAttribute("data-pack-item") === "voice"),
    "Prompt Tree opens and focuses the pack entry",
  )
  close()
  check(await until(span), "Back restores the same card preview")
}

void run()
  .then(
    () => [],
    (e: Error) => [e.stack ?? e.message],
  )
  .then((failures) => network("/__result", { method: "POST", body: JSON.stringify({ failures }) }))
