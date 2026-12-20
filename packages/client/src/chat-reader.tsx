// The free chat's reader (#352): the stage of a tab in the chat space. A conversation's line from root to head, each
// turn drawn by chat-turn.tsx (the run in flight from its frames, the same turn after a reload), the line just sent
// drawn as sent until its node lands, a failure or a lost stream said under it; its composer at the foot (Send, or
// Stop while a run goes on); its Run settings beside it on a wide stage, in a drawer on a narrow one. A draft (nothing
// sent yet) is the same page with an empty, quiet flow: its settings can be chosen, then its first line opens the
// conversation in one step.
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { createEffect, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import { sendFirst } from "./chat-pages.ts"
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
  const h = read(held)
  const going = read(running)
  const typed = read(lines)
  const drafts = read(homeDrafts)
  const tabId = () => activeOf(strip()).id
  // a conversation's unsent line is its own; a draft's is the tab's, the one Home keeps (a line typed there carries in)
  const text = () => {
    const id = h()?.id
    return id !== undefined ? (typed()[id] ?? "") : (drafts()[tabId()] ?? "")
  }
  const setText = (v: string) => {
    const id = registry.get(held)?.id
    if (id !== undefined) setLine(id, v)
    else setHomeDraft(tabId(), v)
  }
  const submit = (): boolean => {
    const v = text()
    if (!v.trim() || registry.get(running)) return false
    if (registry.get(held)) void run({ kind: "send", input: { text: v } })
    else void sendFirst({ text: v })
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
  const h = read(held)
  const lv = read(live)
  const out = read(outgoing)
  const turns = read(line)
  const rows = read(chatRows)
  const going = read(running)
  const [panel, setPanel] = createSignal(wide())
  const title = () => {
    const c = h()
    if (!c) return out() ? out()!.input.text : t("chat.new")
    const row = rows().find((r) => r.id === c.id)
    return row ? chatName(row) : t("chat.untitled")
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
    <div class="chat-page" data-panel={panel() && wide() ? "open" : undefined}>
      <div class="chat-main">
        <header class="chat-head">
          <h1 class="title">{title()}</h1>
          <Tip
            label={t("chat.runSettings")}
            class="icon sm"
            aria-pressed={panel() ? "true" : "false"}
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
          <main class="chat-flow">
            <For each={turns()} keyed={(n) => n.id}>
              {(n) => {
                const mine = () => (liveTurn()?.id === n().id ? liveTurn()! : n())
                return (
                  <TurnView
                    turn={mine()}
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
                    <div class="said">{o().input.text}</div>
                  </div>
                </section>
              )}
            </Show>
            <Trouble />
          </main>
        </div>
        <Composer />
      </div>
      <ChatRunSettings open={panel()} wide={wide()} onClose={() => setPanel(false)} />
    </div>
  )
}
