// One archive for a card’s stories or free chats. The two share selection, search, favorites and actions.
import { createMemo, createSignal, For, Show } from "solid-js"
import { Segment } from "./controls.tsx"
import { read } from "./bridge.ts"
import type { DialogHandle } from "./controls.tsx"
import { Check, Clue, Edit, Export, Star, StarFill, Trash } from "./icons.tsx"
import { Sheet } from "./sheet.tsx"
import { ago, kindLabel, matches, pieces, preview, ranked, turnLabel, type Hit } from "./stories.ts"
import { activeOf, tabs, focusCard } from "./tab-state.ts"
import { stories } from "./library.ts"
import { change, chatRows } from "./chat-state.ts"
import { searchChats } from "./chat-wire.ts"
import { chatName } from "./chat-workspace.tsx"
import type { ChatRow, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { working } from "./turn-state.ts"
import { searchStories, starStory } from "./wire.ts"
import { pendingTable } from "./pending.ts"
import { notify } from "./toast.tsx"
import { t } from "./i18n.ts"

const ACT_ICON = [
  "icon",
  "size-6",
  "text-ink-3",
  "hover:enabled:text-ink",
  "[@media(hover:none),(pointer:coarse)]:size-8",
  "[&_svg]:size-[14px]",
  "[@media(hover:none),(pointer:coarse)]:[&_svg]:size-4",
] as const

/** `text` with every `q` in a `<mark>`. */
const Mark = (props: { text: string; q: string }) => (
  <For each={pieces(props.text, props.q)} keyed={false}>
    {(p) => (
      <Show when={p().hit} fallback={p().text}>
        <mark class="px-half rounded-sm bg-warn-soft text-ink font-semibold">{p().text}</mark>
      </Show>
    )}
  </For>
)

type Row = StoryRow | ChatRow
export const Manager = (props: {
  chats: boolean
  /** The sheet's handle, kept by the opener. */
  controller: DialogHandle
  onOpen: (s: Row) => void
  onRename: (s: Row) => void
  onDelete: (rows: readonly Row[]) => void
  onExport: (s: StoryRow) => void
}) => {
  const lib = read(stories)
  const workingNow = read(working)
  const strip = read(tabs)
  const chats = read(chatRows)
  const current = () => (props.chats ? activeOf(strip()).chat : lib()?.current)
  const busy = () => !props.chats && workingNow()
  const title = (s: Row) => (s.kind === "chat" ? chatName(s) : (s.title ?? t("stories.newStory")))
  const at = read(focusCard)
  const rows = (): readonly Row[] => (props.chats ? chats() : (lib()?.stories ?? []).filter((s) => s.card === at()))
  const [q, setQ] = createSignal("")
  const [hits, setHits] = createSignal<ReadonlyMap<number, Hit>>(new Map())
  const [filter, setFilter] = createSignal<"all" | "starred">("all")
  const [picked, setPicked] = createSignal<ReadonlySet<number>>(new Set())
  const [anchor, setAnchor] = createSignal<number | null>(null)
  const stars = pendingTable<boolean>()
  const starred = (s: Row) => stars.shown(String(s.id), s.starred)
  const toggleStar = (s: Row) => {
    const next = !starred(s)
    void stars
      .ask(String(s.id), next, () => (s.kind === "chat" ? change(s.id, { starred: next }) : starStory(s.id, next)))
      .then((ok) => {
        if (!ok) {
          notify.error(t("common.saveFailed"), {
            action: { label: t("common.retry"), onAction: () => toggleStar(s) },
          })
        }
      })
  }
  let search!: HTMLInputElement
  // the search: the title at once, the turns from the server after a pause in the typing; an answer to an older
  // query than the one typed is dropped
  let timer: ReturnType<typeof setTimeout> | undefined
  let seq = 0
  const ask = (text: string) => {
    setQ(text)
    setHits(new Map()) // the last query's hits go with it: a stale one would keep its row and its snippet under the new marks
    clearTimeout(timer)
    const n = ++seq
    const t = text.trim()
    if (!t) return
    const searchRows = props.chats ? searchChats : searchStories
    timer = setTimeout(() => {
      void searchRows(t).then((found) => {
        if (n === seq) setHits(new Map(found.map((h) => [h.id, h])))
      })
    }, 200)
  }
  const list = createMemo(
    () =>
      ranked(rows())
        .filter((s) => filter() === "all" || starred(s))
        .filter((s) => matches(s, q(), hits())),
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  /** The selected rows still present on this card: a deleted story leaves the set on its own. */
  const chosen = createMemo(() => rows().filter((s) => picked().has(s.id)), {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  })
  const selecting = () => chosen().length > 0
  const toggle = (id: number) => {
    setPicked((p) => {
      const next = new Set(p)
      if (!next.delete(id)) next.add(id)
      return next
    })
    setAnchor(id)
  }
  const rangeTo = (id: number) => {
    const cur = list()
    const a = anchor() !== null ? cur.findIndex((s) => s.id === anchor()) : -1
    const b = cur.findIndex((s) => s.id === id)
    if (a < 0 || b < 0) return toggle(id)
    const [lo, hi] = a < b ? [a, b] : [b, a]
    setPicked((p) => new Set([...p, ...cur.slice(lo, hi + 1).map((s) => s.id)]))
    setAnchor(id)
  }
  // long-press (~350ms) on a card enters or toggles selection without firing the follow-up click
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  let held = false
  let startX = 0
  let startY = 0
  const clearHold = () => clearTimeout(holdTimer)
  /** Shown: the search and selection start over (the field is drawn anew and takes the focus, but on a touch screen). */
  const reset = () => {
    ask("")
    setFilter("all")
    setPicked(new Set<number>())
    setAnchor(null)
  }
  return (
    <Sheet
      controller={props.controller}
      focus="input[type=search]"
      // Escape with stories checked clears the checks and keeps the sheet, wherever the focus is (a click on a card
      // leaves it on the sheet itself, above anything inside)
      onOpenChange={(open, details) => {
        if (open) reset()
        else if (details.reason === "escape-key" && selecting()) {
          details.cancel()
          setPicked(new Set<number>())
          setAnchor(null)
        }
      }}
      heading={props.chats ? t("chat.allChats") : t("manager.allStories")}
      tools={
        <Show when={chosen().length}>
          <span class="picked-bar">
            <span class="turns">#{chosen().length}</span>
            <button
              type="button"
              class="icon danger"
              aria-label={t("common.delete")}
              disabled={busy()}
              onClick={() => props.onDelete(chosen())}
            >
              <Trash />
            </button>
          </span>
        </Show>
      }
    >
      <div
        class="manager group/mgr flex-1 min-h-0 flex flex-col gap-3 pt-1 px-4 pb-[calc(var(--space-4)+var(--safe-bottom))]"
        data-selecting={selecting() ? "" : undefined}
      >
        <div class="flex-none flex items-center gap-2">
          <div class="input-box sm flex-1 min-w-0">
            <Clue aria-hidden="true" />
            <input
              type="search"
              enterkeyhint="search"
              ref={(el) => (search = el)}
              placeholder={props.chats ? t("chat.search") : t("manager.searchPlaceholder")}
              aria-label={props.chats ? t("chat.search") : t("manager.searchLabel")}
              onInput={(e) => ask(e.currentTarget.value)}
            />
          </div>
          <Segment
            label={props.chats ? t("chat.filter") : t("manager.filterLabel")}
            value={filter()}
            options={[
              { value: "all", label: t("manager.all") },
              { value: "starred", label: t("manager.starred") },
            ]}
            onPick={setFilter}
          />
        </div>
        <div
          class="scroller flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col gap-2 -mx-2 py-1 px-2 snap-y snap-proximity"
          role="list"
        >
          <For each={list()} keyed={(s) => s.id}>
            {(s) => {
              const hit = () => hits().get(s().id)
              const line = () => (props.chats && !s().title ? null : preview(s()))
              const story = () => {
                const row = s()
                return row.kind === "story" ? row : null
              }
              const checked = () => picked().has(s().id)
              return (
                <div
                  class="tile card group/card flex-none snap-start grid grid-cols-[minmax(0,1fr)] group-data-[selecting]/mgr:grid-cols-[auto_minmax(0,1fr)] gap-x-3 items-center has-[.preview]:items-start min-h-[40px] py-2 has-[.preview]:py-3 px-3 cursor-default [-webkit-touch-callout:none]"
                  role="listitem"
                  tabindex={0}
                  aria-current={s().id === current() ? "true" : undefined}
                  data-checked={checked() ? "" : undefined}
                  onKeyDown={(e) => {
                    if (
                      e.target !== e.currentTarget &&
                      (e.target as HTMLElement).closest("button, input, a, textarea, select")
                    )
                      return
                    if (e.key !== "Enter" && e.key !== " ") return
                    e.preventDefault()
                    if (e.shiftKey) {
                      rangeTo(s().id)
                      return
                    }
                    if (e.metaKey || e.ctrlKey || selecting()) {
                      toggle(s().id)
                      return
                    }
                    props.onOpen(s())
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return
                    held = false
                    startX = e.clientX
                    startY = e.clientY
                    clearHold()
                    holdTimer = setTimeout(() => {
                      held = true
                      toggle(s().id)
                    }, 350)
                  }}
                  onPointerMove={(e) => {
                    if (holdTimer && Math.hypot(e.clientX - startX, e.clientY - startY) > 6) clearHold()
                  }}
                  onPointerUp={clearHold}
                  onPointerCancel={clearHold}
                  onPointerLeave={clearHold}
                  onContextMenu={(e) => e.preventDefault()}
                  onClick={(e) => {
                    if (held) {
                      held = false
                      return
                    }
                    if (e.shiftKey) {
                      e.preventDefault()
                      rangeTo(s().id)
                      return
                    }
                    if (e.metaKey || e.ctrlKey || selecting()) {
                      toggle(s().id)
                      return
                    }
                    props.onOpen(s())
                  }}
                >
                  <span
                    class="hidden group-data-[selecting]/mgr:inline-grid group-has-[.preview]/card:mt-1 size-4 rounded-sm bg-surface-3 shadow-[inset_0_0_0_1.5px_var(--line-strong)] text-primary-ink place-items-center [transition:background_var(--dur-2)_var(--ease),box-shadow_var(--dur-2)_var(--ease)] group-data-[checked]/card:bg-primary group-data-[checked]/card:shadow-none [&_svg]:size-[11px] [&_svg]:opacity-0 [&_svg]:scale-75 [&_svg]:[transition:opacity_var(--dur-2)_var(--ease),scale_var(--dur-2)_var(--ease)] group-data-[checked]/card:[&_svg]:opacity-100 group-data-[checked]/card:[&_svg]:scale-100"
                    aria-hidden="true"
                  >
                    <Check />
                  </span>
                  <div class="min-w-0 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
                    <div class="min-w-0 min-h-6 flex items-center gap-2 [@media(hover:none),(pointer:coarse)]:col-span-2">
                      <span
                        class={[
                          "flex-1 min-w-0 truncate",
                          s().id === current()
                            ? "font-medium text-primary"
                            : s().title === null
                              ? "font-normal text-ink-2"
                              : "font-normal",
                        ]}
                      >
                        <Mark text={title(s())} q={q()} />
                      </span>
                      <span
                        class={[
                          "flex-none text-caption tabular-nums",
                          s().turns === 0 ? "font-normal text-ink-3" : "font-medium text-ink-2",
                        ]}
                      >
                        #{s().turns}
                      </span>
                      <span class="flex-none text-caption text-ink-3 tabular-nums whitespace-nowrap">
                        {ago(s().updated)}
                      </span>
                    </div>
                    <span
                      class={{
                        "row-start-1 col-start-2 flex-none inline-flex gap-half opacity-0 translate-y-[2px] pointer-events-none [transition:opacity_var(--dur-3)_var(--ease),translate_var(--dur-3)_var(--ease)] [@media(hover:none),(pointer:coarse)]:row-start-3 [@media(hover:none),(pointer:coarse)]:col-span-2 [@media(hover:none),(pointer:coarse)]:col-start-1 [@media(hover:none),(pointer:coarse)]:justify-self-end [@media(hover:none),(pointer:coarse)]:gap-1 [@media(hover:none),(pointer:coarse)]:-mr-1.5 [@media(hover:none),(pointer:coarse)]:-mb-1": true,
                        "group-focus-within/card:opacity-100 group-focus-within/card:translate-y-0 group-focus-within/card:pointer-events-auto group-hover/card:opacity-100 group-hover/card:translate-y-0 group-hover/card:pointer-events-auto [@media(hover:none),(pointer:coarse)]:opacity-100 [@media(hover:none),(pointer:coarse)]:translate-y-0 [@media(hover:none),(pointer:coarse)]:pointer-events-auto":
                          !selecting(),
                      }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        class={[...ACT_ICON, "aria-pressed:text-warn"]}
                        aria-label={
                          props.chats
                            ? `${starred(s()) ? t("chat.unstar") : t("chat.star")} · ${title(s())}`
                            : starred(s())
                              ? t("manager.unstar")
                              : t("manager.star")
                        }
                        aria-pressed={starred(s()) ? "true" : "false"}
                        onClick={() => toggleStar(s())}
                      >
                        <Show when={starred(s())} fallback={<Star aria-hidden="true" />}>
                          <StarFill aria-hidden="true" />
                        </Show>
                      </button>
                      <button
                        type="button"
                        class={[...ACT_ICON]}
                        aria-label={props.chats ? `${t("chat.rename")} · ${title(s())}` : t("manager.rename")}
                        onClick={() => props.onRename(s())}
                      >
                        <Edit />
                      </button>
                      <Show when={story()}>
                        {(row) => (
                          <button
                            type="button"
                            class={[...ACT_ICON]}
                            aria-label={t("common.export")}
                            onClick={() => props.onExport(row())}
                          >
                            <Export />
                          </button>
                        )}
                      </Show>
                      <button
                        type="button"
                        class={[...ACT_ICON, "danger", "hover:enabled:bg-danger-soft", "hover:enabled:text-danger"]}
                        aria-label={props.chats ? `${t("chat.delete")} · ${title(s())}` : t("common.delete")}
                        disabled={busy()}
                        onClick={() => props.onDelete([s()])}
                      >
                        <Trash />
                      </button>
                    </span>
                    <Show
                      when={hit()}
                      fallback={
                        <Show when={line()}>
                          {(l) => (
                            <div class="preview col-span-2 text-footnote leading-[1.45] text-ink-2">
                              <Mark text={l()} q={q()} />
                            </div>
                          )}
                        </Show>
                      }
                    >
                      {(h) => (
                        <div class="preview col-span-2 text-footnote leading-[1.45] text-ink-2">
                          <span class="inline-flex items-center h-[var(--tag)] px-1 mr-1 rounded-sm bg-warn-soft text-warn text-caption font-semibold align-baseline">
                            {turnLabel(h())} · {kindLabel(h().kind)}
                          </span>
                          <Mark text={h().text} q={q()} />
                        </div>
                      )}
                    </Show>
                  </div>
                </div>
              )
            }}
          </For>
          <Show when={!list().length}>
            <div class="my-1 p-4 rounded-card bg-alpha-1 flex flex-col items-center gap-2 text-center text-ink-3 text-footnote">
              <span>
                {q().trim()
                  ? props.chats
                    ? t("chat.noMatch")
                    : t("manager.noMatch", { q: q().trim() })
                  : filter() === "starred"
                    ? props.chats
                      ? t("chat.noStarred")
                      : t("manager.noStarred")
                    : props.chats
                      ? t("chat.empty")
                      : t("manager.noStories")}
              </span>
              <Show when={q().trim()}>
                <button type="button" class="btn sm" onClick={() => ((search.value = ""), ask(""))}>
                  {t("manager.clearSearch")}
                </button>
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </Sheet>
  )
}
