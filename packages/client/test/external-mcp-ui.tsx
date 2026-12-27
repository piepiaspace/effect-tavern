// The external MCP servers (#371) end to end in a browser: a real library, a real MCP server on this machine
// (test/ui.ts) and a scripted model. A server is added, trimmed and trusted in settings, one of its tools granted to the
// Author (#380) and called in a chat, and the server removed, its grant with it.
import { render } from "@solidjs/web"
import { createSignal } from "solid-js"
import { Agents } from "../src/agent-settings.tsx"
import { AUTHOR, roleOf } from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { newChat } from "../src/chat-pages.ts"
import { ChatPage } from "../src/chat-reader.tsx"
import { setDraftSettings } from "../src/chat-lines.ts"
import { ChatRunSettings } from "../src/chat-run-settings.tsx"
import { running } from "../src/chat-state.ts"
import { Confirm } from "../src/controls.tsx"
import { externalMcp } from "../src/external-mcp.ts"
import { ExternalMcp } from "../src/external-mcp-settings.tsx"
import { t } from "../src/i18n.ts"
import { agents } from "../src/library.ts"
import { Lightbox } from "../src/lightbox.tsx"
import { activeOf, tabs } from "../src/tab-state.ts"
import { fetchAgents } from "../src/wire.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check, post }) => {
  globalThis.fetch = tracked(post)
  const root = document.getElementById("root")!
  const named = (label: string) =>
    [...document.querySelectorAll<HTMLElement>("[aria-label]")].find((el) => el.getAttribute("aria-label") === label)
  const press = async (label: string) => {
    if (!(await until(() => named(label)))) throw new Error(`no control named ${label}`)
    named(label)!.click()
    await quiet()
  }
  const words = async (selector: string, text: string) => {
    const at = () => [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.trim() === text)
    if (!(await until(at))) throw new Error(`no ${selector} reads ${text}`)
    at()!.click()
    await quiet()
  }
  const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
    el.value = text
    el.dispatchEvent(new Event("input", { bubbles: true }))
  }
  const url = await (await post("/__fixture/mcp-url")).text()
  const server = () => registry.get(externalMcp)[0]

  const [picked, pick] = createSignal<string>()
  const panel = () => (
    <>
      <ExternalMcp picked={picked()} onPick={pick} onBack={() => {}} />
      <Confirm />
    </>
  )
  const settings = render(panel, root)
  await quiet()
  await words("button", t("externalMcp.add"))
  const [name, address] = document.querySelectorAll<HTMLInputElement>("form input")
  type(name, "Studio")
  type(address, "ftp://nowhere")
  await quiet()
  name.form!.requestSubmit()
  check(await until(() => document.querySelector("form [role=alert]")), "an address that is not HTTP is refused")
  type(address, url)
  await quiet()
  name.form!.requestSubmit()
  check(await until(() => server()?.listing?.tools.length === 2), "the added server lists its tools")
  let connecting = 0
  const seen = new MutationObserver(() => {
    if ([...document.querySelectorAll("[role=status]")].some((el) => el.textContent === t("externalMcp.connecting")))
      connecting++
  })
  seen.observe(root, { subtree: true, childList: true })
  await press("mute")
  check(await until(() => server()?.off?.includes("mute")), "one tool switched off is written to the server")
  await press(t("externalMcp.trusted"))
  check(await until(() => server()?.trusted), "trust is written to the server")
  check(server()?.off?.includes("mute"), "and keeps the tools that are off")
  await quiet()
  check(connecting === 0, "neither asks the server again, nor says it does")
  const field = document.querySelector<HTMLInputElement>(`input[aria-label="${t("externalMcp.url")}"]`)!
  type(field, `${url}?moved`)
  field.dispatchEvent(new Event("change", { bubbles: true }))
  check(
    await until(() => server()?.url.endsWith("?moved") && server()?.listing),
    "another address is asked for its tools",
  )
  check(connecting > 0, "and the page says it is connecting")
  seen.disconnect()
  settings()

  await fetchAgents()
  const granted = () => roleOf(registry.get(agents), AUTHOR)?.externalMcp
  const role = render(() => <Agents picked={AUTHOR} onPick={() => {}} onBack={() => {}} />, root)
  await quiet()
  check(!granted()?.length, "a server added is granted to no role")
  await press(`Studio · ${t("externalMcp.toolList")}`)
  const mute = () => named("Studio · mute") as HTMLButtonElement | undefined
  check(await until(() => mute()?.disabled || mute()?.ariaDisabled === "true"), "a tool turned off cannot be granted")
  await press("Studio · Paint a scene · paint")
  check(
    await until(() => JSON.stringify(granted()?.map((m) => m.tools)) === '[["paint"]]'),
    `one tool is granted by name: ${JSON.stringify(granted())}`,
  )
  role()

  await newChat()
  await quiet()
  const tab = activeOf(registry.get(tabs)).id
  setDraftSettings(tab, { mode: "agent" })
  const [open, setOpen] = createSignal(true)
  const chat = render(
    () => (
      <>
        <ChatPage />
        <ChatRunSettings open={open()} retry={undefined} onClose={() => setOpen(false)} />
        <Lightbox />
      </>
    ),
    root,
  )
  await quiet()
  check(!document.body.innerText.includes("Studio"), "a chat's own settings say nothing of the servers")
  setOpen(false)
  await quiet()
  const box = document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!
  type(box, "paint")
  await quiet()
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))
  check(
    await until(() => !registry.get(running) && document.body.innerText.includes("Painted")),
    `the run finishes: ${document.body.innerText}`,
  )
  check(document.body.innerText.includes("Studio · Paint a scene"), "the call is said by its server and title")
  const picture = () => document.querySelector(".media-frame[data-state=ready] img[src^='/__media/']")
  check(await until(picture), "the picture shows in the turn")
  check(await until(() => (document.querySelector("audio")?.duration ?? 0) > 0), "the sound loads in the turn")
  check(named(`${t("externalMcp.play")} · Studio · Paint a scene · 2`), "the sound has a named play key")
  check(named(`${t("externalMcp.seek")} · Studio · Paint a scene · 2`), "the sound has a named seek slider")
  document.querySelector<HTMLElement>(".media-frame .media-hit")!.click()
  check(await until(() => document.querySelector(".lightbox[data-open]")), "the picture opens in the lightbox")
  chat()

  render(panel, root)
  await quiet()
  await press(t("externalMcp.delete"))
  await words("[data-agent-confirm]", t("common.delete"))
  check(await until(() => !registry.get(externalMcp).length), "the server is removed")
  check(await until(() => granted()?.length === 0), "and what was granted of it goes too")
})
