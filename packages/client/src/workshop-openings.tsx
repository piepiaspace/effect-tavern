import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import {
  Carousel,
  CarouselContent,
  CarouselIndicator,
  CarouselIndicatorGroup,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  CarouselViewport,
} from "@ui-sdk/solid/carousel"
import { type DialogHandle, Modal } from "./controls.tsx"
import { WorkshopRow } from "./workshop-fields.tsx"
import { t } from "./i18n.ts"
import { Clue, Next, Plus, Prev } from "./icons.tsx"
import { leaveInput } from "./layer-tabs.tsx"
import { lead } from "./manifest.ts"
import type { Opening } from "./manuscript.ts"

const MAX_PER_PAGE = 6
// Each opening row is 76px (4.75rem) tall with 8px gap between rows; pager footer + gap takes 48px.
const ROW_STRIDE = 84
const PAGER_RESERVE = 48

export const WorkshopOpenings = (props: {
  deskEl: () => HTMLElement | undefined
  openings: readonly Opening[]
  onAdd: () => void
  onOpen: (key: number) => void
  onRemove: (opening: Opening) => void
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
      return indexed.filter(({ opening }) =>
        `${opening.title}\n${opening.text}\n${opening.note ?? ""}`.toLowerCase().includes(needle),
      )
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
    return () => {
      observer.disconnect()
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
          <Carousel
            class="workshop-openings-carousel flex flex-col flex-1 gap-3 min-w-0 min-h-0 outline-none"
            aria-label={t("workshop.openings")}
            page={currentPage()}
            slidesPerPage={1}
            onPageChange={(next) => go(next)}
          >
            <CarouselViewport
              class="workshop-openings-viewport flex-1 min-h-0 overflow-x-auto overscroll-x-contain [scrollbar-width:none]"
              data-swipe={pages().length > 1 ? "own" : undefined}
            >
              <CarouselContent class="workshop-openings-track flex items-start">
                <For each={pages()} keyed={(n) => n}>
                  {(n) => {
                    return (
                      <CarouselItem class="workshop-openings-page flex-[0_0_100%] min-w-0">
                        <ul>
                          <For
                            each={listed().slice(n() * pageSize(), (n() + 1) * pageSize())}
                            keyed={(item) => item.opening.key}
                          >
                            {(item) => (
                              <WorkshopRow
                                index={item().index}
                                lead={item().opening.title}
                                text={lead(item().opening.text || item().opening.note || "")}
                                empty={t("workshop.openingText")}
                                onOpen={() => props.onOpen(item().opening.key)}
                                onRemove={() => props.onRemove(item().opening)}
                              />
                            )}
                          </For>
                        </ul>
                      </CarouselItem>
                    )
                  }}
                </For>
              </CarouselContent>
            </CarouselViewport>
            <Show when={pages().length > 1}>
              <footer class="workshop-openings-pager flex flex-none items-center justify-between h-9 gap-2 px-2 rounded-card bg-surface-2 shadow-1">
                <CarouselPrevious class="icon sm" aria-label={t("writing.prevPage")}>
                  <Prev />
                </CarouselPrevious>
                <div class="flex items-center gap-1">
                  <Show when={pages().length <= 7}>
                    <CarouselIndicatorGroup class="flex items-center gap-1" aria-label={t("workshop.openings")}>
                      <For each={pages()} keyed={(n) => n}>
                        {(n) => (
                          <CarouselIndicator
                            class="workshop-openings-dot"
                            page={n() + 1}
                            aria-label={t("writing.pageStatus", { page: n() + 1, total: pages().length })}
                          />
                        )}
                      </For>
                    </CarouselIndicatorGroup>
                  </Show>
                  <span class="tabular-nums ms-2 text-caption text-ink-3">
                    {currentPage()} / {pages().length}
                  </span>
                </div>
                <CarouselNext class="icon sm" aria-label={t("writing.nextPage")}>
                  <Next />
                </CarouselNext>
              </footer>
            </Show>
          </Carousel>
        </Show>
      </Show>
    </section>
  )
}

/** One opening at length: its own title heads the dialog, its words fill the rest. */
export const OpeningEditor = (props: {
  controller: DialogHandle
  opening: Opening | undefined
  onInput: (key: number, part: "title" | "note" | "text", value: string) => void
  onClose: () => void
}) => {
  const label = "pt-2 px-4 min-[72rem]:px-5 pb-0 text-ink-3 text-footnote"
  return (
    <Modal
      title={t("workshop.openings")}
      heading={() => (
        <Show when={props.opening}>
          {(o) => (
            <input
              class="modal-title-input"
              enterkeyhint="done"
              value={o().title}
              placeholder={t("workshop.openingTitle")}
              aria-label={t("workshop.openingTitle")}
              onInput={(ev) => props.onInput(o().key, "title", ev.currentTarget.value)}
              onKeyDown={leaveInput}
            />
          )}
        </Show>
      )}
      full
      controller={props.controller}
      onClose={() => props.onClose()}
    >
      <Show when={props.opening}>
        {(o) => (
          <div class="flex flex-1 min-h-0 flex-col">
            <Show when={o().note !== undefined}>
              <label class={label} for="workshop-opening-note">
                {t("workshop.openingNote")}
              </label>
              <textarea
                id="workshop-opening-note"
                class="well-full"
                aria-label={t("workshop.openingNote")}
                value={o().note}
                onInput={(ev) => props.onInput(o().key, "note", ev.currentTarget.value)}
              />
              <label class={label} for="workshop-opening-text">
                {t("workshop.openingText")}
              </label>
            </Show>
            <textarea
              id="workshop-opening-text"
              class="well-full"
              aria-label={t("workshop.openingText")}
              placeholder={t("workshop.openingText")}
              value={o().text}
              onInput={(ev) => props.onInput(o().key, "text", ev.currentTarget.value)}
            />
          </div>
        )}
      </Show>
    </Modal>
  )
}
