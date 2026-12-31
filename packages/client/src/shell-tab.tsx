// One tab on the strip (shell.tsx, tabs.ts): the icon is the route (the page on the stage), the text is where the tab
// is (card › story, card, a free chat, or 主页); a dot while what it is on runs, a still one when it ended unseen; a
// click switches to it (the active one does nothing), × closes it.
import type { JSX } from "@solidjs/web"
import { For, latest, Show } from "solid-js"
import { read } from "./bridge.ts"
import { chatRows } from "./chat-rows.ts"
import { ChatTitle } from "./chat-workspace.tsx"
import { BrandGlyph } from "./home.tsx"
import {
  Card as CardGlyph,
  Chat,
  Chats,
  Close,
  Plus,
  Probe,
  Settings,
  Stack,
  Status,
  Tree,
  Workshop,
} from "./icons.tsx"
import { cards, cardTitle, stories } from "./library.ts"
import { pick } from "./pages.ts"
import { isHome, type Page, type Tab, tabs } from "./tab-state.ts"
import { add, remove, unread } from "./tabs.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

const StripTab = (props: { tab: Tab }) => {
  const x = () => props.tab
  const shelf = read(cards)
  const lib = read(stories)
  const chats = read(chatRows)
  const strip = read(tabs)
  const marked = read(unread)

  const row = () => lib()?.stories.find((s) => s.id === x().story)
  // the conversation the tab is on, when no card stands over it (#352): named and marked as a story is
  const talk = () => (x().card === null && x().story === null ? x().chat : null)
  const chat = () => {
    const c = talk()
    return typeof c === "number" ? chats().find((r) => r.id === c) : undefined
  }
  const kept = () => {
    const c = talk()
    return x().story ?? (typeof c === "number" ? c : null)
  }
  const on = () => x().id === latest(strip).active
  // the story is named only while the tab is on its card: another card browsed names that card alone
  const named = () => (row()?.card === x().card ? row() : undefined)
  const glyph = (): JSX.Element => {
    const p: Page = x().page
    if (typeof p === "object") return <Probe />
    switch (p) {
      case "home":
        return <BrandGlyph />
      case "card":
        return <CardGlyph />
      case "workshop":
        return <Workshop />
      case "manuscript":
        return <Workshop />
      case "reader":
        return <Chat />
      case "chat":
        return <Chats />
      case "timeline":
        return <Tree />
      case "status":
        return <Status />
      case "prompt-tree":
        return <Stack />
      case "settings":
        return <Settings />
    }
  }
  return (
    <div class="shell-tab" aria-current={on() ? "page" : undefined}>
      <button type="button" class="name" onClick={() => pick(x().id)}>
        {glyph()}
        <span class="c">
          <Show
            when={chat()}
            fallback={
              isHome(x())
                ? t("home.tab")
                : talk() !== null
                  ? t("chat.new") // a draft, or one just opened and not listed yet
                  : cardTitle(shelf().find((c) => c.id === x().card) ?? x().card)
            }
          >
            {(r) => <ChatTitle row={r()} />}
          </Show>
        </span>
        <Show when={named()}>
          {(r) => (
            <>
              <span class="sep" aria-hidden="true">
                ›
              </span>
              <span class={{ s: true, unnamed: r().title === null }}>{r().title ?? t("stories.newStory")}</span>
            </>
          )}
        </Show>
      </button>
      <Show
        when={row()?.busy || chat()?.busy}
        fallback={
          <Show when={kept() !== null && marked().has(kept()!)}>
            <i class="busy-dot still" role="status" aria-label={t("side.unread")} />
          </Show>
        }
      >
        <i class="busy-dot" role="status" aria-label={t("side.storyBusy")} />
      </Show>
      <Tip label={t("side.closeTab")} class="x" onClick={() => void remove(x().id)}>
        <Close />
      </Tip>
    </div>
  )
}

export const ShellTabs = () => {
  const strip = read(tabs)
  return (
    <nav class="shell-tabs" aria-label={t("side.tabs")}>
      <For each={strip().list} keyed={(x) => x.id}>
        {(x) => <StripTab tab={x()} />}
      </For>
      <Tip label={t("side.newTab")} class="icon sm" onClick={() => void add()}>
        <Plus />
      </Tip>
    </nav>
  )
}
