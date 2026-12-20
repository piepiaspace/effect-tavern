// A browser over a real library and a scripted model (test/ui.ts), with two injected transport failures.
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { deleteChats } from "../src/chat-pages.ts"
import { ChatPage } from "../src/chat-reader.tsx"
import { change, failure, held, lost, reattach, running, setDraftSettings } from "../src/chat-state.ts"
import { calls, listChats, searchChats } from "../src/chat-wire.ts"
import { ChatSpace } from "../src/chat-workspace.tsx"
import { Home } from "../src/home.tsx"
import { t } from "../src/i18n.ts"
import { personas } from "../src/library.ts"
import { OutsideLive } from "../src/outside.tsx"
import { req } from "../src/route.ts"
import { page, tabs } from "../src/tab-state.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check, post }) => {
  const requests: string[] = []
  let interrupt: string | undefined
  globalThis.fetch = tracked(async (input, init) => {
    requests.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    if (input === interrupt) {
      interrupt = undefined
      return new Response('event: run\ndata: {"runId":"test"}\n\nevent: change\ndata: {')
    }
    if (input === "/api/chats?answers=1" && requests.filter((url) => url === input).length > 1)
      return Response.json({ code: "no-model", message: "No model" }, { status: 409 })
    return post(input, init)
  })
  const pg = read(page)
  const leaveFor = async (go: () => unknown) => {
    await go()
  }
  const dispose = render(
    () => (
      <>
        <OutsideLive />
        <Show when={pg() === "chat"} fallback={<Home />}>
          <ChatSpace hidden={false} inert={false} leaveFor={leaveFor} />
          <ChatPage />
        </Show>
      </>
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
  await change(id, { settings: { systemPrompt: "Try another voice" } })
  const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  button(t("chat.retry"))!.click()
  const action = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label)
  if (!(await until(() => action(t("chat.approve")))))
    throw new Error(`missing write approval: ${document.body.innerText}`)
  action(t("chat.approve"))!.click()
  check(await until(() => button(t("chat.compare")) && !registry.get(running)), "retry creates a sibling")
  check((await req("GET /personas"))[0]?.name === "Harbor keeper", "approved write changed the persona")
  check(
    await until(() => registry.get(personas)[0]?.name === "Harbor keeper"),
    "the live feed refreshes the approved write",
  )
  action(t("chat.undo"))!.click()
  check(await until(() => registry.get(personas)[0]?.name === "Keeper"), "undo restores and reloads the persona")
  button(t("chat.compare"))!.click()
  await quiet()
  const comparison = document.querySelector(".chat-compare")
  check(
    comparison?.textContent?.includes("First answer") && comparison.textContent.includes("Second answer"),
    "both replies are visible together",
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
  draft.value = "keep this draft"
  draft.dispatchEvent(new Event("input", { bubbles: true }))
  await quiet()
  draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))
  check(await until(() => registry.get(failure)?.code === "no-model"), "first send is refused")
  check(draft.value === "keep this draft", "a refused first line is still editable")
  dispose()
})
