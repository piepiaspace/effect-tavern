import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { WorkshopRow } from "./director-fields.tsx"
import { t } from "./i18n.ts"
import { Clue, Next, Plus, Prev } from "./icons.tsx"
import type { Opening } from "./manuscript.ts"

const MAX_PER_PAGE = 6
// Each opening row is 76px (4.75rem) tall with 8px gap between rows; pager footer + gap takes 48px.
const ROW_STRIDE = 84
const PAGER_RESERVE = 48
const WHEEL_THRESHOLD = 24
const WHEEL_COOLDOWN_MS = 360
const WHEEL_IDLE_MS = 140
const SWIPE_THRESHOLD = 40

export const WorkshopOpenings = (props: {
  deskEl: () => HTMLElement | undefined
  openings: readonly Opening[]
  onAdd: () => void
  onOpen: (key: number) => void
  onRemove: (key: number, text: string) => void
}) => {
  const [query, setQuery] = createSignal("")
  const [page, setPage] = createSignal(1)
  const [available, setAvailable] = createSignal<number | null>(null)
  let pane!: HTMLElement
  let heading!: HTMLDivElement

  const listed = createMemo(
    () => {
      const indexed = props.openings.map((opening, index) => ({ opening, index }))
      const needle = query().trim().toLowerCase()
      if (!needle) return indexed
      return indexed.filter(({ opening }) => `${opening.text}\n${opening.note ?? ""}`.toLowerCase().includes(needle))
    },
    {
      equals: (a, b) =>
        a.length === b.length && a.every((x, i) => x.opening === b[i].opening && x.index === b[i].index),
    },
  )

  const pageSize = createMemo(() => {
    const height = available()
    if (height === null) return MAX_PER_PAGE
    if (listed().length <= MAX_PER_PAGE && listed().length * ROW_STRIDE - 8 <= height) return MAX_PER_PAGE
    const fit = Math.floor((height - PAGER_RESERVE + 8) / ROW_STRIDE)
    return Math.max(1, Math.min(MAX_PER_PAGE, fit))
  })

  const pageCount = createMemo(() => Math.ceil(listed().length / pageSize()))
  const pages = createMemo(() => Array.from({ length: pageCount() }, (_, i) => i), {
    equals: (a, b) => a.length === b.length,
  })
  const currentPage = () => Math.max(1, Math.min(page(), Math.max(1, pages().length)))
  const canPrev = () => currentPage() > 1
  const canNext = () => currentPage() < pages().length

  const go = (next: number) => {
    const total = Math.max(1, pages().length)
    setPage(Math.max(1, Math.min(next, total)))
  }

  onSettled(() => {
    const measure = () => {
      const desk = props.deskEl()
      const fixed = !!desk && getComputedStyle(desk).overflowY === "hidden"
      const gap = parseFloat(getComputedStyle(pane).rowGap) || 0
      setAvailable(fixed ? Math.max(0, pane.clientHeight - heading.offsetHeight - gap) : null)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    observer.observe(heading)
    measure()

    let accum = 0
    let lockedUntil = 0
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const resetAccum = () => {
      accum = 0
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    const onWheel = (e: WheelEvent) => {
      if (pages().length <= 1) return
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || e.deltaX === 0) return
      e.preventDefault()
      const now = performance.now()
      if (now < lockedUntil) return
      if (accum !== 0 && Math.sign(e.deltaX) !== Math.sign(accum)) accum = 0
      accum += e.deltaX
      clearTimeout(idleTimer)
      idleTimer = setTimeout(resetAccum, WHEEL_IDLE_MS)
      if (Math.abs(accum) >= WHEEL_THRESHOLD) {
        const dir = accum > 0 ? 1 : -1
        resetAccum()
        lockedUntil = now + WHEEL_COOLDOWN_MS
        go(currentPage() + dir)
      }
    }

    let touchX = 0
    let touchY = 0
    const onTouchStart = (e: TouchEvent) => {
      const t0 = e.touches[0]
      if (!t0) return
      touchX = t0.clientX
      touchY = t0.clientY
    }
    const onTouchEnd = (e: TouchEvent) => {
      if (pages().length <= 1) return
      const t0 = e.changedTouches[0]
      if (!t0) return
      const dx = t0.clientX - touchX
      const dy = t0.clientY - touchY
      if (Math.abs(dx) >= SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy)) {
        go(currentPage() + (dx < 0 ? 1 : -1))
      }
    }

    pane.addEventListener("wheel", onWheel, { passive: false })
    pane.addEventListener("touchstart", onTouchStart, { passive: true })
    pane.addEventListener("touchend", onTouchEnd, { passive: true })
    return () => {
      observer.disconnect()
      clearTimeout(idleTimer)
      pane.removeEventListener("wheel", onWheel)
      pane.removeEventListener("touchstart", onTouchStart)
      pane.removeEventListener("touchend", onTouchEnd)
    }
  })

  const handleAdd = () => {
    if (query()) setQuery("")
    props.onAdd()
    const nextPages = Math.ceil((props.openings.length + 1) / pageSize())
    setPage(Math.max(1, nextPages))
  }

  return (
    <section aria-labelledby="workshop-openings" class="workshop-openings-pane" ref={pane}>
      <div class="workshop-head workshop-openings-head flex items-center gap-2 min-h-control pl-0.5" ref={heading}>
        <div class="flex items-baseline gap-2 flex-none">
          <h2 id="workshop-openings">{t("workshop.openings")}</h2>
          <Show when={props.openings.length > 0}>
            <span class="text-caption text-ink-3 tabular-nums">
              {query().trim() ? `${listed().length} / ${props.openings.length}` : props.openings.length}
            </span>
          </Show>
        </div>
        <div class="flex items-center gap-2 ml-auto min-w-0">
          <Show when={props.openings.length > 0}>
            <label class="workshop-openings-search">
              <Clue aria-hidden="true" />
              <input
                type="search"
                enterkeyhint="search"
                placeholder={t("card.searchOpenings")}
                aria-label={t("card.searchOpenings")}
                value={query()}
                onInput={(e) => {
                  setQuery(e.currentTarget.value)
                  setPage(1)
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Escape") return
                  e.preventDefault()
                  if (query()) {
                    setQuery("")
                    setPage(1)
                  } else {
                    e.currentTarget.blur()
                  }
                }}
              />
            </label>
          </Show>
          <button type="button" class="icon sm" aria-label={t("workshop.addOpening")} onClick={handleAdd}>
            <Plus />
          </button>
        </div>
      </div>
      <Show
        when={props.openings.length > 0}
        fallback={
          <div class="workshop-openings-empty">
            <button type="button" class="btn ghost" onClick={handleAdd}>
              <Plus aria-hidden="true" />
              <span>{t("workshop.addOpening")}</span>
            </button>
          </div>
        }
      >
        <Show
          when={pages().length > 0}
          fallback={
            <div class="workshop-openings-empty">
              <p class="m-0 text-footnote text-ink-3">{t("card.noOpeningMatch")}</p>
            </div>
          }
        >
          <div
            class="workshop-openings-carousel flex flex-col flex-1 gap-3 min-w-0 min-h-0"
            role="region"
            aria-roledescription="carousel"
            aria-label={t("workshop.openings")}
          >
            <div
              class="workshop-openings-viewport flex-1 min-h-0 overflow-hidden"
              data-swipe={pages().length > 1 ? "own" : undefined}
              onKeyDown={(e) => {
                if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
                if (e.key === "ArrowRight") {
                  e.preventDefault()
                  go(currentPage() + 1)
                } else if (e.key === "ArrowLeft") {
                  e.preventDefault()
                  go(currentPage() - 1)
                }
              }}
            >
              <div
                class="workshop-openings-track flex items-start"
                style={{ transform: `translate3d(${(1 - currentPage()) * 100}%, 0, 0)` }}
              >
                <For each={pages()} keyed={(n) => n}>
                  {(n) => {
                    const active = () => n() + 1 === currentPage()
                    return (
                      <div
                        class="workshop-openings-page flex-[0_0_100%] min-w-0"
                        role="group"
                        aria-roledescription="slide"
                        aria-label={t("writing.pageStatus", { page: n() + 1, total: pages().length })}
                        inert={!active() || undefined}
                      >
                        <ul>
                          <For
                            each={listed().slice(n() * pageSize(), (n() + 1) * pageSize())}
                            keyed={(item) => item.opening.key}
                          >
                            {(item) => (
                              <WorkshopRow
                                index={item().index}
                                text={item().opening.text || item().opening.note || ""}
                                empty={t("workshop.openingText")}
                                onOpen={() => props.onOpen(item().opening.key)}
                                onRemove={() =>
                                  props.onRemove(item().opening.key, item().opening.text || item().opening.note || "")
                                }
                              />
                            )}
                          </For>
                        </ul>
                      </div>
                    )
                  }}
                </For>
              </div>
            </div>
            <Show when={pages().length > 1}>
              <footer class="workshop-openings-pager flex flex-none items-center justify-between h-9 gap-2 px-2 rounded-card bg-surface-2 shadow-1">
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("writing.prevPage")}
                  disabled={!canPrev()}
                  onClick={() => go(currentPage() - 1)}
                >
                  <Prev />
                </button>
                <div class="flex items-center gap-1">
                  <Show when={pages().length <= 7}>
                    <div class="flex items-center gap-1">
                      <For each={pages()} keyed={(n) => n}>
                        {(n) => (
                          <button
                            type="button"
                            class="workshop-openings-dot"
                            aria-current={n() + 1 === currentPage() ? "page" : undefined}
                            aria-label={t("writing.pageStatus", { page: n() + 1, total: pages().length })}
                            onClick={() => go(n() + 1)}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                  <span class="tabular-nums ms-2 text-caption text-ink-3">
                    {currentPage()} / {pages().length}
                  </span>
                </div>
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("writing.nextPage")}
                  disabled={!canNext()}
                  onClick={() => go(currentPage() + 1)}
                >
                  <Next />
                </button>
              </footer>
            </Show>
          </div>
        </Show>
      </Show>
    </section>
  )
}
