// The free chat's reader (#352): the stage of a tab in the chat space. A conversation's line from root to head, each
// turn drawn by chat-turn.tsx (the run in flight from its frames, the same turn after a reload), the line just sent
// drawn as sent until its node lands, a failure or a lost stream said under it; its composer at the foot (Send, or
// Stop while a run goes on); its Run settings in a drawer. A draft is the same page with an empty flow:
// its settings can be chosen, then its first line opens the conversation in one step.
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { createEffect, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import { openChat, sendFirst } from "./chat-pages.ts"
import { SidebarKey } from "./shell.tsx"
import { ChatRunSettings } from "./chat-run-settings.tsx"
import {
  chatRows,
  failure,
  held,
  line,
  lines,
  live,
  lost,
  outgoing,
  reattach,
  run,
  running,
  setLine,
  stop,
} from "./chat-state.ts"
import { TurnView } from "./chat-turn.tsx"
import { chatFailure } from "./chat-view.ts"
import { chatName } from "./chat-workspace.tsx"
import { registry } from "./atom.ts"
import { imeController } from "./ime.ts"
import { Close, Send, Sliders, Stop, Warning } from "./icons.tsx"
import { activeOf, homeDrafts, setHomeDraft, tabs } from "./tab-state.ts"
import { Tip } from "./tooltip.tsx"
import { wide } from "./viewport.ts"
import { t } from "./i18n.ts"

const Composer = () => {
  const strip = read(tabs)
  const going = read(running)
  const typed = read(lines)
  const drafts = read(homeDrafts)
  const tab = () => activeOf(strip())
  // a conversation's unsent line is its own; a draft's is the tab's, the one Home keeps (a line typed there carries in)
  const text = () => {
    const { id, chat } = tab()
    return chat === "draft" ? (drafts()[id] ?? "") : typeof chat === "number" ? (typed()[chat] ?? "") : ""
  }
  const setText = (v: string) => {
    const { id, chat } = tab()
    if (chat === "draft") setHomeDraft(id, v)
    else if (typeof chat === "number") setLine(chat, v)
  }
  const submit = (): boolean => {
    const v = text()
    if (!v.trim() || registry.get(running)) return false
    const { chat } = activeOf(registry.get(tabs))
    if (chat === "draft") void sendFirst({ text: v })
    else if (chat === registry.get(held)?.id) void run({ kind: "send", input: { text: v } })
    else return false
    return true
  }
  const ime = imeController(submit)
  return (
    <form
      class="composer chat-composer"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <div class="box">
        <div class="row compose-input">
          <textarea
            ref={autosize(text)}
            value={text()}
            placeholder={t("composer.yourLine")}
            aria-label={t("composer.yourLine")}
            enterkeyhint="enter"
            onInput={(e) => setText(e.currentTarget.value)}
            onCompositionStart={ime.compositionStart}
            onCompositionEnd={ime.compositionEnd}
            onKeyDown={(e) => ime.keyDown(e)}
          />
          <Show
            when={going()}
            fallback={
              <Tip label={t("composer.send")} shortcut="mod+enter" type="submit" class="send" disabled={!text().trim()}>
                <Send />
              </Tip>
            }
          >
            <Tip label={t("composer.stop")} class="send" onClick={() => void stop()}>
              <Stop />
            </Tip>
          </Show>
        </div>
      </div>
    </form>
  )
}

/** What went wrong with the run as this reader followed it: its failure (dismissed), or its stream lost (picked up). */
const Trouble = () => {
  const fl = read(failure)
  const gone = read(lost)
  return (
    <>
      <Show when={fl()}>
        {(f) => (
          <div class="error" role="alert">
            <Warning aria-hidden="true" />
            <div class="body">
              <span>{chatFailure(f())}</span>
            </div>
            <button
              type="button"
              class="icon"
              aria-label={t("common.dismiss")}
              onClick={() => registry.set(failure, null)}
            >
              <Close />
            </button>
          </div>
        )}
      </Show>
      <Show when={gone()}>
        <div class="error" role="alert">
          <Warning aria-hidden="true" />
          <div class="body">
            <span>{t("app.connectionLost")}</span>
          </div>
          <button type="button" class="btn sm" onClick={() => void reattach()}>
            {t("common.retry")}
          </button>
        </div>
      </Show>
    </>
  )
}

export const ChatPage = () => {
  const strip = read(tabs)
  const target = () => activeOf(strip()).chat
  const failed = read(failure)
  const h = read(held)
  const lv = read(live)
  const out = read(outgoing)
  const turns = read(line)
  const rows = read(chatRows)
  const going = read(running)
  const ready = () => (target() === "draft" ? h() === null : target() === h()?.id)
  const [panel, setPanel] = createSignal(() => {
    wide() // Dismiss the drawer on a layout change.
    return false
  })
  const title = () => {
    const id = target()
    if (id === "draft") return t("chat.new")
    const row = rows().find((r) => r.id === id)
    return row ? chatName(row) : t("chat.untitled")
  }
  const [compared, setCompared] = createSignal<{ chat: StoryId; node: ChatTurn["id"] }>()
  const retryCompare = async () => {
    const chat = registry.get(held)?.id
    const before = registry.get(line).at(-1)
    if (!chat || !before || registry.get(running)) return
    setPanel(false)
    await run({ kind: "retry", node: before.id })
    const after = registry.get(line).at(-1)
    if (
      registry.get(held)?.id === chat &&
      after &&
      after.id !== before.id &&
      after.parent === before.parent &&
      after.status !== "failed" &&
      after.status !== "pending"
    )
      setCompared({ chat, node: after.id })
  }
  const liveTurn = () => lv()?.view.turn ?? null
  const versions = (n: ChatTurn): readonly ChatTurn[] => {
    const c = h()
    return c ? L.children(c.log, n.parent).filter((s) => s.status !== "pending" || s.id === n.id) : [n]
  }
  const asks = () => lv()?.asks ?? []
  let scroller: HTMLDivElement | undefined
  let stick = true
  let conversation: StoryId | undefined
  // The fold replaces a turn on each frame. Track its identity, without serializing long replies on every token.
  createEffect(
    () => ({ id: h()?.id, turns: turns(), live: lv(), outgoing: out() }),
    ({ id }) => {
      if (conversation !== id) stick = true
      conversation = id
      if (stick && scroller) scroller.scrollTop = scroller.scrollHeight
    },
  )
  return (
    <div class="chat-page">
      <div class="chat-main">
        <header class="chat-head">
          <Show when={!wide()}>
            <SidebarKey />
          </Show>
          <h1 class="title">{title()}</h1>
          <Tip
            label={t("chat.runSettings")}
            class="icon sm"
            disabled={!ready()}
            aria-haspopup="dialog"
            aria-expanded={panel() ? "true" : "false"}
            onClick={() => setPanel(!panel())}
          >
            <Sliders />
          </Tip>
        </header>
        <div
          class="scroll"
          ref={(el) => (scroller = el)}
          onScroll={(e) => {
            const el = e.currentTarget
            stick = el.scrollHeight - el.scrollTop - el.clientHeight < 64
          }}
        >
          <main class="chat-flow" aria-busy={!ready() && !failed() ? "true" : undefined}>
            <Show
              when={ready()}
              fallback={
                <Show when={failed()}>
                  <div class="error" role="alert">
                    <span class="body">{t("common.loadFailed")}</span>
                    <button
                      type="button"
                      class="btn sm"
                      onClick={() => {
                        const id = target()
                        if (typeof id === "number") void openChat(id)
                      }}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                </Show>
              }
            >
              <For each={turns()} keyed={(n) => n.id}>
                {(n) => {
                  const mine = () => (liveTurn()?.id === n().id ? liveTurn()! : n())
                  return (
                    <TurnView
                      turn={mine()}
                      autoCompare={compared()?.chat === h()?.id && compared()?.node === n().id}
                      conv={h()!.id}
                      versions={versions(n())}
                      live={liveTurn()?.id === n().id}
                      busy={going()}
                      asks={asks()}
                    />
                  )
                }}
              </For>
              <Show when={out()}>
                {(o) => (
                  <section class="chat-turn outgoing">
                    <div class="spoke">
                      <div class="said">{o()}</div>
                    </div>
                  </section>
                )}
              </Show>
              <Trouble />
            </Show>
          </main>
        </div>
        <Show when={ready()}>
          <Composer />
        </Show>
      </div>
      <Show when={ready()}>
        <ChatRunSettings
          retry={turns().length && !going() ? retryCompare : undefined}
          open={panel()}
          onClose={() => setPanel(false)}
        />
      </Show>
    </div>
  )
}
