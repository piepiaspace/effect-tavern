import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { Button } from "@ui-sdk/solid/button"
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
import { createMemo, createProjection, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { dialogHandle, Modal, Switch, Segment } from "./controls.tsx"
import { Next, Prev } from "./icons.tsx"
import { t } from "./i18n.ts"
import { KIND_LABEL, productKind, productMode, productModeLabel } from "./pack.ts"
import { openSettings } from "./settings-navigation.ts"
import { card } from "./card-view.ts"
import { cardTitle, packs } from "./library.ts"

export type Output = CardView["layer"]["theaters"][number]

export function outputLabel(
  product: Pick<Output, "id" | "surface" | "trigger" | "judge">,
  card: Pick<CardView, "media" | "views"> | null | undefined,
) {
  const media = card?.media
  const surface = media?.illustrations?.some((binding) => binding.theater === product.id)
    ? "writing.kindIllustration"
    : media?.bgm?.theater === product.id
      ? "writing.kindBgm"
      : card?.views?.some((view) => view.consumes?.includes(product.id))
        ? "writing.kindView"
        : KIND_LABEL[productKind(product)]
  return [t(surface), productModeLabel(productMode(product))].join(" · ")
}

export function OutputsSection(props: {
  pageEl: () => HTMLElement | undefined
  /** Whether an output shows as on: the page's optimistic answer while its switch's write is out. */
  on: (product: Output) => boolean
  onToggle: (product: Output) => void
}) {
  const view = read(card)
  const list = read(packs)
  const products = createProjection(() => view()?.layer.theaters ?? [], [] as Output[], { key: "id" })
  const activeCount = createMemo(() => {
    let count = 0
    for (const p of products) if (props.on(p)) count++
    return count
  })
  const [onlyActive, setOnlyActive] = createSignal(false)
  const filtered = () => (onlyActive() ? products.filter((p) => props.on(p)) : products)
  const [page, setPage] = createSignal(1)
  const [available, setAvailable] = createSignal<number | null>(null)
  let region!: HTMLElement
  let heading!: HTMLDivElement
  onSettled(() => {
    const measure = () => {
      const fixed = getComputedStyle(props.pageEl()!).overflowY === "hidden"
      const gap = parseFloat(getComputedStyle(region).rowGap)
      setAvailable(fixed ? region.clientHeight - heading.offsetHeight - gap : null)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(region)
    observer.observe(heading)
    measure()
    return () => observer.disconnect()
  })
  const pageSize = createMemo(() => {
    const height = available()
    if (height === null) return 4
    // Cards are 96px tall with 8px between them. Reserve the footer only when paging.
    if (filtered().length * 104 - 8 <= height) return Math.max(1, filtered().length)
    return Math.max(1, Math.floor((height - 48 + 8) / 104))
  })
  const pageCount = createMemo(() => Math.ceil(filtered().length / pageSize()))
  const pages = createMemo(() => Array.from({ length: pageCount() }, (_, i) => i))
  const currentPage = () => Math.max(1, Math.min(page(), pages().length))
  const owner = (p: Output) =>
    p.from === "card"
      ? t("writing.fromCard", { name: cardTitle(view()) })
      : t("writing.fromPack", { name: list().find((item) => item.id === p.from)?.name || t("prompts.untitled") })
  const title = (p: Output) => p.label || t("prompts.untitled")
  const details = dialogHandle()
  const [detail, setDetail] = createSignal<Output | null>(null)
  return (
    <section class="woutputs flex flex-col gap-3 min-w-0 min-h-0" ref={region} aria-label={t("packs.tabProducts")}>
      <div
        class="block-title flex-none flex flex-wrap items-center justify-between gap-2 min-h-(--control)"
        ref={heading}
      >
        <div class="woutputs-title flex items-center gap-2 min-w-0">
          <h3>{t("packs.tabProducts")}</h3>
          <span class="tag tabular-nums">
            {activeCount()} / {products.length}
          </span>
        </div>
        <Show when={products.length}>
          <Segment
            small
            label={t("prompts.filterLabel")}
            value={onlyActive() ? "active" : "all"}
            options={[
              { value: "all", label: t("prompts.filterAll") },
              { value: "active", label: t("writing.filterActive") },
            ]}
            onPick={(v) => {
              setOnlyActive(v === "active")
              setPage(1)
            }}
          />
        </Show>
      </div>
      <Show
        when={pages().length}
        fallback={
          <p class="wprod-empty m-0 py-8 px-4 text-center text-ink-3 text-footnote rounded-card bg-surface-2 shadow-1">
            {onlyActive() ? t("writing.noActiveProducts") : t("packs.noProducts")}
          </p>
        }
      >
        <Carousel
          class="flex flex-col flex-1 gap-3 min-w-0 min-h-0 outline-none"
          aria-label={t("packs.tabProducts")}
          page={currentPage()}
          onPageChange={setPage}
        >
          <CarouselViewport
            class="carousel-bleed flex-1 min-h-0 overflow-x-auto overscroll-x-contain [scrollbar-width:none]"
            data-swipe={pages().length > 1 ? "own" : undefined}
          >
            <CarouselContent class="flex items-start">
              <For each={pages()} keyed={(n) => n}>
                {(n) => (
                  <CarouselItem class="flex flex-col flex-[0_0_100%] min-w-0 px-4 gap-2">
                    <For each={filtered().slice(n() * pageSize(), (n() + 1) * pageSize())} keyed={(p) => p.id}>
                      {(p, i) => {
                        const name = () => [owner(p()), n() * pageSize() + i() + 1, title(p())].join(" · ")
                        return (
                          <div
                            class="wprod-row relative flex flex-none items-center h-24 gap-3 py-3 px-4 rounded-card bg-surface-2 shadow-1 transition-[background-color,box-shadow] duration-200 hover:bg-surface-3 hover:shadow-2"
                            data-off={props.on(p()) ? undefined : "true"}
                          >
                            <Button
                              class="edit-product flex-1 min-w-0 h-full flex flex-col justify-center gap-1 p-0 text-start"
                              aria-label={t("writing.readAsset", { name: name() })}
                              onClick={() => {
                                setDetail(p())
                                void details.open()
                              }}
                            >
                              <strong class="wprod-title truncate text-body font-semibold leading-[1.3]">
                                {title(p())}
                              </strong>
                              <span class="flex min-w-0 gap-1">
                                <span class="tag">{outputLabel(p(), view())}</span>
                                <span class="tag clip">
                                  {p().from === "card"
                                    ? cardTitle(view())
                                    : list().find((item) => item.id === p().from)?.name || t("prompts.untitled")}
                                </span>
                              </span>
                              <span class="text-ink-3 leading-[1.35] text-caption line-clamp-1">{p().text}</span>
                            </Button>
                            <Switch
                              label={t("writing.toggleAsset", { name: name() })}
                              on={props.on(p())}
                              onFlip={() => props.onToggle(p())}
                            />
                          </div>
                        )
                      }}
                    </For>
                  </CarouselItem>
                )}
              </For>
            </CarouselContent>
          </CarouselViewport>
          <Show when={pages().length > 1}>
            <footer class="wprod-pager flex flex-none items-center justify-between h-9 gap-2 px-2 rounded-card bg-surface-2 shadow-1">
              <CarouselPrevious class="icon sm" aria-label={t("writing.prevPage")}>
                <Prev />
              </CarouselPrevious>
              <div class="flex items-center gap-1">
                <Show when={pages().length <= 7}>
                  <CarouselIndicatorGroup class="flex items-center gap-1" aria-label={t("packs.tabProducts")}>
                    <For each={pages()} keyed={(n) => n}>
                      {(n) => (
                        <CarouselIndicator
                          class="wprod-dot"
                          page={n() + 1}
                          aria-label={t("writing.pageStatus", { page: n() + 1, total: pages().length })}
                        />
                      )}
                    </For>
                  </CarouselIndicatorGroup>
                </Show>
                <span class="wprod-page-num tabular-nums ms-2 text-caption text-ink-3">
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
      <Modal title={detail() ? title(detail()!) : t("packs.tabProducts")} controller={details}>
        <Show when={detail()}>
          {(p) => (
            <>
              <div class="modal-body">
                <div class="flex min-w-0 gap-1">
                  <span class="tag">{outputLabel(p(), view())}</span>
                  <span class="tag">{owner(p())}</span>
                </div>
                <p class="writing-body whitespace-pre-wrap wrap-anywhere">{p().text}</p>
              </div>
              <Show when={p().from !== "card"}>
                <div class="modal-foot">
                  <Button
                    class="btn sm"
                    onClick={() => {
                      details.close()
                      openSettings("packs", p().from, { tab: "products", itemId: p().id })
                    }}
                  >
                    {t("promptTree.jumpEditor")}
                  </Button>
                </div>
              </Show>
            </>
          )}
        </Show>
      </Modal>
    </section>
  )
}
