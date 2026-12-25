// The free chat's reader (#352): the stage of a tab in the chat space. A conversation's line from root to head, each
// turn drawn by chat-turn.tsx (the run in flight from its frames, the same turn after a reload), the line just sent
// drawn as sent until its node lands, a failure or a lost stream said under it; its composer at the foot (Send, or
// Stop while a run goes on); its Run settings in a drawer. A draft is the same page with an empty flow:
// its settings can be chosen, then its first line opens the conversation in one step.
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createEffect, createMemo, createProjection, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { ComposerBox, keepFocus } from "./composer-box.tsx"
import { revisedTurn } from "./revision.ts"
import { Said } from "./said.tsx"
import { flushDesk, openChat, sendFirst } from "./chat-pages.ts"
import { ChatChoiceCard, isChoice } from "./chat-choice-card.tsx"
import { Incident } from "./chat-incident.tsx"
import { chatPlace, CompanionClose, companionLayer, companionOpen } from "./workshop-companion.tsx"
import { SidebarKey } from "./shell.tsx"
import { ChatRunSettings } from "./chat-run-settings.tsx"
import { cancelReviseLine, draftSettings, lines, setDraftSettings, setLine } from "./chat-lines.ts"
import {
  chatRows,
  drawnLine,
  failure,
  held,
  line,
  live,
  liveIndexTurn,
  lost,
  outgoing,
  reattach,
  revision,
  run,
  running,
  siblingsOf,
  stop,
  type Ask,
} from "./chat-state.ts"
import { TurnView } from "./chat-turn.tsx"
import { ChatFault } from "./chat-fault.tsx"
import { isApproval } from "./chat-surfaces.tsx"
import { chatFollow } from "./chat-follow.ts"
import { ChatWaiting } from "./chat-thought-chain.tsx"
import { ChatHistory } from "./chat-trace.tsx"
import { chatIndex } from "./chat-activity.ts"
import { openRename } from "./dialogs.tsx"
import { routing } from "./library.ts"
import { chatName } from "./chat-workspace.tsx"
import { registry } from "./atom.ts"
import { Close, Down, Sliders, Bot, Warning, Write } from "./icons.tsx"
import { activeOf, conversationOf, draftOf, homeDrafts, setHomeDraft, tabs } from "./tab-state.ts"
import { Tip } from "./tooltip.tsx"
import { wide } from "./viewport.ts"
import { t } from "./i18n.ts"

const Composer = (props: { under: (box: HTMLElement) => () => void }) => {
  let area!: HTMLTextAreaElement
  onSettled(() => props.under(area.closest<HTMLElement>(".box")!))
  const strip = read(tabs)
  const going = read(running)
  const typed = read(lines)
  const drafts = read(homeDrafts)
  const settings = read(draftSettings)
  const revised = read(revision)
  const turns = read(line)
  const conversation = read(held)
  const revising = () => {
    const r = revised()
    const h = conversation()
    if (!r || !h) return undefined
    const { name, place } = revisedTurn(h.log, r.node)
    return {
      turn: name,
      locate: () =>
        document
          .getElementById(`chat-node-${turns()[place]?.id}`)
          ?.scrollIntoView({ block: "start", behavior: "instant" }),
      cancel: () => cancelReviseLine(h.id),
    }
  }
  const tab = () => activeOf(strip())
  const on = () => conversationOf(tab())
  const isDraft = () => on() === "draft"
  const assistant = () => settings()[draftOf(tab())]?.mode === "agent"
  // a conversation's unsent line is its own; a draft's is the tab's, the one Home keeps (a line typed there carries in)
  const text = () => {
    const chat = on()
    return chat === "draft" ? (drafts()[draftOf(tab())] ?? "") : typeof chat === "number" ? (typed()[chat] ?? "") : ""
  }
  const setText = (v: string) => {
    const chat = on()
    if (chat === "draft") setHomeDraft(draftOf(tab()), v)
    else if (typeof chat === "number") setLine(chat, v)
  }
  let writing = false // the workshop's unsaved words, on their way to the shelf the assistant reads
  const submit = (): boolean => {
    const v = text()
    if (!v.trim() || registry.get(running) || writing) return false
    const flushed = flushDesk()
    if (!flushed) return send(v)
    const to = on()
    writing = true
    void flushed
      .then((ok) => {
        if (ok && conversationOf(activeOf(registry.get(tabs))) === to) send(v)
      })
      .finally(() => (writing = false))
    return true
  }
  const send = (v: string): boolean => {
    const chat = conversationOf(activeOf(registry.get(tabs)))
    if (chat === "draft") void sendFirst({ text: v })
    else {
      const h = registry.get(held)
      if (!h || chat !== h.id) return false
      const r = registry.get(revision)
      const turn = r && h.log.nodes.get(r.node)
      void run(
        turn
          ? { kind: "edit", node: turn.id, input: { ...turn.input, text: v } }
          : { kind: "send", input: { text: v } },
      )
    }
    return true
  }
  return (
    <ComposerBox
      class="chat-composer"
      text={text()}
      onText={setText}
      label={t("chat.message")}
      placeholder={t("chat.message")}
      ready={!!text().trim()}
      busy={going()}
      submit={submit}
      stop={() => void stop()}
      boxRef={(el) => (area = el)}
      revising={revising()}
      lead={
        <Show when={isDraft() && !going() && draftOf(tab()) === tab().id}>
          <Tip
            class="icon chat-draft-mode"
            label={t(assistant() ? "chat.mode.toPlayground" : "chat.mode.toAgent")}
            aria-label={t("chat.mode.agent")}
            aria-pressed={assistant() ? "true" : "false"}
            onPointerDown={keepFocus}
            onClick={() => setDraftSettings(tab().id, { mode: assistant() ? "playground" : "agent" })}
          >
            <Show when={assistant()} fallback={<Write />}>
              <Bot />
            </Show>
          </Tip>
        </Show>
      }
    />
  )
}

