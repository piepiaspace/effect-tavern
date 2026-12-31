// The shell (#117): three layers on the canvas. The ground is the install's chrome: a thin top strip (the sidebar's fold
// key at the far left, the tabs (tabs.ts), each naming its card › story, with a dot while its story runs or after it
// landed unseen, and "+"; at the right end settings, theme and language) and the sidebar (side.tsx) in the left space. On it stands one entity, the stage card, which holds whatever the stage
// shows: the reader (no strip: its keys, 写作, Timeline, Inspector and 读数, float at its top right), or a page that
// fills it (the card page, Timeline, Inspector, Settings, 读数; each with its own head, pages.ts). The sidebar
// folds to nothing (no icon rail): the key, a click on the stage's left edge, or a pull past the threshold; folded,
// the pointer at the screen's left edge floats it over the stage (ground turned figure), and the key docks it in
// place. The stage's edge drags the width inside a band with a detent under its floor (fold.ts, edge.tsx); a fold forgets
// the width. The device remembers the fold and the width. Under 72rem there is no canvas: the stage card is the screen,
// the reader's strip is ☰ (the sidebar as a drawer, whose workspace holds the persona and writing), `card › story ▾`
// as a key that opens the play sheet (play-sheet.tsx: what the story is played with, and the Inspector), and two keys, Timeline and 读数, with a third for the card's side dock when it has one (a drawer here,
// frontend dock-drawer.tsx); home's strip names home in plain text. A card's stage adds a key to and from it (frontend
// stage-chrome.tsx), and a minimal one on the reader trades all of this chrome for one capsule (`bare`): the reader's
// keys and one for the sidebar, which floats over the stage as a folded one does (the drawer on the phone).
import { type JSX } from "@solidjs/web"
import { wide } from "./viewport.ts"
import { bindLayer } from "@ui-sdk/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { createDrawerController, Drawer, DrawerBackdrop, DrawerContent } from "@ui-sdk/solid/drawer"
import { read } from "./bridge.ts"
import { ImportCardDialog } from "./cards.tsx"
import { CommandPalette } from "./command-palette.tsx"
import { Confirm } from "./controls.tsx"
import { AppToasts } from "./toast.tsx"
import { AppTooltip, Tip } from "./tooltip.tsx"
import { StoryDialogs } from "./dialogs.tsx"
import { UpdateDialog } from "./update-dialog.tsx"
import { Back, Caret, List, Probe, Sidebar as SidebarGlyph, Plus, Status, Swatch, Tree } from "./icons.tsx"
import { Edge } from "./edge.tsx"
import { remembered, SIDE } from "./fold.ts"
import { Lightbox, MediaFrame } from "./lightbox.tsx"
import { activePortraits } from "./media.ts"
import { hasReadings } from "./record.ts"
import { InstallKeys } from "./install-keys.tsx"
import { Sidebar } from "./side.tsx"
import { closePlaySheet, openPlaySheet, PlaySheet } from "./play-sheet.tsx"
import { card } from "./card-view.ts"
import { cards, cardTitle, stories } from "./library.ts"
import { page, tabs } from "./tab-state.ts"
import { kindOf } from "./stage-sync.ts"
import { StripTab } from "./shell-tab.tsx"
import { path } from "./reading-line.ts"
import { add } from "./tabs.ts"
import { DockKey } from "./frontend/dock-drawer.tsx"
import { FaultsKey } from "./frontend/faults-key.tsx"
import { bare, StageCapsule, StageKey } from "./frontend/stage-chrome.tsx"
import { StoryAttachmentsKey } from "./session-attachments.tsx"
import { companionWidth } from "./workshop-companion.tsx"
import { close, open } from "./pages.ts"
import { t } from "./i18n.ts"

