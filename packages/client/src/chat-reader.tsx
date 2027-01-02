// The free chat's reader (#352): the stage of a tab in the chat space. A conversation's line from root to head, each
// turn drawn by chat-turn.tsx (the run in flight from its frames, the same turn after a reload), the line just sent
// drawn as sent until its node lands, a failure or a lost stream said under it; its composer at the foot (Send, or
// Stop while a run goes on); its Run settings in a drawer. A draft is the same page with an empty flow:
// its settings can be chosen, then its first line opens the conversation in one step.
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createEffect, createMemo, createProjection, createSignal, For, onSettled, Show } from "solid-js"
import { chatText } from "./attachment-wire.ts"
import { read } from "./bridge.ts"
import { ChatComposer } from "./chat-composer.tsx"
import { inputOf } from "./prompt-draft.ts"
import { Said } from "./said.tsx"
import { openChat } from "./chat-pages.ts"
import { ChatChoiceCard } from "./chat-choice-card.tsx"
import { Incident } from "./chat-incident.tsx"
import { chatPlace, CompanionKeys, companionLayer, companionOpen, CompanionResizer } from "./workshop-companion.tsx"
import { SidebarKey } from "./shell.tsx"
import { ChatRunSettings } from "./chat-run-settings.tsx"
import { draftSettings } from "./chat-lines.ts"
import {
  drawnLine,
  failure,
  held,
  line,
  live,
  liveIndexTurn,
  lost,
  outgoing,
  reattach,
  run,
  running,
  siblingsOf,
  type Ask,
} from "./chat-state.ts"
import { chatRows } from "./chat-rows.ts"
import { TurnView } from "./chat-turn.tsx"
import { ChatFault } from "./chat-fault.tsx"
import { chatFollow } from "./chat-follow.ts"
import { ChatWaiting } from "./chat-thought-chain.tsx"
import { ChatHistory } from "./chat-trace.tsx"
import { ensureExternalMcp } from "./external-mcp.ts"
import { chatIndex, EMPTY_INDEX, extendChatIndex, type ChatIndex } from "./chat-activity.ts"
import { openRename } from "./dialogs.tsx"
import { ChatTitle } from "./chat-workspace.tsx"
import { registry } from "./atom.ts"
import { Close, Down, Sliders, Bot, Warning, Write } from "./icons.tsx"
import { ChatAttachmentsKey } from "./session-attachments.tsx"
import { activeOf, conversationOf, draftKeyOf, tabs } from "./tab-state.ts"
import { Tip } from "./tooltip.tsx"
import { wide } from "./viewport.ts"
import { t } from "./i18n.ts"

