// Home (#209): where a fresh start and "+" land — an editorial, spacious stage with the interactive Projector Rosette
// mechanism, direct Workshop and Card management cards, and at its foot the free chat's own composer
// (chat-composer.tsx), whose words the mechanism answers as they are typed. Empty-shelf onboarding ("Add cards · Card
// workshop") stays visible until the player has a card. Drafts are stored per home tab so opening "+" starts blank and
// switching back preserves unfinished words. A line sent from here (Send, ⌘↵) opens a free chat in one step (#352,
// chat-pages.ts `sendFirst`): the tab lands on the chat's reader with the line drawn as sent, and the conversation
// exists once the server names it.
import { createEffect, createSignal, onSettled, Show } from "solid-js"
import { bootState } from "./boot-state.ts"
import { BrandLockup } from "./brand-lockup.tsx"
import { read } from "./bridge.ts"
import { openImportCard } from "./cards.tsx"
import { ChatComposer } from "./chat-composer.tsx"
import { FIGURE_COUNT, FIGURE_ENTRIES, loadFigure, loadFigureIndex, peekFigure, saveFigureId } from "./figures/index.ts"
import type { HomeFigure } from "./home-figure.tsx"
import { HomeMechanism } from "./home-mechanism.tsx"
import { createMechanicalSound } from "./home-sound.ts"
import { Import, Next, Prev, Warning, Workshop } from "./icons.tsx"
import { open, retryBoot, showCard } from "./pages.ts"
import { cards } from "./library.ts"
import { tabs } from "./tab-state.ts"
import { theme } from "./theme.ts"
import { t } from "./i18n.ts"
import { hovers } from "./viewport.ts"

export const BrandGlyph = () => (
  <svg class="brand-glyph" viewBox="0 0 975.238 1024" aria-hidden="true">
    <path
      d="M 0 1024 L 0 487.619 C 0 218.314 218.314 0 487.619 0 C 756.924 0 975.238 218.314 975.238 487.619 L 975.238 1024 L 780.19 1024 L 780.19 536.381 C 780.19 449.276 733.721 368.788 658.286 325.236 C 583.281 615.073 400.049 865.144 146.286 1024 L 0 1024 Z"
      fill="currentColor"
      fill-rule="evenodd"
    />
  </svg>
)

/** Home has been on screen in this session: its entrance is the app's opening, and a new tab is there at once. */
let booted = false

