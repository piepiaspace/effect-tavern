// The free-chat space (#352), the sidebar's third space beside the shelf and a card's workspace (side.tsx): every
// conversation, the starred first then the most recently touched; a search over the titles here and over the turns on
// the server after a pause in the typing (a hit shows its line under the row, as the workspace's stories do); a row's
// star, rename and delete; a selection to clear many at once; and "+ New chat" at the foot, which puts the stage on a
// clean draft and keeps the sidebar here. Its entry stands at the top of the shelf, always (with no conversation yet
// too), outside the card search and its #tags: a dot while a conversation runs, else how many there are.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, latest, onCleanup, Show } from "solid-js"
import { read } from "./bridge.ts"
import { deleteChats, newChat, openChat, toChats } from "./chat-pages.ts"
import { change, draftSettings, chatRows } from "./chat-state.ts"
import { searchChats, type ChatRow } from "./chat-wire.ts"
import { ask, Name, SearchField } from "./controls.tsx"
import { hats, nameTable, providers, routing } from "./library.ts"
import { pairLabel, hatLabel } from "./connections.ts"
import { Chats, Check, Edit, Plus, Star, StarFill, Trash } from "./icons.tsx"
import { Mark } from "./mark.tsx"
import { arranged, kindLabel, matches, preview, turnLabel, type Hit } from "./stories.ts"
import { activeOf, page, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"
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
  const [selecting, setSelecting] = createSignal(false)
  const [picked, setPicked] = createSignal<ReadonlySet<StoryId>>(new Set())
  const [renaming, setRenaming] = createSignal<StoryId | null>(null)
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
  const flip = (id: StoryId) =>
    setPicked((s) => {
      const next = new Set<StoryId>(s)
      if (!next.delete(id)) next.add(id)
      return next
    })
  const endSelect = () => {
    setSelecting(false)
    setPicked(new Set<StoryId>())
  }
  const failed = () => notify.error(t("chat.changeFailed"))
  const drop = (ids: readonly StoryId[]) => void deleteChats(ids).then(endSelect).catch(failed)
  const askDrop = (ids: readonly StoryId[]) => ask(t("chat.deleteAsk", { n: ids.length }), () => drop(ids))
  const pick = (r: ChatRow) => (selecting() ? flip(r.id) : void props.leaveFor(() => openChat(r.id)))
  return (
    <section
      class={{ "pane chat-space": true, selecting: selecting() }}
      aria-label={t("chat.space")}
      hidden={props.hidden}
      inert={props.inert}
    >
      <div class="chat-space-head">
        <h1>{t("chat.space")}</h1>
        <Show when={rows().length}>
          <button
            type="button"
            class="btn sm ghost"
            aria-pressed={selecting() ? "true" : "false"}
            onClick={() => (selecting() ? endSelect() : setSelecting(true))}
          >
            {selecting() ? t("common.done") : t("chat.select")}
          </button>
        </Show>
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
        <Show when={draft() && !selecting() && !q()}>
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
            const checked = () => picked().has(r().id)
            return (
              <li data-checked={checked() ? "" : undefined}>
                <Show
                  when={renaming() !== r().id}
                  fallback={
                    <Name
                      value={r().title ?? ""}
                      label={t("chat.rename")}
                      allowEmpty
                      inputRef={(el) => queueMicrotask(() => el.select())}
                      onCommit={(v) => {
                        setRenaming(null)
                        const title = v.trim() || null
                        if (title !== r().title) void change(r().id, { title }).catch(failed)
                      }}
                    />
                  }
                >
                  <button
                    type="button"
                    class="story-row"
                    aria-current={!selecting() && latest(pg) === "chat" && on() === r().id ? "true" : undefined}
                    aria-pressed={selecting() ? (checked() ? "true" : "false") : undefined}
                    onClick={() => pick(r())}
                  >
                    <span class="line">
                      <Show when={selecting()}>
                        <span class="tickbox" aria-hidden="true">
                          <Check />
                        </span>
                      </Show>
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
                  <Show when={!selecting()}>
                    <span class="acts">
                      <button
                        type="button"
                        class="icon sm"
                        aria-label={`${r().starred ? t("chat.unstar") : t("chat.star")} · ${chatName(r())}`}
                        aria-pressed={r().starred ? "true" : "false"}
                        onClick={() => void change(r().id, { starred: !r().starred }).catch(failed)}
                      >
                        <Show when={r().starred} fallback={<Star aria-hidden="true" />}>
                          <StarFill aria-hidden="true" />
                        </Show>
                      </button>
                      <button
                        type="button"
                        class="icon sm"
                        aria-label={`${t("chat.rename")} · ${chatName(r())}`}
                        onClick={() => setRenaming(r().id)}
                      >
                        <Edit aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        class="icon sm"
                        aria-label={`${t("chat.delete")} · ${chatName(r())}`}
                        onClick={() => askDrop([r().id])}
                      >
                        <Trash aria-hidden="true" />
                      </button>
                    </span>
                  </Show>
                </Show>
              </li>
            )
          }}
        </For>
        <Show when={rows().length && !shown().length}>
          <li class="none">{t("chat.noMatch")}</li>
        </Show>
      </ul>
      <Show
        when={selecting()}
        fallback={
          <Show when={!draft()}>
            <button type="button" class="new-story" onClick={() => void props.leaveFor(newChat)}>
              <Plus aria-hidden="true" />
              <span>{t("chat.new")}</span>
            </button>
          </Show>
        }
      >
        <div class="chat-select-foot">
          <button
            type="button"
            class="btn sm ghost"
            onClick={() =>
              setPicked(picked().size === shown().length ? new Set<StoryId>() : new Set(shown().map((r) => r.id)))
            }
          >
            {picked().size === shown().length ? t("chat.selectNone") : t("chat.selectAll")}
          </button>
          <button
            type="button"
            class="btn sm primary danger"
            disabled={!picked().size}
            onClick={() => askDrop([...picked()])}
          >
            {t("chat.deleteN", { n: picked().size })}
          </button>
        </div>
      </Show>
    </section>
  )
}
