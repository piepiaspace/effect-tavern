// A browser over a real library and a scripted model (test/ui.ts), with two injected transport failures.
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { deleteChats, newChat, openChat } from "../src/chat-pages.ts"
import { ChatPage } from "../src/chat-reader.tsx"
import { failure, held, lost, outgoing, reattach, run, running } from "../src/chat-state.ts"
import { draftSettings, lines, revisions, setLine } from "../src/chat-lines.ts"
import { calls, listChats, patchChat } from "../src/chat-wire.ts"
import { AUTHOR, withAdditions } from "../src/agents.ts"
import { putAgent } from "../src/agent-wire.ts"
import { pickedAtom, section } from "../src/settings-navigation.ts"
import { Shell } from "../src/shell.tsx"
import { Home } from "../src/home.tsx"
import { t } from "../src/i18n.ts"
import { close } from "../src/pages.ts"
import { personas, providers } from "../src/library.ts"
import { req } from "../src/route.ts"
import { putPersona } from "../src/wire.ts"
import { activeOf, homeDrafts, page, tabs } from "../src/tab-state.ts"
import { emptyChatDraft, lineOf } from "../src/prompt-draft.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { due, quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check, post }) => {
  const requests: string[] = []
  let interrupt: string | undefined
  let holdRead = ""
  const delayedRead = Promise.withResolvers<Response>()
  const send = Promise.withResolvers<Response>()
  globalThis.fetch = tracked(async (input, init) => {
    requests.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    if (input === holdRead) return delayedRead.promise
    if (input === interrupt) {
      interrupt = undefined
      return new Response('event: run\ndata: {"runId":"test"}\n\nevent: change\ndata: {')
    }
    if (input === "/api/chats?answers=1" && requests.filter((url) => url === input).length > 1) return send.promise
    return post(input, init)
  })
  const pg = read(page)
  const dispose = render(
    () => (
      <Shell>
        <Show when={pg() === "chat"} fallback={<Home />}>
          <ChatPage />
        </Show>
      </Shell>
    ),
    document.getElementById("root")!,
  )
  await quiet()
  const modes = () => document.querySelectorAll<HTMLButtonElement>('.chat-mode [role="radio"]')
  // who answers is chosen in the box's own foot, on Home and on a draft, until the first line fixes it
  const footModes = () => document.querySelectorAll<HTMLButtonElement>('.chat-composer .tools [role="radio"]')
  check(footModes()[0].getAttribute("aria-checked") === "true", "Home starts in playground")
  footModes()[1].click()
  await quiet()
  const box = document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!
  box.value = "chatneedle"
  box.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))
  const choice = () => document.querySelector<HTMLElement>(".chat-choice")
  if (!(await until(choice))) throw new Error(`missing question: ${document.body.innerText} ${requests.join(", ")}`)
  const id = registry.get(held)!.id
  check(registry.get(page) === "chat", "Home opened the chat page")
  // Simulate a dropped connection after "run", before the node's pending change.
  registry.update(held, (h) => h && { ...h, log: L.of<ChatTurn>() })
  registry.set(outgoing, { line: lineOf("chatneedle"), revising: null })
  const reconnect = reattach()
  check(await until(() => choice() && !registry.get(outgoing)), "reattach restores the missed turn and its question")
  check(document.querySelectorAll(".chat-turn").length === 1, "the pending line appears only once")
  const resize = (width: number) =>
    post("/__input", { method: "POST", body: JSON.stringify({ kind: "size", width, height: 800 }) })
  await resize(1280)
  // its title on the way concurrently with the first run, it is a new conversation everywhere it is named, breathing;
  // then the title settles in even before the main model finishes
  const names = () => [
    ...document.querySelectorAll<HTMLElement>(".chat-head h1 .chat-name, .chat-space .story-row .chat-name"),
  ]
  check(
    await until(
      () =>
        names().length === 2 &&
        names().every((e) => e.textContent === t("chat.new") && e.matches("[data-naming]")) &&
        getComputedStyle(names()[0]).animationName === "chat-naming",
    ),
    `a first title on its way: ${names()
      .map((e) => e.outerHTML)
      .join()}`,
  )
  await post("/__fixture/title", { method: "POST" })
  await until(() => names().every((e) => !e.matches("[data-naming]")))
  check(
    names().length === 2 && names().every((e) => e.textContent === "chatneedle by night"),
    `the title lands in both: ${names()
      .map((e) => e.textContent)
      .join()}`,
  )
  await quiet()
  const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  button(t("chat.manager"))!.click()
  await quiet()
  const busyRow = document.querySelector<HTMLElement>(".manager [role=listitem]")!
  check(busyRow.querySelector<HTMLButtonElement>("button.danger")?.disabled, "a running chat cannot be deleted")
  busyRow.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }))
  await quiet()
  check(document.querySelector<HTMLButtonElement>(".picked-bar button")?.disabled, "bulk delete honors busy chats")
  busyRow.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }))
  await quiet()
  busyRow.click()
  await quiet()
  await deleteChats([id])
  check(
    registry.get(held)?.id === id && choice(),
    "a deletion refused by the server leaves the chat and question in place",
  )
  const own = choice()!.querySelector<HTMLTextAreaElement>(".own")!
  own.value = "Suggest a gentler alternative."
  own.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  choice()!.querySelector<HTMLButtonElement>(".primary")!.click()
  check(
    await until(() => !registry.get(running) && document.body.innerText.includes("First answer")),
    "answering the question lets the run finish",
  )
  await quiet()
  await reconnect
  const head = registry.get(held)!.log.head!
  const inspection = await calls(id, head)
  check(inspection.length === 2, "Inspector sees both model calls")
  check(
    JSON.stringify(inspection[1]?.msgs).includes("Suggest a gentler alternative."),
    "Inspector sees the player's answer",
  )
  interrupt = `/api/chats/${id}/run?answers=1`
  await reattach()
  check(registry.get(lost), "truncated SSE after a run starts offers reattachment")
  await reattach()
  check(!registry.get(lost) && !registry.get(running), "an idle reattachment clears the interrupted run")
  check(document.querySelector(".chat-main .scroll")?.scrollTop === 0, "short turns stay fully in view")
  const newKey = () => document.querySelector<HTMLButtonElement>(".chat-space .new-story")
  check(newKey()?.offsetWidth, "new chat remains accessible from the conversation")
  button(t("chat.manager"))!.click()
  await quiet()
  const search = document.querySelector<HTMLInputElement>(".manager input[type=search]")!
  const searchNow = due(200)
  const query = (text: string) => {
    search.value = text
    search.dispatchEvent(new Event("input", { bubbles: true }))
  }
  query("chatneed")
  query("chatneedle")
  searchNow()
  await quiet()
  check(
    !requests.includes("/api/chats/search?q=chatneed") &&
      requests.filter((url) => url === "/api/chats/search?q=chatneedle").length === 1,
    "only the last manager search reaches full-text search",
  )
  const archive = () => document.querySelector(".manager [role=listitem]")
  check(archive()?.textContent?.includes("chatneedle"), "chat archive shows the same row as the sidebar")
  archive()!
    .querySelector<HTMLButtonElement>(`button[aria-label="${t("common.export")}"]`)!
    .click()
  await quiet()
  for (const ext of ["md", "json"])
    check(document.querySelector(`a[href="/api/chats/${id}/export.${ext}"]`), "chat archive exports " + ext)
  document.querySelector<HTMLAnchorElement>(`a[href$="export.md"]`)!.parentElement!.querySelector("button")!.click()
  await quiet()
  const star = () => archive()?.querySelector<HTMLButtonElement>("button[aria-pressed]")
  star()!.click()
  await quiet()
  check((await listChats()).find((c) => c.id === id)?.starred, "the shared manager stars chats")
  archive()!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  await quiet()
  document.querySelector<HTMLButtonElement>(".chat-head .title button")!.click()
  await quiet()
  const rename = document.querySelector<HTMLInputElement>(`input[aria-label="${t("chat.rename")}"]`)!
  button(t("chat.retitle"))!.click()
  check(
    await until(() => rename.value === "chatneedle at dawn" && names()[0].textContent === "chatneedle at dawn"),
    `named again from the dialog, in the field and the header: ${rename.value}`,
  )
  rename.value = "Night watch"
  rename.form!.requestSubmit()
  await quiet()
  check(
    document.querySelector(".chat-head h1")?.textContent === "Night watch",
    "renaming from the header updates the conversation",
  )
  // Another client changes settings between the reader's last snapshot and Send.
  await patchChat(id, { settings: { window: { ceiling: 90_000 } } })
  await run({ kind: "send", input: { text: "Review before sending" } })
  check(
    registry.get(failure)?.code === "stale-revision" &&
      registry.get(lines)[id]?.text === "Review before sending" &&
      registry.get(held)?.settings.window?.ceiling === 90_000,
    "a stale send restores the line and reloads the other client's changes",
  )
  setLine(id, emptyChatDraft)
  registry.set(failure, null)
  await quiet()
  const width = () => document.querySelector(".chat-main")!.getBoundingClientRect().width
  const modeBadge = () => document.querySelector<HTMLElement>(".chat-head .chat-mode-badge")
  check(
    modeBadge()?.tagName === "SPAN" &&
      modeBadge()?.getAttribute("data-mode") === "agent" &&
      modeBadge()?.getAttribute("aria-label") === t("chat.mode.agent") &&
      !modeBadge()?.textContent?.trim() &&
      !button(t("chat.runSettings"))?.textContent?.trim(),
    "header shows active mode as a read-only icon badge beside run settings after sending",
  )
  const before = width()
  check(!document.querySelector(".chat-settings-body"), "the conversation starts without settings")
  button(t("chat.runSettings"))!.click()
  await quiet()
  check(width() === before && document.querySelector(".side-drawer .chat-settings-body"), "settings overlay the reader")
  const editText = async (label: string, value: string) => {
    button(label)!.click()
    await quiet()
    const area = document.querySelector<HTMLTextAreaElement>(".modal .well-full")!
    check(area.getAttribute("aria-label") === label, "editor names the field")
    area.value = value
    area.dispatchEvent(new Event("input", { bubbles: true }))
    await quiet()
    document.querySelector<HTMLButtonElement>(".modal .modal-foot .primary")!.click()
    await quiet()
  }
  const author = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".chat-settings-body .chat-edit-setting")].find((b) =>
      b.textContent?.includes(t("agents.author")),
    )
  check(
    modes()[1].getAttribute("aria-checked") === "true" &&
      modes()[0].querySelector(".sr-only")?.textContent === t("chat.mode.playground") &&
      modes()[1].querySelector(".sr-only")?.textContent === t("chat.mode.agent") &&
      Math.abs(modes()[0].offsetWidth - modes()[1].offsetWidth) <= 1 &&
      modes()[0].disabled &&
      !modes()[1].disabled &&
      !button(t("chat.set.stop")) &&
      !button(t("chat.set.system")) &&
      !button(t("chat.set.effort")) &&
      author(),
    "assistant isolates literary controls, leaves the rest to its role and locks the inactive mode tab",
  )
  await resize(390)
  await quiet()
  check(
    !document.querySelector(".strip, .chat-settings-body") &&
      document.querySelector(".chat-head")?.contains(button(t("side.navigation"))),
    "one mobile header with navigation, no story strip or settings drawer",
  )
  button(t("chat.runSettings"))!.click()
  await quiet()
  const settings = registry.get(held)?.settings
  check(settings?.mode === "agent" && !button(t("chat.set.pack")), "mode stays locked on a phone")
  const drawer = document.querySelector(".chat-settings-body")
  check(drawer && drawer.scrollWidth <= drawer.clientWidth, "settings fit a phone")
  author()!.click()
  await quiet()
  check(
    registry.get(page) === "settings" &&
      registry.get(section) === "agents" &&
      registry.get(pickedAtom).agents === AUTHOR,
    "the role leads to its own page",
  )
  await resize(1280)
  await newChat()
  await quiet()
  check(
    document.querySelectorAll(".chat-list > li").length === 1 &&
      document.querySelector(".chat-list .story-row")?.textContent?.includes("Night watch"),
    "new chat keeps only saved history in the list",
  )
  check(
    modeBadge()?.getAttribute("data-mode") === "playground" &&
      modeBadge()?.getAttribute("aria-label") === t("chat.mode.playground") &&
      !modeBadge()?.textContent?.trim() &&
      !button(t("chat.runSettings"))?.textContent?.trim() &&
      !document.querySelector(".chat-flow .chat-mode"),
    "draft mode is shown in the header as a read-only icon badge only",
  )
  check(newKey()?.offsetWidth, "new chat remains accessible on a draft")
  newKey()!.click()
  await quiet()
  check(document.activeElement === document.querySelector(".chat-composer textarea"), "new chat focuses an empty draft")
  button(t("chat.runSettings"))!.click()
  await quiet()
  check(
    !modes()[0].disabled &&
      !modes()[1].disabled &&
      button(t("chat.set.pack")) &&
      button(t("chat.set.hat")) &&
      button(t("chat.set.effort")) &&
      !author(),
    "draft allows choosing mode and shows playground controls",
  )
  await editText(t("chat.set.system"), "Literary voice")
  await editText(t("chat.set.stop"), "<|im_end|>\n<|eot_id|>")
  check(
    registry.get(draftSettings)[activeOf(registry.get(tabs)).id]?.sampling?.stopSequences?.join("\n") ===
      "<|im_end|>\n<|eot_id|>",
    "model delimiters stay literal",
  )
  document.querySelector<HTMLButtonElement>(`.side-drawer [aria-label="${t("common.close")}"]`)!.click()
  await until(() => !document.querySelector(".side-drawer"))
  await quiet()
  holdRead = `/api/chats/${id}`
  const pending = openChat(id)
  check(await until(() => document.querySelector(".chat-flow[aria-busy=true]")), "loading an existing chat")
  check(
    document.querySelector(".chat-composer[data-disabled]") &&
      document.querySelector(".chat-flow [role=status]") &&
      document.querySelector(".chat-head h1")?.textContent !== t("chat.new"),
    "disabled composer and loading state while loading",
  )
  holdRead = ""
  delayedRead.resolve(Response.json({ message: "failed" }, { status: 503 }))
  await pending
  await quiet()
  check(
    !document.querySelector(".chat-composer") && document.querySelector(".chat-flow [role=alert]"),
    "failed read stays on this conversation",
  )
  await openChat(id)
  await quiet()
  await putAgent(AUTHOR, withAdditions("chat", "Try another voice"))
  button(t("chat.runSettings"))!.click()
  await quiet()
  document.querySelector<HTMLButtonElement>(".drawer-foot .primary")!.click()
  const action = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label)
  check(await until(() => button(t("chat.compare")) && !registry.get(running)), "retry creates a sibling directly")
  check((await req("GET /personas"))[0]?.name === "Harbor keeper", "direct write changed the persona")
  check(
    await until(() => registry.get(personas)[0]?.name === "Harbor keeper"),
    "the chat stream refreshes the write without MCP",
  )
  check(await until(() => action(t("chat.undo"))), "the receipt can be undone")
  check(
    document.querySelector(".chat-receipt")?.textContent?.includes("Harbor keeper") &&
      document.querySelector(".chat-receipt")?.textContent?.includes("Rename the keeper"),
    "receipt shows what changed and why",
  )
  const approved = registry.get(personas)[0]
  await putPersona(approved.id, (p) => ({ ...p, name: "New keeper" }))
  check(
    await until(() => !action(t("chat.undo")) && document.body.innerText.includes(t("chain.changed"))),
    "a later edit prevents undo",
  )
  await putPersona(approved.id, () => approved)
  check(await until(() => action(t("chat.undo"))), "restoring the target re-enables undo")
  await resize(390)
  await quiet()
  const receiptName = document.querySelector<HTMLElement>(".chat-compare .chat-receipt .target .name")
  check(
    receiptName && receiptName.offsetHeight < 2 * parseFloat(getComputedStyle(receiptName).lineHeight),
    "receipt target title stays intact in 390px compare view without mid-word breaks",
  )
  await resize(1280)
  await quiet()
  action(t("chat.undo"))!.click()
  check(await until(() => registry.get(personas)[0]?.name === "Keeper"), "undo restores and reloads the persona")
  check(await until(() => document.querySelector(".chat-compare")), "retry from settings opens comparison")
  const comparison = document.querySelector(".chat-compare")
  check(
    comparison?.textContent?.includes("First answer") && comparison.textContent.includes("Second answer"),
    "both replies are visible together",
  )
  check(
    comparison?.textContent?.includes(t("agents.part.additions")) &&
      !comparison.textContent.includes(t("chat.set.topP")),
    "only changed settings shown",
  )
  check(
    document.querySelector(".chat-turn")?.textContent?.split("Second answer").length === 2,
    "no duplicate reply above comparison",
  )
  check(comparison?.querySelector(".differs"), "changed settings are marked")
  check(
    comparison?.querySelector(".differs") && comparison.textContent?.includes("Try another voice"),
    "the custom instruction is visible beyond the shared host prompt",
  )
  for (const n of [1, 2]) {
    button(t("chat.showVersion", { n }))!.click()
    await quiet()
    check(
      document.querySelector(`.chat-compare article:nth-child(${n})[aria-current]`),
      "checkout keeps comparison open on version " + n,
    )
    check(
      !document.querySelector(".chat-turn > .chat-chain, .chat-turn > .chat-draft"),
      "no detached work above comparison",
    )
  }
  button(t("chat.compare"))!.click()
  await quiet()
  check(
    await until(() => document.querySelector(".chat-receipt")?.textContent?.includes(t("chat.undone"))),
    "a remounted receipt remembers undo",
  )
  check(
    button(t("chat.retry")) && button(t("chat.copyReply")) && !button(t("chat.drop")) && !button(t("chat.supply")),
    "an Agent turn is retried and copied: what it did stands, so it is neither rewritten by hand nor dropped",
  )
  await resize(390)
  await quiet()
  const viewport = document.querySelector(".chat-main .scroll")!
  check(viewport.scrollWidth <= viewport.clientWidth, "the draft and turn actions fit the phone")
  await resize(1280)
  await quiet()
  const shelf = await req("GET /cards")
  action(t("chain.preview"))!.click()
  check(await until(() => document.querySelector(".draft-preview pre")?.textContent), "preview reads the draft")
  check(JSON.stringify(await req("GET /cards")) === JSON.stringify(shelf), "preview leaves the shelf intact")
  document.querySelector<HTMLButtonElement>(".chat-draft .drawer-head button")!.click()
  await quiet()
  action(t("chat.openDraft"))!.click()
  check(await until(() => registry.get(page) === "manuscript"), "the draft opens in the workshop")
  for (const path of ["", `/${id}/commands`, `/${id}/run`])
    check(requests.includes(`/api/chats${path}?answers=1`), `the browser answers questions on ${path}`)
  close()
  await quiet()
  // A sent line is revised in the composer, as a story's is (composer-box.tsx).
  const line = () => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!
  const strip = () => document.querySelector<HTMLElement>(".chat-composer .tray-item.revise")
  const typeLine = async (value: string) => {
    line().value = value
    line().dispatchEvent(new Event("input", { bubbles: true }))
    await quiet()
  }
  const key = (init: KeyboardEventInit) =>
    line().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }))
  const revise = async () => {
    button(t("app.reviseLine"))!.click()
    await until(() => strip() && document.activeElement === line())
  }
  await typeLine("not sent yet")
  await revise()
  check(
    line().value === "chatneedle" &&
      strip()?.textContent?.includes(t("common.turnN", { n: 1 })) &&
      document.activeElement === line() &&
      document.querySelector(".chat-flow .said.revising") &&
      !document.querySelector(".chat-flow textarea"),
    "revising puts the line in the composer, names its turn and opens no box in the flow",
  )
  key({ key: "Escape" })
  await quiet()
  check(!strip() && line().value === "not sent yet", "Escape gives the unsent line back")
  await revise()
  await typeLine("chatneedle, revised")
  await patchChat(id, { settings: { window: { ceiling: 80_000 } } })
  key({ key: "Enter", ctrlKey: true })
  check(await until(() => registry.get(failure)?.code === "stale-revision"), "a stale revision is refused")
  await quiet()
  check(strip() && line().value === "chatneedle, revised", "a refused revision keeps its words and its turn")
  const siblings = registry.get(held)!.log.nodes.size
  key({ key: "Enter", ctrlKey: true })
  check(
    registry.get(outgoing)?.revising && !registry.get(revisions)[id] && !registry.get(lines)[id],
    "a sent revision leaves the box at once, its turn with it",
  )
  check(
    await until(() => !registry.get(running) && registry.get(held)!.log.nodes.size === siblings + 1),
    "the revised line is sent as a version of its turn",
  )
  await quiet()
  check(
    document.querySelectorAll(".chat-flow .said").length === 1 &&
      document.querySelector(".chat-flow .said")?.textContent === "chatneedle, revised" &&
      !strip() &&
      line().value === "not sent yet",
    "the version stands in the turn's place, and the displaced line is back",
  )
  setLine(id, emptyChatDraft)
  await run({ kind: "checkout", node: null })
  await quiet()
  check(
    (await listChats())[0]?.turns === 0 &&
      document.querySelector(".chat-list .story-row")?.textContent?.includes("Night watch"),
    "a saved conversation at its empty root remains in history",
  )
  await deleteChats([id])
  check((await listChats()).length === 0 && !registry.get(held), "batch delete empties the library and reader")
  await quiet()
  const draft = document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!
  const empty = document.querySelector<HTMLElement>(".chat-empty")!
  check(Boolean(empty) && !empty.querySelector("button"), "empty history renders as a passive placeholder")
  check(footModes()[0]?.getAttribute("aria-checked") === "true", "a draft's composer offers the mode")
  footModes()[1].click()
  await quiet()
  check(
    footModes()[1].getAttribute("aria-checked") === "true" && modeBadge()?.getAttribute("data-mode") === "agent",
    "the mode picked in the foot is the draft's at once",
  )
  button(t("chat.runSettings"))!.click()
  await quiet()
  check(
    modes()[1].getAttribute("aria-checked") === "true" &&
      modes()[0].querySelector(".sr-only")?.textContent === t("chat.mode.playground") &&
      modes()[1].querySelector(".sr-only")?.textContent === t("chat.mode.agent") &&
      Math.abs(modes()[0].offsetWidth - modes()[1].offsetWidth) <= 1 &&
      !modes()[0].disabled &&
      !modes()[1].disabled,
    "draft run settings mirror agent mode and remain unlocked before first send",
  )
  draft.value = "keep this draft"
  draft.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))
  check(
    await until(() => document.querySelector(".outgoing .said")?.textContent === "keep this draft" && !draft.value),
    "send moves the line out of the editor immediately",
  )
  check(
    !footModes().length && modes()[0].disabled && document.querySelector<HTMLElement>(".chat-settings-body")?.inert,
    "the first line on its way takes the mode off the foot and locks the drawer",
  )
  send.resolve(Response.json({ code: "no-model", message: "No model" }, { status: 409 }))
  check(await until(() => registry.get(failure)?.code === "no-model"), "first send is refused")
  check(
    draft.value === "keep this draft" &&
      modeBadge()?.getAttribute("data-mode") === "agent" &&
      footModes()[1].getAttribute("aria-checked") === "true" &&
      !modes()[0].disabled &&
      !document.querySelector<HTMLElement>(".chat-settings-body")?.inert,
    "a preflight-refused agent draft restores text, preserves mode and unlocks switching",
  )
  modes()[0].click()
  await quiet()
  check(modeBadge()?.getAttribute("data-mode") === "playground", "refused draft can switch back to playground")
  document.querySelector<HTMLButtonElement>(`.side-drawer [aria-label="${t("common.close")}"]`)!.click()
  await until(() => !document.querySelector(".side-drawer"))
  await quiet()
  // the way to a model is to where this draft's is picked
  const chosen = async () => {
    const before = registry.get(tabs)
    const go = [...document.querySelectorAll<HTMLButtonElement>(".chat-failure button")].find(
      (b) => b.textContent === t("app.chooseModel"),
    )
    go?.click()
    const at = registry.get(section)
    const role = at === "agents" ? registry.get(pickedAtom).agents : undefined
    registry.set(tabs, before)
    await quiet()
    return role ?? at
  }
  check((await chosen()) === "providers", "with no model to pick from, the way is to the providers")
  registry.set(providers, [
    {
      id: ProviderId.make("harbor"),
      name: "Harbor",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://harbor.example/v1" } },
      models: [{ id: ModelId.make("tide") }],
    },
  ])
  footModes()[1].click()
  await quiet()
  check((await chosen()) === AUTHOR, "an agent draft without a model is sent to its author's chat")
  footModes()[0].click()
  await quiet()
  const original = registry.get(tabs).active
  newKey()!.click()
  await quiet()
  check(
    registry.get(tabs).active !== original &&
      registry.get(homeDrafts)[original]?.text === "keep this draft" &&
      document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")?.value === "",
    "new chat preserves unfinished text on its original tab",
  )
  dispose()
})
