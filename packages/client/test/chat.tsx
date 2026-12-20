// A browser over a real library and a scripted model (test/ui.ts), with two injected transport failures.
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { deleteChats, newChat, openChat } from "../src/chat-pages.ts"
import { ChatPage } from "../src/chat-reader.tsx"
import { failure, held, lost, reattach, running, setDraftSettings } from "../src/chat-state.ts"
import { calls, listChats, searchChats } from "../src/chat-wire.ts"
import { Shell } from "../src/shell.tsx"
import { Home } from "../src/home.tsx"
import { t } from "../src/i18n.ts"
import { personas } from "../src/library.ts"
import { req } from "../src/route.ts"
import { homeDrafts, page, tabs } from "../src/tab-state.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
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
  setDraftSettings(registry.get(tabs).active, { scope: "workspace", enabledToolGroups: ["settings", "workshop"] })
  const box = document.querySelector<HTMLTextAreaElement>(".home-composer textarea")!
  box.value = "chatneedle"
  box.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))
  const deny = () => document.querySelector<HTMLButtonElement>(".chat-ask button")
  if (!(await until(deny))) throw new Error(`missing approval: ${document.body.innerText} ${requests.join(", ")}`)
  const id = registry.get(held)!.id
  check(registry.get(page) === "chat", "Home opened the chat page")
  deny()!.click()
  check(
    await until(() => !registry.get(running) && document.body.innerText.includes("First answer")),
    "denial lets the run finish",
  )
  await quiet()
  const head = registry.get(held)!.log.head!
  check((await calls(id, head)).length === 2, "Inspector sees both model calls")
  check(
    (await searchChats("chatneedle")).some((hit) => hit.id === id),
    "chat search finds the original input",
  )
  interrupt = `/api/chats/${id}/run?answers=1`
  await reattach()
  check(registry.get(lost), "truncated SSE after a run starts offers reattachment")
  await reattach()
  check(!registry.get(lost) && !registry.get(running), "an idle reattachment clears the interrupted run")
  const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const resize = (width: number) =>
    post("/__input", { method: "POST", body: JSON.stringify({ kind: "size", width, height: 800 }) })
  await resize(1280)
  await quiet()
  check(document.querySelector(".chat-main .scroll")?.scrollTop === 0, "short turns stay fully in view")
  const newKey = () => document.querySelector<HTMLButtonElement>(".chat-space .new-story")
  check(newKey()?.offsetWidth, "new chat remains accessible from the conversation")
  button(t("chat.manager"))!.click()
  await quiet()
  const archive = () => document.querySelector(".manager [role=listitem]")
  check(archive()?.textContent?.includes("chatneedle"), "chat archive shows the same row as the sidebar")
  const star = () => archive()?.querySelector<HTMLButtonElement>("button[aria-pressed]")
  star()!.click()
  await quiet()
  check((await listChats()).find((c) => c.id === id)?.starred, "the shared manager stars chats")
  archive()!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  await quiet()
  const width = () => document.querySelector(".chat-main")!.getBoundingClientRect().width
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
  await editText(t("chat.set.system"), "Try another voice")
  check(registry.get(held)?.settings.systemPrompt === "Try another voice", "system instructions saved")
  await editText(t("chat.set.stop"), "<|im_end|>\n<|eot_id|>")
  check(
    registry.get(held)?.settings.sampling?.stopSequences?.join("\n") === "<|im_end|>\n<|eot_id|>",
    "model delimiters stay literal",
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
  const levels = document.querySelectorAll<HTMLButtonElement>('.chat-access [role="radio"]')
  check(levels.length === 3 && levels[1].getAttribute("aria-checked") === "true", "creative scope selected")
  const groups = registry.get(held)?.settings.enabledToolGroups
  levels[0].click()
  await quiet()
  check(
    !registry.get(held)?.settings.scope && levels[0].getAttribute("aria-checked") === "true",
    "read only restores default",
  )
  levels[1].click()
  await quiet()
  check(
    registry.get(held)?.settings.scope === "workspace" &&
      registry.get(held)?.settings.enabledToolGroups?.join() === groups?.join(),
    "scope preserves selected tools",
  )
  const drawer = document.querySelector(".chat-settings-body")
  check(drawer && drawer.scrollWidth <= drawer.clientWidth, "settings fit a phone")
  await resize(1280)
  await newChat()
  await quiet()
  check(
    document.querySelectorAll(".chat-list > li").length === 1 &&
      document.querySelector(".chat-list .story-row")?.textContent?.includes("chatneedle"),
    "new chat keeps only saved history in the list",
  )
  check(newKey()?.offsetWidth, "new chat remains accessible on a draft")
  newKey()!.click()
  await quiet()
  check(document.activeElement === document.querySelector(".chat-composer textarea"), "new chat focuses an empty draft")
  holdRead = `/api/chats/${id}`
  const pending = openChat(id)
  check(await until(() => document.querySelector(".chat-flow[aria-busy=true]")), "loading an existing chat")
  check(
    !document.querySelector(".chat-composer") && document.querySelector(".chat-head h1")?.textContent !== t("chat.new"),
    "no draft while loading",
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
  button(t("chat.runSettings"))!.click()
  await quiet()
  document.querySelector<HTMLButtonElement>(".drawer-foot .primary")!.click()
  const action = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label)
  if (!(await until(() => action(t("chat.approve")))))
    throw new Error(`missing write approval: ${document.body.innerText}`)
  action(t("chat.approve"))!.click()
  check(await until(() => button(t("chat.compare")) && !registry.get(running)), "retry creates a sibling")
  check((await req("GET /personas"))[0]?.name === "Harbor keeper", "approved write changed the persona")
  check(
    await until(() => registry.get(personas)[0]?.name === "Harbor keeper"),
    "the chat stream refreshes the approved write without MCP",
  )
  action(t("chat.undo"))!.click()
  check(await until(() => registry.get(personas)[0]?.name === "Keeper"), "undo restores and reloads the persona")
  check(await until(() => document.querySelector(".chat-compare")), "retry from settings opens comparison")
  const comparison = document.querySelector(".chat-compare")
  check(
    comparison?.textContent?.includes("First answer") && comparison.textContent.includes("Second answer"),
    "both replies are visible together",
  )
  check(
    comparison?.textContent?.includes(t("chat.set.system")) && !comparison.textContent.includes(t("chat.set.topP")),
    "only changed settings shown",
  )
  check(
    document.querySelector(".chat-turn")?.textContent?.split("Second answer").length === 2,
    "no duplicate reply above comparison",
  )
  check(comparison?.querySelector(".differs"), "changed settings are marked")
  button(t("chat.compare"))!.click()
  await quiet()
  action(t("chat.openDraft"))!.click()
  check(await until(() => registry.get(page) === "manuscript"), "the draft opens in the workshop")
  for (const path of ["", `/${id}/commands`, `/${id}/run`])
    check(requests.includes(`/api/chats${path}?answers=1`), `the browser answers approvals on ${path}`)
  await deleteChats([id])
  check((await listChats()).length === 0 && !registry.get(held), "batch delete empties the library and reader")
  await quiet()
  const draft = document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!
  const firstLine = document.querySelector<HTMLButtonElement>(".chat-empty button")!
  firstLine.click()
  await quiet()
  check(document.activeElement === draft, "empty history points to the composer")
  draft.value = "keep this draft"
  draft.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))
  check(
    await until(() => document.querySelector(".outgoing .said")?.textContent === "keep this draft" && !draft.value),
    "send moves the line out of the editor immediately",
  )
  send.resolve(Response.json({ code: "no-model", message: "No model" }, { status: 409 }))
  check(await until(() => registry.get(failure)?.code === "no-model"), "first send is refused")
  check(draft.value === "keep this draft", "a refused first line is still editable")
  const original = registry.get(tabs).active
  newKey()!.click()
  await quiet()
  check(
    registry.get(tabs).active !== original &&
      registry.get(homeDrafts)[original] === "keep this draft" &&
      document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")?.value === "",
    "new chat preserves unfinished text on its original tab",
  )
  dispose()
})
