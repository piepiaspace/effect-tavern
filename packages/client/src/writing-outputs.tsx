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
import { dialogHandle, Modal, Switch } from "./controls.tsx"
import { Next, Prev } from "./icons.tsx"
import { t } from "./i18n.ts"
import { KIND_LABEL, productKind } from "./pack.ts"
import { openSettings } from "./settings-navigation.ts"
import { card, cardTitle, packs } from "./store.ts"

export type Output = CardView["layer"]["products"][number]

function kind(product: Output) {
  const name = t(KIND_LABEL[productKind(product)])
  return productKind(product) === "theater"
    ? [name, product.trigger === "demand" ? t("packs.onDemand") : t("packs.everyTurn")].join(" · ")
    : name
}

export function OutputsSection(props: {
  pageEl: () => HTMLElement | undefined
  /** Whether an output shows as on: the page's optimistic answer while its switch's write is out. */
  on: (product: Output) => boolean
  onToggle: (product: Output) => void
}) {
  const view = read(card)
  const list = read(packs)
  const products = createProjection(
    () => view()?.layer.products.filter((p) => p.role !== "world") ?? [],
    [] as Output[],
    { key: "id" },
  )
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
    <section class="woutputs" ref={region} aria-label={t("packs.tabProducts")}>
      <div class="woutputs-head block-title hrow" ref={heading}>
        <div class="woutputs-title hrow">
          <h3>{t("packs.tabProducts")}</h3>
          <span class="tag mono">
            {activeCount()} / {products.length}
          </span>
        </div>
        <Show when={products.length}>
          <div class="woutputs-filter hrow-inline" role="group" aria-label={t("packs.tabProducts")}>
            <For each={[false, true]}>
              {(enabled) => (
                <Button
                  class="wfilter-pill"
                  aria-pressed={onlyActive() === enabled ? "true" : "false"}
                  onClick={() => {
                    setOnlyActive(enabled)
                    setPage(1)
                  }}
                >
                  {enabled ? t("writing.filterActive") : t("prompts.filterAll")}
                </Button>
              )}
            </For>
          </div>
        </Show>
      </div>
      <Show
        when={pages().length}
        fallback={<p class="wprod-empty">{onlyActive() ? t("writing.noActiveProducts") : t("packs.noProducts")}</p>}
      >
        <Carousel class="wprod-pages" aria-label={t("packs.tabProducts")} page={currentPage()} onPageChange={setPage}>
          <CarouselViewport class="wprod-viewport vfill" data-swipe={pages().length > 1 ? "own" : undefined}>
            <CarouselContent class="wprod-content">
              <For each={pages()} keyed={(n) => n}>
                {(n) => (
                  <CarouselItem class="wprod-list vstack">
                    <For each={filtered().slice(n() * pageSize(), (n() + 1) * pageSize())} keyed={(p) => p.id}>
                      {(p, i) => {
                        const name = () => [owner(p()), n() * pageSize() + i() + 1, title(p())].join(" · ")
                        return (
                          <div class="wprod-row hrow" data-off={props.on(p()) ? undefined : "true"}>
                            <Button
                              class="edit-product"
                              aria-label={t("writing.readAsset", { name: name() })}
                              onClick={() => {
                                setDetail(p())
                                void details.open()
                              }}
                            >
                              <strong class="wprod-title">{title(p())}</strong>
                              <span class="prod-tags">
                                <span class="tag">{kind(p())}</span>
                                <span class="tag clip">
                                  {p().from === "card"
                                    ? cardTitle(view())
                                    : list().find((item) => item.id === p().from)?.name || t("prompts.untitled")}
                                </span>
                              </span>
                              <span class="prod-preview">{p().text}</span>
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
            <footer class="wprod-pager hrow">
              <CarouselPrevious class="icon sm" aria-label={t("writing.prevPage")}>
                <Prev />
              </CarouselPrevious>
              <div class="wprod-dots hrow">
                <Show when={pages().length <= 7}>
                  <CarouselIndicatorGroup class="wprod-dots hrow" aria-label={t("packs.tabProducts")}>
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
                <span class="wprod-page-num mono">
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
              <div class="modal-body vstack vfill">
                <div class="prod-tags">
                  <span class="tag">{kind(p())}</span>
                  <span class="tag">{owner(p())}</span>
                </div>
                <p class="writing-body">{p().text}</p>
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