const FOLDED = "side-folded"
const WIDTH = "side-w"
/** The capsule's key to the sidebar. */
const NAV_KEY = "[data-nav-key]"
const grapheme = new Intl.Segmenter()
const initialOf = (s: string): string => grapheme.segment(s.trim())[Symbol.iterator]().next().value?.segment ?? "?"
const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {
    // a browser without storage keeps the state for the page's life
  }
}
let phoneDrawer: { open: () => unknown; close: () => unknown } | undefined
/** Opens the phone's drawer, for a way to it from outside the strip (a swipe, swipe.ts); nothing on the canvas. */
export const openDrawer = (): void => void phoneDrawer?.open()
const leaveDrawer = (): void => void phoneDrawer?.close()
const PhoneDrawer = () => {
  const drawer = createDrawerController()
  phoneDrawer = drawer
  onCleanup(() => {
    if (phoneDrawer === drawer) phoneDrawer = undefined
  })
  return (
    <Drawer controller={drawer} side="left" physics={{ response: 0.22, dampingRatio: 1 }}>
      <DrawerBackdrop class="nav-scrim" />
      <DrawerContent class="drawer" aria-label={t("side.navigation")}>
        <Sidebar inDrawer onLeave={leaveDrawer} />
      </DrawerContent>
    </Drawer>
  )
}
export const SidebarKey = () => (
  <button type="button" class="icon" aria-label={t("side.navigation")} onClick={openDrawer}>
    <List />
  </button>
)
export const Shell = (props: { loading?: boolean; children: JSX.Element }) => {
  const pg = read(page)
  const view = read(card)
  const shelf = read(cards)
  const lib = read(stories)
  const line = read(path)
  const strip = read(tabs)
  const portraits = activePortraits
  // ── the sidebar's fold, float and width (fold.ts for the arithmetic) ──
  const wasFolded = stored(FOLDED) === "true"
  const [folded, setFolded] = createSignal(wasFolded)
  // put away as the window turns narrow or a minimal stage takes or gives back the shell
  const [peek, setPeek] = createSignal(() => (wide(), bare(), false))
  const [width, setWidth] = createSignal(wasFolded ? SIDE.default : remembered(stored(WIDTH)))
  const [shown, setShown] = createSignal<number | null>(null) // the track under the hand or the spring
  let resetTimer: ReturnType<typeof setTimeout> | undefined
  /** Folds and forgets the width: the track keeps its width through the slide out, then returns to the default. */
  const fold = () => {
    setFolded(true)
    setPeek(false)
    store(FOLDED, "true")
    store(WIDTH, String(SIDE.default))
    clearTimeout(resetTimer)
    resetTimer = setTimeout(() => setWidth(SIDE.default), 180)
  }
  /** Docks at `w` (the default unless the pull set one): folded or floating, it stands in the left space again. */
  const dock = (w: number = SIDE.default) => {
    clearTimeout(resetTimer)
    setFolded(false)
    setPeek(false)
    setWidth(w)
    store(FOLDED, "false")
    store(WIDTH, String(w))
  }
  /** The sidebar holds no space of its own: folded, or a minimal stage has the window. */
  const tucked = () => folded() || bare()
  /** Under a minimal stage the key floats the sidebar over it and leaves the fold as the player has it. */
  const toggle = () => {
    if (!bare()) return folded() ? dock() : fold()
    clearTimeout(peekTimer)
    called = !peek()
    setPeek(called)
  }
  // floated by its key: it takes the focus and gives it back, and the pointer leaving it does not put it away
  let called = false
  createEffect(
    () => wide() && bare() && peek(),
    (floating) => {
      const panel = space
      if (!floating || !panel) return
      if (called) panel.focus({ preventScroll: true })
      const unbind = bindLayer(panel, {
        contains: (target) => target instanceof Element && target.closest(NAV_KEY) !== null,
        onDismiss: () => setPeek(false),
      })
      return () => {
        unbind()
        if (called && panel.contains(document.activeElement))
          document.querySelector<HTMLElement>(NAV_KEY)?.focus({ preventScroll: true })
        called = false
      }
    },
  )
  // the float: the pointer at the screen's left edge brings the folded sidebar over the stage after a brief rest;
  // leaving it (not onto the key, which docks it) holds a 300ms grace window so a slight slip does not collapse it
  const PEEK_OPEN_MS = 200
  const PEEK_CLOSE_MS = 300
  let peekTimer: ReturnType<typeof setTimeout> | undefined
  const openPeek = () => {
    clearTimeout(peekTimer)
    if (!tucked() || peek()) return
    peekTimer = setTimeout(() => {
      if (!tucked()) return
      if (folded()) {
        clearTimeout(resetTimer)
        setWidth(SIDE.default)
      }
      setPeek(true)
    }, PEEK_OPEN_MS)
  }
  const cancelOpenPeek = () => {
    if (!peek()) clearTimeout(peekTimer)
  }
  const closePeek = (delay = PEEK_CLOSE_MS) => {
    clearTimeout(peekTimer)
    peekTimer = setTimeout(() => setPeek(false), delay)
  }
  const holdPeek = () => clearTimeout(peekTimer)
  let key: HTMLButtonElement | undefined
  let space: HTMLElement | undefined
  const leaving = (e: PointerEvent, other: HTMLElement | undefined) => {
    if (!tucked() || !peek() || called) return
    // onto a popup of its own, over the canvas: still in the sidebar's hands
    if (e.relatedTarget instanceof Element && !e.relatedTarget.closest(".canvas, .shell-top")) return
    if (other && e.relatedTarget instanceof Node && other.contains(e.relatedTarget)) return
    closePeek()
  }
  // the stage's left edge (edge.tsx reads the hand, fold.ts says what it means): the track follows `shown` while the
  // hand or the release's spring leads, and the stage must not ease after it then
  const resizing = () => shown() !== null
  /** A fold from the edge eases from where the track stands, not from the width before the pull; the fold key takes
   *  the focus the hidden edge would lose. */
  const foldFromEdge = () => {
    const held = document.activeElement?.closest(".resizer")
    setWidth(Math.round(shown() ?? width()))
    setShown(null)
    fold()
    if (held) key?.focus()
  }
  const dockFromEdge = (w: number) => {
    setShown(null)
    dock(w)
  }
  const keepWidth = (w: number) => {
    setWidth(w)
    store(WIDTH, String(w))
  }
  // ── what the strips name ──
  const current = createMemo(() => lib()?.stories.find((s) => s.id === lib()?.current))
  const storyCard = () => {
    const c = current()
    return cardTitle((c && shelf().find((x) => x.id === c.card)) ?? c?.card ?? view())
  }
  const storyTitle = () => {
    const c = current()
    return c ? (c.title ?? t("stories.newStory")) : ""
  }
  /** `card › story` as the strip draws it: the card in ink-2, the story in ink (shell.css `.strip .c`, `.s`). */
  const Names = () => (
    <>
      <span class="c">{storyCard()}</span>
      <span class="sep" aria-hidden="true">
        ›
      </span>
      <span class={{ s: true, unnamed: current()?.title === null }}>{storyTitle()}</span>
    </>
  )
  /** The reader's keys: 写作 (the play sheet over the reader), then Timeline, Inspector and 读数 (when the card has
   *  one), one behaviour (a page in place, Escape and Back to return); small on the canvas, the strip's size on the
   *  phone, where the names open the play sheet, the Inspector is in its foot, and the strip keeps two (`all` false).
   *  They are the reader's, so no page they open is ever under them: no key has a pressed state. */
  const Keys = (keys: { all: boolean; small: boolean }) => (
    <>
      <Show when={keys.all}>
        <Tip
          label={t("side.writing")}
          class={{ icon: true, sm: keys.small }}
          aria-haspopup="dialog"
          onClick={openPlaySheet}
        >
          <Swatch />
        </Tip>
      </Show>
      <Tip label={t("common.timeline")} class={{ icon: true, sm: keys.small }} onClick={() => open("timeline")}>
        <Tree />
      </Tip>
      <Show when={keys.all}>
        <Tip
          label={t("side.inspector")}
          class={{ icon: true, sm: keys.small }}
          disabled={line().length === 0}
          onClick={() => {
            const id = line().at(-1)?.id
            if (id !== undefined) open({ inspect: id })
          }}
        >
          <Probe />
        </Tip>
      </Show>
      {/* a card with nothing to read (no shown field, no lore, no world product) has no 读数 page: no key */}
      <Show when={hasReadings(view())}>
        <Tip
          label={t("side.readings")}
          class={{ icon: true, sm: keys.small }}
          disabled={line().length === 0}
          onClick={() => open("status")}
        >
          <Status />
        </Tip>
      </Show>
      <FaultsKey small={keys.small} />
    </>
  )
  return (
    <>
      <Show when={wide()}>
        {/* a minimal stage puts it out of sight, not away: the palette's and the sidebar's shortcuts live in it */}
        <header class="shell-top" data-tucked={bare() ? "true" : undefined}>
          <Show
            when={pg() !== "settings"}
            fallback={
              <button type="button" class="shell-back" onClick={close}>
                <Back />
                <span>{t("common.back")}</span>
              </button>
            }
          >
            <Tip
              label={folded() ? t("side.expand") : t("side.collapse")}
              shortcut="mod+b"
              class="icon sm"
              ref={(el) => (key = el)}
              aria-expanded={folded() ? "false" : "true"}
              onClick={toggle}
              onPointerEnter={holdPeek}
              onPointerLeave={(e) => leaving(e, space)}
            >
              <SidebarGlyph />
            </Tip>
            {/* the tabs (tabs.ts): equal-width; the icon is the route (the page on the stage), the text is where the tab
              is (card › story, card, or 主页); another tab clicked switches to it, the active one does nothing */}
            <For each={strip().list} keyed={(x) => x.id}>
              {(x) => <StripTab tab={x()} />}
            </For>
            <Tip label={t("side.newTab")} class="icon sm" onClick={() => void add()}>
              <Plus />
            </Tip>
          </Show>
          <span class="top-end">
            <CommandPalette onToggleSidebar={toggle} sidebarFolded={bare() ? !peek() : folded()} />
            <InstallKeys />
          </span>
        </header>
      </Show>
      <div
        class="canvas"
        inert={pg() === "settings"}
        data-folded={tucked() ? "true" : "false"}
        data-peek={tucked() && peek() ? "true" : "false"}
        data-resizing={resizing() ? "true" : undefined}
        data-chrome={bare() ? "minimal" : undefined}
        style={{ "--side-w": `${shown() ?? width()}px` }}
      >
        <Show when={wide()}>
          {/* the screen's left edge, live while folded: the pointer there floats the sidebar */}
          <div class="edge" onPointerEnter={openPeek} onPointerLeave={cancelOpenPeek} />
          <aside
            class="side"
            ref={(el) => (space = el)}
            aria-label={t("side.navigation")}
            tabindex={-1}
            inert={tucked() && !peek()}
            onPointerEnter={holdPeek}
            onPointerLeave={(e) => leaving(e, key)}
          >
            <Sidebar floating={tucked() && peek()} onLeave={() => setPeek(false)} />
          </aside>
        </Show>
        <div
          class="stage"
          onPointerEnter={() => tucked() && peek() && !called && closePeek()}
          data-stage={kindOf(pg())}
          data-loading={props.loading ? "true" : undefined}
          aria-busy={props.loading ? "true" : undefined}
        >
          <Show when={wide() && !bare()}>
            <Edge
              class="resizer"
              aria-label={t("side.resize")}
              width={width()}
              folded={folded()}
              onTrack={setShown}
              onWidth={keepWidth}
              onFold={foldFromEdge}
              onDock={dockFromEdge}
            />
          </Show>
          <section
            class="stage-card"
            aria-label={t("side.stage")}
            style={{ "--companion": `min(${companionWidth()}px, 52%)` }}
          >
            <Show when={props.loading}>
              <div class="stage-progress" aria-hidden="true" />
            </Show>
            <Show
              when={wide()}
              fallback={
                /* the phone's strip: the drawer, what is read (in the reader a key to the play sheet, elsewhere a
                  name), the reader's keys; a page covers it with its own head; a minimal stage has none */
                <Show when={!bare() && pg() !== "chat"}>
                  <header class="strip">
                    <span class="strip-start">
                      <SidebarKey />
                      <Show when={pg() === "reader" && portraits().length > 0}>
                        <button
                          type="button"
                          class="strip-portraits"
                          aria-haspopup="dialog"
                          aria-label={t("play.portraits")}
                          onClick={openPlaySheet}
                        >
                          <For each={portraits().slice(0, 3)} keyed={(p) => p.id}>
                            {(p) => (
                              <MediaFrame
                                as="span"
                                class="strip-avatar"
                                src={p().url}
                                focus={p().focus}
                                aspect={p().aspect}
                                label={p().label}
                                fallbackText={initialOf(p().slotLabel || p().label)}
                              />
                            )}
                          </For>
                        </button>
                      </Show>
                    </span>
                    {/* in the reader the names open the play sheet, a turn in flight or not (it is read there too) */}
                    <Show
                      when={pg() === "reader"}
                      fallback={
                        <div class="crumb">
                          <Show when={pg() !== "home"} fallback={<span class="s">{t("home.tab")}</span>}>
                            <Names />
                          </Show>
                        </div>
                      }
                    >
                      <button
                        type="button"
                        class="crumb"
                        aria-haspopup="dialog"
                        aria-label={t("play.open", { card: storyCard(), story: storyTitle() })}
                        onClick={openPlaySheet}
                      >
                        <Names />
                        <Caret class="caret" aria-hidden="true" />
                      </button>
                    </Show>
                    <span class="strip-end">
                      <Show when={pg() === "reader"}>
                        <StoryAttachmentsKey />
                      </Show>
                      <Show when={pg() !== "home"}>
                        <Keys all={false} small={false} />
                      </Show>
                      <Show when={pg() === "reader"}>
                        <DockKey />
                        <StageKey />
                      </Show>
                    </span>
                  </header>
                </Show>
              }
            >
              {/* no strip: the reader's keys float in the stage card's top right corner, over the blank beside the
                prose column, and go with the reader when a page covers it. Bounded: at 72rem with the sidebar dragged
                to its 320px ceiling the stage card is about 824px, `main` clamps to 672px, 76px of blank plus main's
                padding is about 100px a side; four 26px keys, three 4px gaps and the 12px right inset are 128px. At
                that width the first of them, a stage's own key and the attachments' (there only once a line had one)
                pass over the column's head in its fade. They sit on the centre line of the
                sidebar's top row, their right edge under the install keys' on the strip above (shell.css); the column's
                head (reader.css `--head`) is that row's height, so the first line starts under them */}
              <Show when={pg() === "reader" && !bare()}>
                <div class="stage-keys">
                  <StoryAttachmentsKey small />
                  <Keys all small />
                  <StageKey />
                </div>
              </Show>
            </Show>
            {props.children}
            <Show when={bare()}>
              <StageCapsule>
                <Tip
                  label={t("side.navigation")}
                  class="icon sm"
                  data-nav-key=""
                  aria-expanded={wide() ? (peek() ? "true" : "false") : undefined}
                  onClick={() => (wide() ? toggle() : openDrawer())}
                >
                  <Show when={wide()} fallback={<List />}>
                    <SidebarGlyph />
                  </Show>
                </Tip>
                <Keys all small />
              </StageCapsule>
            </Show>
            <div class="peek-scrim" aria-hidden="true" />
          </section>
        </div>
      </div>
      <Show when={!wide()}>
        {/* the phone: the sidebar as a drawer from the left */}
        <PhoneDrawer />
      </Show>
      <PlaySheet onLeave={leaveDrawer} />
      {/* a dialog's way to a page (the persona picker's 管理人设, the manager's story) leaves the drawer and the play
        sheet under it */}
      <StoryDialogs
        onLeave={() => {
          leaveDrawer()
          closePlaySheet()
        }}
      />
      <ImportCardDialog />
      <UpdateDialog />
      <Confirm />
      <AppToasts />
      <AppTooltip />
      <Lightbox />
    </>
  )
}
