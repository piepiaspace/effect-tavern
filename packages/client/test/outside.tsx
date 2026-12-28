import type { LiveFrame, OutsideAnswer, UiFocus } from "@effect-tavern/runtime/src/outside.ts"
import { Show } from "solid-js"
import { listenerChanged, outsideEnabled, loadHost } from "../src/host-facts.ts"
import { render } from "@solidjs/web"
import { registry } from "../src/atom.ts"
import { ReceiptCard, OpenDraft } from "../src/chat-surfaces.tsx"
import { t } from "../src/i18n.ts"
import { OutsideLive, OutsidePrefs } from "../src/outside.tsx"
import { page, tabs } from "../src/tab-state.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check }) => {
  const answers: OutsideAnswer[] = []
  const focus: UiFocus[] = []
  let push: (frame: LiveFrame) => void = () => {}
  let streams = 0
  let cancelled = false
  let refreshes = 0
  let scope = "readonly"
  let undos = 0
  let opens = 0
  globalThis.fetch = tracked(async (input, init) => {
    const path = (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).slice(4)
    const payload = () => JSON.parse(typeof init?.body === "string" ? init.body : "null")
    switch (path) {
      case "/host":
        return Response.json({ version: "test" })
      case "/live":
        streams++
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              push = (frame) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
            },
            cancel() {
              cancelled = true
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      case "/live/answers":
        answers.push(payload())
        break
      case "/live/focus":
        focus.push(payload())
        break
      case "/outside":
        if (init?.method === "PUT") scope = payload().scope
        return Response.json({ scope })
      case "/agents":
        refreshes++
        return Response.json([])
      case "/receipts/r1":
        return Response.json({
          receipt: { summary: "update", targetKind: "agent", targetId: "builtin:narrator" },
          standing: undos ? "undone" : "undoable",
        })
      case "/receipts/r1/undo":
        undos++
        return Response.json({ receipt: { targetKind: "agent", targetId: "builtin:narrator" } })
      case "/drafts/d1":
        return Response.json({ draft: { id: "d1" } })
      case "/drafts/d1/open":
        opens++
        return Response.json({ card: "c" })
      case "/cards":
        return Response.json([{ id: "c" }])
      case "/cards/c":
        return Response.json({ id: "c" })
      default:
        return new Response(null, { status: 404 })
    }
    return new Response(null, { status: 204 })
  })
  const dispose = render(
    () => (
      <>
        <Show when={outsideEnabled()}>
          <OutsideLive />
          <OutsidePrefs />
        </Show>
        <ReceiptCard
          id="r1"
          call={{
            name: "config_apply",
            toolCallId: "tool",
            status: "completed",
            input: { target: { kind: "agent", id: "builtin:narrator" } },
          }}
        />
        <OpenDraft id="d1" />
      </>
    ),
    document.getElementById("root")!,
  )
  await quiet()
  const button = (label: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('button,[role="radio"]')).find(
      (e) => e.textContent === label,
    )
  loadHost()
  await quiet()
  check(
    !streams && !focus.length && !button(t("outside.scope.workspace")),
    "no MCP means no stream, focus or permissions",
  )
  listenerChanged({ available: true, enabled: true, listening: true })
  await until(() => focus.length && button(t("outside.scope.workspace")))
  check(focus[0]?.page === "home", "publishes initial focus")
  registry.update(tabs, (state) => ({
    ...state,
    list: state.list.map((tab) => ({ ...tab, page: "settings" as const })),
  }))
  check(await until(() => focus.at(-1)?.page === "settings"), "publishes changes of focus")
  button(t("outside.scope.workspace"))!.click()
  check(await until(() => scope === "workspace"), "scope change reaches the host")
  push({ kind: "changed", changes: [{ kind: "agent", id: "builtin:narrator" }] })
  check(await until(() => refreshes === 1), "a live change to a role reads the roles again")
  const ask = (id: string) =>
    push({
      kind: "ask",
      ask: {
        id,
        title: "test",
        client: "client",
        op: "config.apply",
        because: "mutatesAsset",
        input: {
          target: { kind: "agent", id: "builtin:narrator" },
          revision: "a".repeat(64),
          summary: id,
          changes: [{ path: "/effort", from: "low", to: "high" }],
        },
      },
    })
  ask("first")
  ask("second")
  check(await until(() => button(t("outside.deny"))), "first approval appears")
  button(t("outside.deny"))!.click()
  check(await until(() => document.querySelector(".plan")?.textContent?.includes("second")), "second approval appears")
  button(t("outside.approve"))!.click()
  check(await until(() => answers.length === 2), "both answers reach host")
  check(
    JSON.stringify(answers) ===
      JSON.stringify([
        { id: "first", approved: false },
        { id: "second", approved: true },
      ]),
    "approval ids cannot cross",
  )
  ask("withdrawn")
  push({ kind: "settled", id: "withdrawn" })
  await quiet()
  check(!button(t("outside.approve")) && answers.length === 2, "withdrawal dismisses without answering")
  listenerChanged({ available: true, enabled: false, listening: false })
  check(
    await until(() => cancelled && !button(t("outside.scope.workspace"))),
    "switching off detaches and hides permissions",
  )
  button(t("chat.undo"))!.click()
  check(
    await until(
      () =>
        undos === 1 &&
        refreshes === 2 &&
        !button(t("chat.undo")) &&
        document.querySelector(".chat-receipt")?.textContent?.includes(t("chat.undone")),
    ),
    "undo is single use",
  )
  button(t("chat.openDraft"))!.click()
  check(
    await until(() => opens === 1 && registry.get(page) === "manuscript"),
    "open uses the bound draft id and enters Workshop",
  )
  dispose()
  check(streams === 1, "stays disconnected during local actions")
})