export const Home = () => {
  const reveal = !booted
  const boot = read(bootState)
  const shelf = read(cards)
  const strip = read(tabs)
  const tabId = () => strip().active
  const [pulse, setPulse] = createSignal(0)
  const [focused, setFocused] = createSignal(false)
  const initialIndex = loadFigureIndex()
  const [figIndex, setFigIndex] = createSignal(initialIndex)
  const [figDir, setFigDir] = createSignal<"next" | "prev" | "none">("none")
  const [figure, setFigure] = createSignal<HomeFigure | null>(peekFigure(initialIndex) ?? null)
  const sound = createMechanicalSound()
  let box: HTMLTextAreaElement | undefined
  let loadSeq = 0

  createEffect(
    () => figIndex(),
    (idx) => {
      const cached = peekFigure(idx)
      if (cached) {
        setFigure(cached)
        return
      }
      const seq = ++loadSeq
      void loadFigure(idx).then((loaded) => {
        if (seq === loadSeq) setFigure(loaded)
      })
    },
  )

  const stepFigure = (delta: -1 | 1) => {
    if (FIGURE_COUNT <= 1) return
    const next = (figIndex() + delta + FIGURE_COUNT) % FIGURE_COUNT
    setFigDir(delta > 0 ? "next" : "prev")
    setFigIndex(next)
    saveFigureId(FIGURE_ENTRIES[next].id)
  }

  // Desktop: entering home or opening "+" focuses the composer so the player can type right away (touch devices stay
  // unfocused so the virtual keyboard does not cover the stage unexpectedly).
  createEffect(
    () => tabId(),
    () => {
      if (!hovers()) return
      queueMicrotask(() => {
        if (!box) return
        if (
          document.querySelector(
            ":popover-open:not([data-slot=toast-region], [data-ending-style]), dialog[open], .drawer",
          )
        )
          return
        box.focus()
      })
    },
  )

  onSettled(() => {
    booted = true
    return () => sound.dispose()
  })
  const onCardHover = (e: PointerEvent) => {
    if (e.pointerType === "mouse") sound.detent("hover")
  }
  const runCard = (fn: () => void) => () => {
    sound.detent("click")
    fn()
  }

  return (
    <div class="home-page" data-dark={theme() === "dark" ? "true" : "false"}>
      {/* Whisper-quiet architectural hairline grid & pointer-reactive radial sheen */}
      <div class="home-backdrop" aria-hidden="true" />
      <div class="home-stage">
        <Show when={FIGURE_COUNT > 1}>
          <button
            type="button"
            class="home-nav home-nav-prev"
            aria-label={t("home.prevFigure")}
            onPointerEnter={onCardHover}
            onClick={() => stepFigure(-1)}
          >
            <Prev aria-hidden="true" />
          </button>
          <button
            type="button"
            class="home-nav home-nav-next"
            aria-label={t("home.nextFigure")}
            onPointerEnter={onCardHover}
            onClick={() => stepFigure(1)}
          >
            <Next aria-hidden="true" />
          </button>
        </Show>
        <div class="home-mark">
          <div class={{ "home-reveal": reveal, "home-reveal-1": true }}>
            <HomeMechanism
              figure={figure()}
              index={figIndex()}
              total={FIGURE_COUNT}
              dir={figDir()}
              onStep={stepFigure}
              pulse={pulse()}
              focused={focused()}
              dark={theme() === "dark"}
              sound={sound}
            />
          </div>
          <header
            class={{ "home-head": true, "home-reveal": reveal, "home-reveal-2": true }}
            aria-description={t("home.subtitle")}
          >
            <h1 class="home-brand" aria-label={t("home.title")}>
              <BrandLockup />
            </h1>
          </header>
          {/* when core startup failed, suppress onboarding so an unreachable server never looks like an empty library;
              otherwise keep onboarding visible until a card exists, then surface card import and workshop actions */}
          <div class={{ "home-reveal": reveal, "home-reveal-3": true }}>
            <Show
              when={boot().status === "failed"}
              fallback={
                <Show
                  when={!shelf().length}
                  fallback={
                    <div class="home-actions">
                      <button
                        type="button"
                        class="home-card"
                        onPointerEnter={onCardHover}
                        onClick={runCard(() => openImportCard((c) => void showCard(c.id)))}
                      >
                        <span class="home-card-icon" aria-hidden="true">
                          <Import />
                        </span>
                        <span class="home-card-label">{t("cards.importFile")}</span>
                      </button>
                      <button
                        type="button"
                        class="home-card"
                        onPointerEnter={onCardHover}
                        onClick={runCard(() => open("workshop"))}
                      >
                        <span class="home-card-icon" aria-hidden="true">
                          <Workshop />
                        </span>
                        <span class="home-card-label">{t("side.workshop")}</span>
                      </button>
                    </div>
                  }
                >
                  <div class="home-first">
                    <button
                      type="button"
                      class="home-card"
                      onPointerEnter={onCardHover}
                      onClick={runCard(() => openImportCard((c) => void showCard(c.id)))}
                    >
                      <span class="home-card-icon" aria-hidden="true">
                        <Import />
                      </span>
                      <span class="home-card-label">{t("cards.importFile")}</span>
                    </button>
                    <button
                      type="button"
                      class="home-card"
                      onPointerEnter={onCardHover}
                      onClick={runCard(() => open("workshop"))}
                    >
                      <span class="home-card-icon" aria-hidden="true">
                        <Workshop />
                      </span>
                      <span class="home-card-label">{t("side.workshop")}</span>
                    </button>
                  </div>
                </Show>
              }
            >
              <div role="alert" class="home-recovery">
                <div class="home-recovery-head">
                  <span class="home-recovery-icon" aria-hidden="true">
                    <Warning />
                  </span>
                  <div class="home-recovery-copy">
                    <p class="home-recovery-title">{t("boot.failedTitle")}</p>
                    <p class="home-recovery-body">{t("boot.failedBody")}</p>
                  </div>
                </div>
                <div class="home-recovery-actions">
                  <button type="button" class="btn primary" disabled={boot().retrying} onClick={() => void retryBoot()}>
                    {boot().retrying ? t("boot.retrying") : t("boot.retryLibrary")}
                  </button>
                </div>
              </div>
            </Show>
          </div>
        </div>
      </div>
      <ChatComposer
        placeholder={t("home.placeholder")}
        boxRef={(el) => (box = el)}
        onFocus={setFocused}
        onTyped={() => setPulse((n) => n + 1)}
      />
    </div>
  )
}
