// The external MCP servers (#371) end to end in a browser: a real library, a real MCP server on this machine
// (test/ui.ts) and a scripted model. A server is added, trimmed and trusted in settings, mounted on a chat, called
// there, and removed.
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import { render } from "@solidjs/web"
import { createSignal } from "solid-js"
import * as Atom from "../src/atom.ts"
import { registry } from "../src/atom.ts"
import { newChat } from "../src/chat-pages.ts"
import { ChatPage } from "../src/chat-reader.tsx"
import { draftSettings, setDraftSettings } from "../src/chat-lines.ts"
import { ChatRunSettings } from "../src/chat-run-settings.tsx"
import { held, running } from "../src/chat-state.ts"
import { Confirm } from "../src/controls.tsx"
import { externalMcp } from "../src/external-mcp.ts"
import { StoryMounts } from "../src/external-mcp-mounts.tsx"
import { ExternalMcp } from "../src/external-mcp-settings.tsx"
import { t } from "../src/i18n.ts"
import { Lightbox } from "../src/lightbox.tsx"
import { activeOf, tabs } from "../src/tab-state.ts"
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
  await press("mute")
  check(await until(() => server()?.off?.includes("mute")), "one tool switched off is written to the server")
  await press(t("externalMcp.trusted"))
  check(await until(() => server()?.trusted), "trust is written to the server")
  check(server()?.off?.includes("mute"), "and keeps the tools that are off")
  settings()

  const policy = Atom.make<PipelinePolicy | null>({ narrate: "agent", lookup: "direct" })
  const mounts = () => registry.get(policy)?.externalMcp
  const story = render(() => <StoryMounts policy={policy()} onPick={(next) => registry.set(policy, next)} />, root)
  await quiet()
  await press(t("externalMcp.mount", { name: "Studio" }))
  check(mounts()?.length === 1 && !mounts()?.[0].stages, "a new mount is for every stage")
  await press(`Studio · ${t("policy.narrate")}`)
  check(!mounts(), "the last agent stage unticked takes the mount off")
  story()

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
  await press(t("externalMcp.mount", { name: "Studio" }))
  check(registry.get(draftSettings)[tab]?.externalMcp?.[0] === server()?.id, "the chat's draft mounts the server")
  setOpen(false)
  await quiet()
  const box = [...document.querySelectorAll<HTMLTextAreaElement>("textarea")].at(-1)!
  type(box, "paint")
  await quiet()
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))
  check(
    await until(() => !registry.get(running) && document.body.innerText.includes("Painted")),
    `the run finishes: ${document.body.innerText}`,
  )
  check(registry.get(held)?.settings.externalMcp?.length === 1, "the chat keeps its mount")
  check(document.body.innerText.includes("Studio · Paint a scene"), "the call is said by its server and title")
  const picture = () => document.querySelector(".media-frame[data-state=ready] img[src^='/__media/']")
  check(await until(picture), "the picture shows in the turn")
  check(await until(() => (document.querySelector("audio")?.duration ?? 0) > 0), "the sound loads in the turn")
  check(named(`${t("externalMcp.play")} · Studio · Paint a scene · 2`), "the sound has a named play key")
  document.querySelector<HTMLElement>(".media-frame .media-hit")!.click()
  check(await until(() => document.querySelector(".lightbox, dialog[open]")), "the picture opens in the lightbox")
  chat()

  render(panel, root)
  await quiet()
  await press(t("externalMcp.delete"))
  await words("[data-agent-confirm]", t("common.delete"))
  check(await until(() => !registry.get(externalMcp).length), "the server is removed")
})