const Composer = (props: { under: (box: HTMLElement) => () => void }) => {
  let area!: HTMLTextAreaElement
  onSettled(() => props.under(area.closest<HTMLElement>(".box")!))
  return <ChatComposer placeholder={t("chat.message")} boxRef={(el) => (area = el)} />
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
              <ChatFault fault={f()} />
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
  onSettled(() => void ensureExternalMcp()) // the trace names their tools
  const strip = read(tabs)
  const target = () => conversationOf(activeOf(strip()))
  const failed = read(failure)
  const h = read(held)
  const drafts = read(draftSettings)
  const mode = () => {
    if (!ready()) return undefined
    const settings = target() === "draft" ? drafts()[draftKeyOf(activeOf(strip()))] : h()?.settings
    return settings?.mode === "agent" ? "agent" : "playground"
  }
  const modeLabel = () => {
    const m = mode()
    return m ? t(m === "agent" ? "chat.mode.agent" : "chat.mode.playground") : ""
  }
  const lv = read(live)
  const out = read(outgoing)
  const turns = read(drawnLine)
  const rows = read(chatRows)
  const going = read(running)
  const ready = () => (target() === "draft" ? h() === null : target() === h()?.id)
  const [panel, setPanel] = createSignal(() => {
    wide() // Dismiss the drawer on a layout change.
    return false
  })
  const row = () => rows().find((r) => r.id === target())
  const scroll = chatFollow()
  const convId = createMemo(() => h()?.id)
  const canAnalyze = createMemo(() => Boolean(h() && !h()!.grant))
  const [compared, setCompared] = createSignal<{ chat: StoryId; parent: ChatTurn["parent"] }>()
  const comparing = (turn: ChatTurn) => {
    if (turn.status === "pending") return false
    const c = compared()
    return c !== undefined && c.parent === turn.parent && c.chat === convId()
  }
  const compare = (turn: ChatTurn) => {
    scroll.pause()
    setCompared(comparing(turn) ? undefined : { chat: convId()!, parent: turn.parent })
  }
  const retryCompare = async () => {
    const chat = registry.get(held)?.id
    const before = registry.get(line).at(-1)
    if (!chat || !before || registry.get(running)) return
    setPanel(false)
    setCompared(undefined)
    scroll.follow()
    await run({ kind: "retry", node: before.id })
    const after = registry.get(line).at(-1)
    if (
      registry.get(held)?.id === chat &&
      after &&
      after.id !== before.id &&
      after.parent === before.parent &&
      after.status !== "failed" &&
      after.status !== "pending"
    ) {
      scroll.pause()
      setCompared({ chat, parent: after.parent })
    }
  }
  const emptyAsks: readonly Ask[] = []
  const isAgent = createMemo(() => h()?.settings.mode === "agent")
  const liveTurn = () => lv()?.view.turn ?? null
  const liveId = createMemo(() => liveTurn()?.id)
  let prevLiveId: NodeId | undefined
  const liveByNode = createProjection<Record<number, boolean>>((draft) => {
    const next = liveId()
    if (prevLiveId !== undefined && prevLiveId !== next) delete draft[prevLiveId]
    if (next !== undefined) draft[next] = true
    prevLiveId = next
  }, {})
  const isLive = (id: NodeId) => Boolean(liveByNode[id])
  const committedTurns = createMemo(
    () => {
      const activeId = liveId()
      return turns().filter((n) => n.id !== activeId && n.status !== "pending")
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  let prevCommitted: readonly ChatTurn[] = []
  let prevBase: ChatIndex = EMPTY_INDEX
  const baseIndex = createMemo(() => {
    const next = committedTurns()
    const nextBase =
      next.length === prevCommitted.length + 1 && prevCommitted.every((t, i) => next[i] === t)
        ? extendChatIndex(prevBase, next[next.length - 1])
        : chatIndex(next)
    prevCommitted = next
    prevBase = nextBase
    return nextBase
  })
  const indexedLive = read(liveIndexTurn)
  const index = createMemo(() => extendChatIndex(baseIndex(), indexedLive()))
  // the conversation's bond to a failed turn, one Incident for as long as it is the one open
  const incident = createMemo(() => (ready() && h()?.grant ? h()!.id : undefined))
  const asks = createMemo(() => lv()?.asks ?? emptyAsks, { equals: (a, b) => a === b || (!a.length && !b.length) })
  createEffect(
    () => h()?.id,
    () => scroll.follow(),
  )
  createEffect(out, (sent) => {
    if (sent === null) return
    if (sent.revising) setCompared(undefined)
    scroll.follow()
  })
  let el: HTMLElement | undefined
  companionLayer(() => el)
  const beside = () => chatPlace() !== "stage"
  const closed = () => (beside() ? !companionOpen() : activeOf(strip()).page !== "chat")
  return (
    <>
      <Show when={chatPlace() === "drawer"}>
        <div class="dock-scrim" data-open={companionOpen() ? "" : undefined} aria-hidden="true" />
      </Show>
      <CompanionResizer />
      <section
        ref={(at) => (el = at)}
        id="chat-page"
        class="chat-page"
        aria-label={t(beside() ? "chat.mode.agent" : "chat.space")}
        tabindex={beside() ? -1 : undefined}
        data-place={chatPlace()}
        data-mode={mode()}
        data-closed={closed() ? "" : undefined}
        inert={closed()}
      >
        <div class="chat-main">
          <header class="chat-head">
            <Show when={!wide() && !beside()}>
              <SidebarKey />
            </Show>
            <h1 class="title">
              {/* no row: a draft, or one just opened and not listed yet */}
              <Show when={row()} fallback={t("chat.new")}>
                {(item) => (
                  <button
                    class="truncate max-w-full"
                    type="button"
                    aria-label={t("chat.rename")}
                    onClick={() => openRename(item())}
                  >
                    <ChatTitle row={item()} />
                  </button>
                )}
              </Show>
            </h1>
            <div class="chat-head-keys">
              <ChatAttachmentsKey />
              <Show when={mode()}>
                {(m) => (
                  <span class="chat-mode-badge" data-mode={m()} role="img" aria-label={modeLabel()}>
                    <Show when={m() === "agent"} fallback={<Write trigger="none" aria-hidden="true" />}>
                      <Bot trigger="none" aria-hidden="true" />
                    </Show>
                  </span>
                )}
              </Show>
              <Tip
                label={t("chat.runSettings")}
                class="icon sm chat-settings-key"
                disabled={!ready()}
                aria-haspopup="dialog"
                aria-expanded={panel() ? "true" : "false"}
                onClick={() => setPanel(!panel())}
              >
                <Sliders aria-hidden="true" />
              </Tip>
              <CompanionKeys />
            </div>
          </header>
          <Show when={incident()} keyed>
            <Show when={h()?.grant}>{(grant) => <Incident grant={grant()} />}</Show>
          </Show>
          <div class="scroll" {...scroll.events}>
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
                <ChatHistory value={index}>
                  <For each={turns()} keyed={(n) => `${convId()}/${n.id}`}>
                    {(n) => {
                      const liveNow = () => isLive(n().id)
                      const mine = () => (liveNow() ? liveTurn()! : n())
                      const versions = createMemo(
                        () => {
                          const turn = n()
                          const sibs = siblingsOf(turn.parent)
                          return sibs.length ? sibs.filter((s) => s.status !== "pending" || s.id === turn.id) : [turn]
                        },
                        { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
                      )
                      return (
                        <TurnView
                          turn={mine()}
                          comparing={comparing(n())}
                          toggleCompare={() => compare(n())}
                          onExpand={scroll.pause}
                          follow={() => {
                            setCompared(undefined)
                            scroll.follow()
                          }}
                          conv={convId()!}
                          agent={isAgent()}
                          canAnalyze={canAnalyze()}
                          versions={versions()}
                          live={liveNow()}
                          busy={going()}
                          asks={liveNow() ? asks() : emptyAsks}
                        />
                      )
                    }}
                  </For>
                </ChatHistory>
                <Show when={out()}>
                  {(o) => (
                    <section class="chat-turn outgoing">
                      <Said input={inputOf(o().line)} eager load={chatText} />
                      <ChatWaiting />
                    </section>
                  )}
                </Show>
                <Trouble />
              </Show>
            </main>
          </div>
          <Show when={ready()}>
            <Show when={scroll.away()}>
              <button type="button" class="latest icon" onClick={scroll.jump} aria-label={t("app.jumpToLatest")}>
                <Down />
              </button>
            </Show>
            <For each={asks()} keyed={(a) => a.ask}>
              {(a) => <ChatChoiceCard ask={a()} under={scroll.under} />}
            </For>
            <Composer under={scroll.under} />
          </Show>
        </div>
        <Show when={ready()}>
          <ChatRunSettings
            retry={turns().length && !going() ? retryCompare : undefined}
            open={panel()}
            onClose={() => setPanel(false)}
          />
        </Show>
      </section>
    </>
  )
}