/** What went wrong with the run as this reader followed it: its failure (dismissed), or its stream lost (picked up). */
const Trouble = (props: { analyze?: string }) => {
  const fl = read(failure)
  const gone = read(lost)
  return (
    <>
      <Show when={fl()}>
        {(f) => (
          <div class="error" role="alert">
            <Warning aria-hidden="true" />
            <div class="body">
              <ChatFault fault={f()} analyze={props.analyze} />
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
  const target = () => conversationOf(activeOf(strip()))
  const failed = read(failure)
  const h = read(held)
  const drafts = read(draftSettings)
  const mode = () => {
    if (!ready()) return undefined
    const settings = target() === "draft" ? drafts()[draftOf(activeOf(strip()))] : h()?.settings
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
  const title = () => {
    const id = target()
    if (id === "draft") return t("chat.new")
    const current = row()
    return current ? chatName(current) : t("chat.untitled")
  }
  const scroll = chatFollow()
  const [compared, setCompared] = createSignal<{ chat: StoryId; parent: ChatTurn["parent"] }>()
  const comparing = (turn: ChatTurn) =>
    turn.status !== "pending" && compared()?.chat === h()?.id && compared()?.parent === turn.parent
  const compare = (turn: ChatTurn) => {
    scroll.pause()
    setCompared(comparing(turn) ? undefined : { chat: h()!.id, parent: turn.parent })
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
  const convId = createMemo(() => h()?.id)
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
  const indexedLive = read(liveIndexTurn)
  const index = createMemo(() => {
    const liveSnap = indexedLive()
    return chatIndex(turns().map((n) => (liveSnap && liveSnap.id === n.id ? liveSnap : n)))
  })
  // the conversation's bond to a story's turn, one Incident for as long as it is the one open
  const incident = createMemo(() => (ready() && h()?.grant ? h()!.id : undefined))
  const route = read(routing)
  /** What a failure in the playground can be handed to the assistant with. */
  const asking = () => {
    if (mode() !== "playground") return undefined
    const pair = h()?.settings.model ?? route().default
    return pair ? `${pair.provider} / ${pair.model}` : ""
  }
  const asks = createMemo(() => lv()?.asks ?? emptyAsks, { equals: (a, b) => a === b || (!a.length && !b.length) })
  const approving = () => asks().some(isApproval)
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
  return (
    <>
      <Show when={chatPlace() === "drawer"}>
        <div class="dock-scrim" data-open={companionOpen() ? "" : undefined} aria-hidden="true" />
      </Show>
      <section
        ref={(at) => (el = at)}
        id="chat-page"
        class="chat-page"
        aria-label={t(beside() ? "chat.mode.agent" : "chat.space")}
        tabindex={beside() ? -1 : undefined}
        data-place={chatPlace()}
        data-mode={mode()}
        inert={beside() ? !companionOpen() : activeOf(strip()).page !== "chat"}
      >
        <div class="chat-main">
          <header class="chat-head">
            <Show when={!wide() && !beside()}>
              <SidebarKey />
            </Show>
            <h1 class="title">
              <Show when={row()} fallback={title()}>
                {(item) => (
                  <button
                    class="truncate max-w-full"
                    type="button"
                    aria-label={t("chat.rename")}
                    onClick={() => openRename(item())}
                  >
                    {title()}
                  </button>
                )}
              </Show>
            </h1>
            <div class="chat-head-keys">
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
              <CompanionClose />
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
                      <Said input={{ text: o().line }} eager />
                      <ChatWaiting />
                    </section>
                  )}
                </Show>
                <Trouble analyze={asking()} />
              </Show>
            </main>
          </div>
          <Show when={ready()}>
            <Show when={scroll.away()}>
              <button
                type="button"
                class={{ latest: true, btn: approving(), icon: !approving() }}
                onClick={scroll.jump}
                aria-label={t(approving() ? "chat.pendingAction" : "app.jumpToLatest")}
              >
                <Down />
                <Show when={approving()}>{t("chat.pendingAction")}</Show>
              </button>
            </Show>
            <For each={asks().filter(isChoice)} keyed={(a) => a.ask}>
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
