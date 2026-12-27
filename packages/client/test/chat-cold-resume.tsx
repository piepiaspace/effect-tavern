// Cold-start suspended chat browser fixture: mounts <ChatPage /> against a cold-restarted SQLite conversation
// with [A(completed), B(awaiting_input), C(called)], verifying ApprovalCard renders visibly on screen, has a unique
// accessible name, has no instructional placeholder, passes corner checks, resumes B -> C via resume?answers=1,
// and cleanly unlocks when Stop is clicked while suspended.
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { openChat } from "../src/chat-pages.ts"
import { ChatPage } from "../src/chat-reader.tsx"
import { held, live, running } from "../src/chat-state.ts"
import { listChats } from "../src/chat-wire.ts"
import { Shell } from "../src/shell.tsx"
import { page } from "../src/tab-state.ts"
import { strayCorners } from "./corners.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check }) => {
  const pg = read(page)
  const dispose = render(
    () => (
      <Shell>
        <Show when={pg() === "chat"}>
          <ChatPage />
        </Show>
      </Shell>
    ),
    document.getElementById("root")!,
  )
  await quiet()

  const rows = await listChats()
  check(rows.length === 1, `expected 1 seeded suspended chat, got ${rows.length}`)
  const id = rows[0].id
  await openChat(id)

  const askCard = () => document.querySelector<HTMLElement>(".chat-ask")
  check(await until(() => askCard() !== null), "cold-resumed ApprovalCard must mount visibly in <ChatPage />")
  await quiet()

  const input = askCard()!.querySelector<HTMLInputElement>(".deny-feedback")!
  check(input !== null, "ApprovalCard feedback input must exist")
  check(!input.getAttribute("placeholder"), "ApprovalCard feedback input must have no instructional placeholder")
  const labelB = input.getAttribute("aria-label") ?? ""
  check(labelB.includes("slot-b"), `ApprovalCard input must carry unique accessible name, got: ${labelB}`)
  check(registry.get(live)?.view.turn?.id === 0, "resumableLive must bind view.turn to the suspended node")

  const corners = strayCorners(askCard()!)
  check(corners.length === 0, `ApprovalCard nested corners must obey ruler: ${corners.join("; ")}`)

  // Approve B -> resumes via POST /api/chats/:id/resume?answers=1 and immediately displays ApprovalCard for C!
  const approveBtn = askCard()!.querySelector<HTMLButtonElement>("button.primary")!
  approveBtn.click()
  check(
    await until(() =>
      (askCard()?.querySelector<HTMLInputElement>(".deny-feedback")?.getAttribute("aria-label") ?? "").includes(
        "slot-c",
      ),
    ),
    "approving B over cold resume must immediately bring up C's ApprovalCard",
  )
  await quiet()

  // Click Stop while suspended on C -> settles node to stopped, removes ApprovalCard, unlocks composer!
  const stopBtn = document.querySelector<HTMLButtonElement>(
    ".chat-composer button.stop, .composer button[aria-label*='Stop'], .composer button.send",
  )
  check(stopBtn !== null, "Stop button must be present while suspended")
  stopBtn!.click()
  check(
    await until(
      () =>
        !registry.get(running) &&
        askCard() === null &&
        registry.get(held)?.log.nodes.get(NodeId.make(0))?.status === "stopped",
    ),
    "Stop on suspended turn must settle node to stopped and unlock UI",
  )

  dispose()
})
