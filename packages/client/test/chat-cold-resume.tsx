// Cold-start suspended chat browser fixture: mounts <ChatPage /> against a cold-restarted SQLite conversation
// with [A(completed), B(awaiting_input), C(called)], verifying ChatChoiceCard renders visibly on screen,
// passes corner checks, resumes B -> C via resume?answers=1, and cleanly unlocks when Stop is clicked while suspended.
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

  const choiceCard = () => document.querySelector<HTMLElement>(".chat-choice")
  check(await until(() => choiceCard() !== null), "cold-resumed ChatChoiceCard must mount visibly in <ChatPage />")
  await quiet()

  check(
    choiceCard()!.querySelector(".question")?.textContent === "Choose step B?",
    `ChatChoiceCard must show step B's question, got: ${choiceCard()!.querySelector(".question")?.textContent}`,
  )
  check(registry.get(live)?.view.turn?.id === 0, "resumableLive must bind view.turn to the suspended node")

  const corners = strayCorners(choiceCard()!)
  check(corners.length === 0, `ChatChoiceCard nested corners must obey ruler: ${corners.join("; ")}`)

  // Answer B -> resumes via POST /api/chats/:id/resume?answers=1 and immediately displays ChatChoiceCard for C!
  choiceCard()!.querySelector<HTMLElement>(".option")!.click()
  await quiet()
  choiceCard()!.querySelector<HTMLButtonElement>("button.primary")!.click()
  check(
    await until(() => choiceCard()?.querySelector(".question")?.textContent === "Choose step C?"),
    "answering B over cold resume must immediately bring up C's ChatChoiceCard",
  )
  await quiet()

  // Click Stop while suspended on C -> settles node to stopped, removes ChatChoiceCard, unlocks composer!
  const stopBtn = document.querySelector<HTMLButtonElement>(
    ".chat-composer button.stop, .composer button[aria-label*='Stop'], .composer button.send",
  )
  check(stopBtn !== null, "Stop button must be present while suspended")
  stopBtn!.click()
  check(
    await until(
      () =>
        !registry.get(running) &&
        choiceCard() === null &&
        registry.get(held)?.log.nodes.get(NodeId.make(0))?.status === "stopped",
    ),
    "Stop on suspended turn must settle node to stopped and unlock UI",
  )

  dispose()
})
