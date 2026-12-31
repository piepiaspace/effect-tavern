import { turnSearch } from "./turn-search.ts"
// The free chat sidebar switches conversations. All management belongs to the same sheet as a card's stories.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, latest, Show } from "solid-js"
import { sameItems } from "./atom.ts"
import { read } from "./bridge.ts"
import { newChat, openChat, toChats } from "./chat-pages.ts"
import { chatRows, naming } from "./chat-rows.ts"
import { searchChats, type ChatRow } from "./chat-wire.ts"
import { SearchField } from "./controls.tsx"
import { Chats, Plus } from "./icons.tsx"
import { Mark } from "./mark.tsx"
import { arranged, called, kindLabel, matches, turnLabel, type Hit } from "./stories.ts"
import { activeOf, focus, page, type Tab, tabs } from "./tab-state.ts"
import { t } from "./i18n.ts"
import { Tip } from "./tooltip.tsx"

/** What a conversation is called (stories.ts `called`), else that it has no name yet. Its first turn running, or its
 *  title on the way after it, it is a new one: its first line never stands in for a name about to come. */
export const chatName = (r: Pick<ChatRow, "id" | "title" | "first" | "turns" | "busy">): string =>
  r.title === null && r.turns <= 1 && (r.busy || naming().has(r.id)) ? t("chat.new") : (called(r) ?? t("chat.untitled"))

/** A conversation's name as it is drawn: breathing while a model names it, the new one settling in. */
export const ChatTitle = (props: { row: ChatRow; q?: string }) => {
  const on = read(naming)
  return (
    <span class="chat-name" data-naming={on().has(props.row.id) ? "" : undefined}>
      <Mark text={chatName(props.row)} q={props.q ?? ""} />
    </span>
  )
}

/** An analysis never started: a conversation bound to a failed turn with nothing asked in it is not one to come back
 *  to (its turn's own key opens it again). The one being read stays, and the manager lists them all. */
const unvoiced = (r: ChatRow) => !!r.incident && r.turns === 0 && !r.busy

export const ChatEntry = (props: { onPick: (go: () => unknown) => void }) => {
  const all = read(chatRows)
  const rows = createMemo(() => all().filter((r) => !unvoiced(r)), { equals: sameItems })
  const space = read(focus)
  return (
    <button
      type="button"
      class="chat-entry tile"
      aria-current={space().kind === "chat" ? "true" : undefined}
      onClick={() => props.onPick(toChats)}
    >
      <Chats aria-hidden="true" />
      <span class="title">{t("chat.space")}</span>
      <Show
        when={rows().some((r) => r.busy)}
        fallback={
          <Show when={rows().length}>
            <span class="count">{rows().length}</span>
          </Show>
        }
      >
        <i class="busy-dot" role="status" aria-label={t("chat.busy")} />
      </Show>
    </button>
  )
}

export const ChatSpace = (props: {
  hidden: boolean
  inert: boolean
  leaveFor: (go: () => unknown) => Promise<void>
}) => {
  const strip = read(tabs)
  const pg = read(page)
  const on = () => activeOf(strip()).chat
  return (
    <section class="pane chat-space" aria-label={t("chat.space")} hidden={props.hidden} inert={props.inert}>
      <div class="chat-space-head">
        <h2>{t("chat.space")}</h2>
      </div>
      <ChatList
        on={on()}
        shown={latest(pg) === "chat"}
        onPick={(id) => void props.leaveFor(() => openChat(id))}
        onNew={() => void props.leaveFor(newChat)}
      />
    </section>
  )
}

/** The conversations, searched and picked from, and a new one: in the sidebar, and beside the workshop
 *  (workshop-companion.tsx). */
export const ChatList = (props: {
  /** The conversation the place is on. */
  on: Tab["chat"]
  /** It is the one on screen. */
  shown: boolean
  /** In a popover: a new one is a key beside the search, whose Escape clears it first and then is the popover's. */
  compact?: boolean
  onPick: (id: StoryId) => void
  onNew: () => void
}) => {
  const all = read(chatRows)
  const rows = createMemo(() => all().filter((r) => !unvoiced(r) || r.id === props.on), { equals: sameItems })
  const [q, setQ] = createSignal("")
  const [hits, setHits] = createSignal<ReadonlyMap<number, Hit>>(new Map())
  const turns = turnSearch()
  const search = (text: string) => {
    setQ(text)
    setHits(new Map())
    turns.run(text, searchChats, setHits)
  }
  const shown = createMemo(() => arranged(rows()).filter((r) => matches(r, q(), hits())), { equals: sameItems })
  return (
    <>
      <div class="chat-list-head">
        <Show when={rows().length}>
          <SearchField
            class="input-box sm"
            value={q()}
            placeholder={t("chat.search")}
            label={t("chat.search")}
            layered={props.compact}
            onInput={search}
          />
        </Show>
        <Show when={props.compact}>
          <Tip label={t("chat.new")} class="icon sm" onClick={() => props.onNew()}>
            <Plus aria-hidden="true" />
          </Tip>
        </Show>
      </div>
      <nav class="side-nav" aria-label={t("chat.conversations")}>
        <ul class="story-list chat-list scroller">
          <Show when={!rows().length}>
            <li class="shelf-empty chat-empty">
              <span class="chat-bubbles" aria-hidden="true">
                <span />
                <span>
                  <i />
                  <i />
                  <i />
                </span>
              </span>
              <span class="shelf-empty-label">{t("chat.firstLine")}</span>
            </li>
          </Show>
          <For each={shown()} keyed={(r) => r.id}>
            {(r) => {
              const hit = () => hits().get(r().id)
              return (
                <li>
                  <button
                    type="button"
                    class="story-row"
                    aria-current={props.shown && props.on === r().id ? "true" : undefined}
                    onClick={() => props.onPick(r().id)}
                  >
                    <span class="line">
                      <span class={{ name: true, unnamed: r().title === null }}>
                        <ChatTitle row={r()} q={q()} />
                      </span>
                      <Show
                        when={r().busy}
                        fallback={<span class={{ turns: true, zero: r().turns === 0 }}>#{r().turns}</span>}
                      >
                        <i class="busy-dot" role="status" aria-label={t("chat.busy")} />
                      </Show>
                    </span>
                    <Show when={hit()}>
                      {(h) => (
                        <span class="hit">
                          <span class="where">
                            {turnLabel(h())} · {kindLabel(h().kind)}
                          </span>
                          <Mark text={h().text} q={q()} />
                        </span>
                      )}
                    </Show>
                  </button>
                </li>
              )
            }}
          </For>
          <Show when={rows().length && !shown().length}>
            <li class="none">{t("chat.noMatch")}</li>
          </Show>
        </ul>
      </nav>
      <Show when={!props.compact}>
        <button type="button" class="new-story" onClick={() => props.onNew()}>
          <Plus aria-hidden="true" />
          <span>{t("chat.new")}</span>
        </button>
      </Show>
    </>
  )
}
