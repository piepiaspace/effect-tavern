// The free chat sidebar switches conversations. All management belongs to the same sheet as a card's stories.
import { createMemo, createSignal, For, latest, onCleanup, Show } from "solid-js"
import { read } from "./bridge.ts"
import { newChat, openChat, toChats } from "./chat-pages.ts"
import { draftSettings, chatRows } from "./chat-state.ts"
import { searchChats, type ChatRow } from "./chat-wire.ts"
import { SearchField } from "./controls.tsx"
import { hats, nameTable, providers, routing } from "./library.ts"
import { pairLabel, hatLabel } from "./connections.ts"
import { Chats, Plus } from "./icons.tsx"
import { Mark } from "./mark.tsx"
import { arranged, kindLabel, matches, preview, turnLabel, type Hit } from "./stories.ts"
import { activeOf, page, tabs } from "./tab-state.ts"
import { t } from "./i18n.ts"

/** What a conversation is called in a list: its title, else its last line, else that it has none yet. */
export const chatName = (r: Pick<ChatRow, "title" | "last">): string => r.title ?? preview(r) ?? t("chat.untitled")

export const ChatEntry = (props: { onPick: (go: () => unknown) => void }) => {
  const rows = read(chatRows)
  const space = read(tabs)
  return (
    <button
      type="button"
      class="chat-entry tile"
      aria-current={activeOf(space()).chat !== null ? "true" : undefined}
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
  const rows = read(chatRows)
  const strip = read(tabs)
  const pg = read(page)
  const drafts = read(draftSettings),
    ps = read(providers),
    route = read(routing),
    names = read(nameTable),
    templates = read(hats)
  const summary = () => {
    const d = drafts()[activeOf(strip()).id]
    return [
      pairLabel(ps(), d?.model ?? route().default ?? undefined, names().names) ?? t("settings.unset"),
      hatLabel(templates(), d?.hat),
    ]
      .filter(Boolean)
      .join(" · ")
  }
  const draft = () => pg() === "chat" && on() === "draft"
  const on = () => activeOf(strip()).chat
  const [q, setQ] = createSignal("")
  const [hits, setHits] = createSignal<ReadonlyMap<number, Hit>>(new Map())
  let timer: ReturnType<typeof setTimeout> | undefined
  let seq = 0
  onCleanup(() => {
    clearTimeout(timer)
    seq++
  })
  const search = (text: string) => {
    setQ(text)
    setHits(new Map())
    clearTimeout(timer)
    const n = ++seq
    const words = text.trim()
    if (!words) return
    timer = setTimeout(() => {
      void searchChats(words)
        .then((found) => n === seq && setHits(new Map(found.map((h) => [h.id, h]))))
        .catch(() => {})
    }, 200)
  }
  const shown = createMemo(() => arranged(rows()).filter((r) => matches(r, q(), hits())))
  return (
    <section class="pane chat-space" aria-label={t("chat.space")} hidden={props.hidden} inert={props.inert}>
      <div class="chat-space-head">
        <h1>{t("chat.space")}</h1>
      </div>
      <Show when={rows().length}>
        <SearchField
          class="input-box sm"
          value={q()}
          placeholder={t("chat.search")}
          label={t("chat.search")}
          onInput={search}
        />
      </Show>
      <ul class="story-list chat-list scroller">
        <Show when={draft() && !q()}>
          <li>
            <div class="story-row" aria-current="true">
              <span class="line">
                <span class="name">{t("common.draft")}</span>
              </span>
              <span class="chat-draft-label">{summary()}</span>
            </div>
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
                  aria-current={latest(pg) === "chat" && on() === r().id ? "true" : undefined}
                  onClick={() => {
                    const id = r().id
                    void props.leaveFor(() => openChat(id))
                  }}
                >
                  <span class="line">
                    <span class={{ name: true, unnamed: r().title === null }}>
                      <Mark text={chatName(r())} q={q()} />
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
      <button
        type="button"
        class="new-story"
        aria-current={draft() ? "page" : undefined}
        onClick={() => void props.leaveFor(newChat)}
      >
        <Plus aria-hidden="true" />
        <span>{t("chat.new")}</span>
      </button>
    </section>
  )
}
