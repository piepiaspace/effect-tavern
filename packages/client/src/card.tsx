// The card page, as the new-story page (#120): the whole stage card. Left, the name,
// the introduction, one row of chips (manifest.ts) and the prompt's size; with two openings or more, their list; then
// the opening in the reader's measure, its size and the one action. Landed on when the story is empty, and from the
// sidebar's new story; Escape or Back returns (the empty reader is a valid place to be: its composer waits for an
// opening while the card has any).
// Browsing openings writes nothing: Begin greets the one shown, and it lands as the story's root; mid-story the same
// pick starts a new story beside the old one. A card with no opening begins on an empty line,
// the player's first words start it.
import type { ShownGreeting as Greeting } from "@effect-tavern/runtime/src/card.ts"
import type { ActiveContextView } from "@effect-tavern/runtime/src/projection.ts"
import { catalogOfTheater } from "@effect-tavern/runtime/src/theater.ts"
import { tokens } from "@effect-tavern/runtime/src/tokens.ts"
import { Button } from "@ui-sdk/solid/button"
import { createPopoverController, Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { askRemoveCard } from "./cards.tsx"
import { Segment, Switch } from "./controls.tsx"
import { Back, Change, Clue, Edit, Export, Next, Prev, Trash, Up } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"
import { admitsOpening, chips, lead } from "./manifest.ts"
import { galleryReadsEvent, resolveGallery } from "./media.ts"
import { Prose } from "./prose.tsx"
import { expand } from "@effect-tavern/runtime/src/names.ts"
import { openSettings } from "./settings-navigation.ts"
import {
  backOf,
  begin as beginStory,
  cardTabReq,
  clearCardTab,
  close,
  editCard,
  openCard,
  openGallery,
  peekCardTab,
  requestCardTab,
  type CardTab,
} from "./pages.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { activeStoryMatchesCard, card } from "./card-view.ts"
import { routing, stories } from "./library.ts"
import { log, working } from "./turn-state.ts"
import { path } from "./reading-line.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { cardFile, fetchContext, fetchDetail, onDownload } from "./wire.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 })
const emptyPeeked: ReadonlySet<string> = new Set()
export { openCard, openGallery, requestCardTab, type CardTab }

const catalogTitle = (c: CardView, catalogId: string): string => {
  const slot = c.media?.portraits?.find((s) => s.catalog === catalogId && s.label)
  if (slot?.label) return slot.label
  const boundIds = new Set(c.media?.illustrations?.map((b) => b.theater) ?? [])
  for (const p of c.layer.theaters) {
    if (boundIds.has(p.id) && p.label && catalogOfTheater(p) === catalogId) return p.label
  }
  return catalogId
}

/** What an opening runs to: its size, or that the model writes it once the story begins. */
const lengthOf = (g: Greeting, unit = ""): string =>
  g.narrated ? t("card.narrated") : `~${compact.format(tokens(g.text))}${unit}`

/** A size readout: the word, then `~N tokens` or what stands in for it. */
const Size = (props: { label: string; value: string; full?: boolean }) => (
  <span
    class={[
      "items-baseline gap-1 text-ink-3 text-footnote whitespace-nowrap",
      props.full ? "flex justify-between w-full" : "inline-flex",
    ]}
  >
    {props.label}
    <span class="text-ink-2 text-footnote font-medium tabular-nums">{props.value}</span>
  </span>
)

/** One opening in a list (the desktop column, the phone's sheet), one height for all: its number, its name when it has
 *  one and its length on the top row, and two lines of its prose below. */
const Line = (props: { g: Greeting; i: number }) => (
  <>
    <span class="flex items-baseline gap-2 min-w-0">
      <span class="flex-none text-ink-3 tabular-nums">{String(props.i + 1).padStart(2, "0")}</span>
      <span class="flex-1 min-w-0 truncate font-semibold text-ink">{props.g.title}</span>
      <span class="flex-none text-caption font-normal text-ink-3 tabular-nums">{lengthOf(props.g)}</span>
    </span>
    <span class="line-clamp-2 [block-size:2lh] leading-[1.55] font-normal whitespace-normal wrap-anywhere">
      {lead(props.g.text)}
    </span>
  </>
)

export const CardPage = () => {
  const view = read(card)
  const all = read(log)
  const line = read(path)
  const busy = read(working) // no new root under a turn in flight
  const route = read(routing)
  const lib = read(stories)
  const strip = read(tabs)
  const back = () => backOf(activeOf(strip()))
  const id = createMemo(() => view()?.id)
  const [at, setAt] = createSignal(() => (id(), 0))
  const [oq, setOq] = createSignal(() => (id(), ""))
  const [searching, setSearching] = createSignal(false)
  // Begin on its way, and which Begin it was: the story it makes does not change the key's words under the hand
  const [starting, setStarting] = createSignal<{ fresh: boolean } | null>(null)
  const [startFailed, setStartFailed] = createSignal(() => (id(), false))
  const [showAll, setShowAll] = createSignal(() => (id(), false))
  const [peeked, setPeeked] = createSignal<ReadonlySet<string>>(() => (id(), emptyPeeked))
  const openingsPop = createPopoverController()
  const inStory = () => all().nodes.size > 0
  const storyOpenForCard = createMemo(() => {
    const c = view()
    return !!c && activeStoryMatchesCard(c.id, lib()) && all().nodes.size > 0 && all().head !== null
  })
  const staticGallery = createMemo(() => resolveGallery(view()))
  const needsEvents = createMemo(() => galleryReadsEvent(view()))
  const [headEval, setHeadEval] = createSignal<{
    readonly storyId: number
    readonly cardId: string
    readonly headId: number
    readonly context: ActiveContextView
    readonly events?: readonly string[]
  } | null>(null)

  createEffect(
    () => {
      const c = view()
      const l = lib()
      const currentLog = all()
      if (!c || !storyOpenForCard() || !staticGallery().hasGated) return null
      const storyId = l?.current
      const headId = currentLog.head
      if (storyId == null || headId === null) return null
      return { storyId, cardId: c.id, headId, logVersion: currentLog, withEvents: needsEvents() }
    },
    (req) => {
      if (!req) return
      let cancelled = false
      const { storyId, cardId, headId, withEvents } = req
      void Promise.all([
        fetchContext(headId),
        withEvents ? fetchDetail(headId).then((d) => d.events) : Promise.resolve(undefined),
      ])
        .then(([context, events]) => {
          if (cancelled) return
          setHeadEval({ storyId, cardId, headId, context, ...(events !== undefined && { events }) })
        })
        .catch(() => {})
      return () => {
        cancelled = true
      }
    },
  )

  const matchedHead = createMemo(() => {
    if (!storyOpenForCard()) return null
    const c = view()
    const storyId = lib()?.current
    const headId = all().head
    const h = headEval()
    if (!c || storyId == null || headId === null || !h) return null
    return h.storyId === storyId && h.cardId === c.id && h.headId === headId ? h : null
  })
  const gallery = createMemo(() => {
    const openForCard = storyOpenForCard()
    const h = matchedHead()
    return resolveGallery(view(), {
      storyOpen: openForCard,
      pathNodes: openForCard ? line() : [],
      headContext: h ? { state: h.context.state, derived: h.context.derived } : null,
      headEvents: h?.events,
      showAll: showAll(),
      peekedKeys: peeked(),
    })
  })
  const cardHasGallery = createMemo(() => staticGallery().totalCount > 0)
  const cardNoOpenings = createMemo(() => (view()?.greetings.length ?? 0) === 0)
  const defaultTab = (): CardTab => (cardNoOpenings() && cardHasGallery() ? "gallery" : "opening")
  const tabReq = read(cardTabReq)
  const [tab, setTab] = createSignal<CardTab>(() => {
    const cid = id()
    tabReq()
    const pending = peekCardTab()
    if (pending !== null && (pending.card === "*" || pending.card === cid)) {
      return pending.tab === "gallery" && cardHasGallery() ? "gallery" : "opening"
    }
    return defaultTab()
  })
  createEffect(
    () => [id(), tabReq()] as const,
    ([cid]) => {
      if (cid !== undefined) clearCardTab(cid)
    },
  )
  onSettled(() => () => clearCardTab())
  const activeTab = (): CardTab => (tab() === "gallery" && cardHasGallery() ? "gallery" : "opening")
  const showOpeningsList = () => activeTab() === "opening" && openings().length > 1
  /** Begin lands in the open story: it is empty and of this card. Otherwise (a story in progress, none yet, an empty
   *  story of another card: this one was browsed from the shelf) Begin makes a new story of this card first. */
  const fresh = () => {
    const l = lib()
    const cur = l?.stories.find((s) => s.id === l.current)
    return !inStory() && cur?.card === view()?.id ? cur : undefined
  }
  const isFresh = () => starting()?.fresh ?? !!fresh()
  /** The openings as they read, the names in force; a hole still unfilled stays literal, marked (prose.tsx). */
  const openings = createMemo(() => {
    const c = view()
    return c ? c.greetings.map((g) => ({ ...g, text: expand(g.text.trim(), c.layer.names) })) : []
  })
  const opening = () => openings()[at()]
  const listed = createMemo(() =>
    openings()
      .map((g, i) => ({ g, i }))
      .filter(({ g }) => admitsOpening(g, oq())),
  )
  const begin = async () => {
    if (starting()) return
    const story = fresh()
    setStarting({ fresh: !!story })
    setStartFailed(false)
    try {
      await beginStory(view()!.id, at(), story?.id ?? null)
    } catch {
      setStartFailed(true)
    } finally {
      setStarting(null)
    }
  }
  /** The list column's keys: ↑ ↓ move the selection across the listed openings (Home / End to the ends), the prose follows. */
  const onKey = (e: KeyboardEvent & { currentTarget: HTMLElement }) => {
    const items = listed()
    if (!items.length) return
    const cur = items.findIndex((x) => x.i === at())
    const pos =
      e.key === "ArrowDown"
        ? Math.min((cur < 0 ? -1 : cur) + 1, items.length - 1)
        : e.key === "ArrowUp"
          ? Math.max((cur < 0 ? items.length : cur) - 1, 0)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : undefined
    if (pos === undefined) return
    e.preventDefault()
    setAt(items[pos].i)
    e.currentTarget.children[pos]?.scrollIntoView({ block: "nearest" })
  }
  const openingsHead = (popover = false) => (
    <div
      class={{
        "openings-head flex items-center flex-none gap-1 min-h-(--control-sm) text-ink-3 text-footnote": true,
        "py-1 px-2": popover,
      }}
    >
      <span class="flex-none">{t("card.opening")}</span>
      <label class="inline-search" data-open={searching() || !!oq() ? "true" : "false"}>
        <Clue aria-hidden="true" />
        <input
          type="search"
          enterkeyhint="search"
          placeholder={t("card.searchOpenings")}
          aria-label={t("card.searchOpenings")}
          value={oq()}
          onFocus={() => setSearching(true)}
          onBlur={() => setSearching(false)}
          onInput={(e) => setOq(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || (popover && !oq())) return
            e.preventDefault()
            if (popover) e.stopPropagation()
            setOq("")
            if (!popover) e.currentTarget.blur()
          }}
        />
      </label>
      <span class="ms-auto flex-none text-ink-2 text-footnote font-medium tabular-nums">
        {at() + 1} / {openings().length}
      </span>
    </div>
  )
  return (
    <div class="inspect manifest text-body">
      <Show when={view()}>
        {(c) => (
          <article class={{ cardsheet: true, many: showOpeningsList() }}>
            <section class="about flex flex-col flex-none" aria-label={t("card.card")}>
              <div class="title flex items-center gap-2">
                {/* Back only where there is somewhere to go: the story, or home under a card entered from it */}
                <Show when={back()}>
                  {(to) => (
                    <button
                      type="button"
                      class="icon"
                      aria-label={
                        to() === "home"
                          ? t("common.backToHome")
                          : to() === "workshop"
                            ? t("common.back")
                            : to() === "chat"
                              ? t("common.backToChat")
                              : t("common.backToStory")
                      }
                      onClick={close}
                    >
                      <Back />
                    </button>
                  )}
                </Show>
                <h1 class="flex-1 min-w-0 m-0 text-title font-[650] leading-tight tracking-[-0.02em] truncate">
                  {c().title}
                </h1>
                <span class="title-actions inline-flex items-center flex-none gap-0.5 text-ink-2">
                  <Tip class="icon sm" label={t("side.workshop")} onClick={() => void editCard(c().id)}>
                    <Edit />
                  </Tip>
                  <a
                    class="icon sm"
                    href={cardFile(c().id)}
                    download
                    aria-label={t("cards.exportCard")}
                    data-tip={t("cards.exportCard")}
                    onClick={(e) => void onDownload(e)?.catch(() => {})}
                  >
                    <Export />
                  </a>
                  <Tip class="icon sm" label={t("cards.removeCard")} onClick={() => askRemoveCard(c())}>
                    <Trash />
                  </Tip>
                </span>
              </div>
              <Show when={c().summary}>
                {(s) => (
                  <div class="intro wscroll [contain:none] min-h-0 overscroll-contain p-0" data-selectable>
                    <p class="m-0 text-ink-2 leading-[1.68] whitespace-pre-line">{s()}</p>
                  </div>
                )}
              </Show>
              {/* what the card is, in the harness's words */}
              <ul class="chips m-0 [list-style:''] flex flex-wrap gap-2">
                <For each={chips(c())} keyed={false}>
                  {(chip, i) => (
                    <li>
                      {/* a tap lists what the chip stands for (a phone has no hover title) */}
                      <Show
                        when={!!chip().items}
                        fallback={<span class="chip facet px-2 whitespace-nowrap">{chip().label}</span>}
                      >
                        <Popover>
                          <PopoverTrigger class="chip facet px-2 whitespace-nowrap">{chip().label}</PopoverTrigger>
                          <PopoverContent
                            id={`spec-${i}`}
                            class="spec-pop scroller overflow-y-auto overscroll-contain py-2 px-3 text-ink-2 font-normal whitespace-normal"
                            aria-label={chip().label}
                            side="bottom"
                            align="start"
                            sideOffset={4}
                          >
                            <ul class="m-0 p-0 [list-style:''] flex flex-col gap-0.5">
                              <For each={chip().items} keyed={false}>
                                {(x) => <li class="wrap-anywhere">{x()}</li>}
                              </For>
                            </ul>
                          </PopoverContent>
                        </Popover>
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
              {/* said up front: Begin works without one (an opening calls no model), the first line sent does not */}
              <Show when={!route().default}>
                <button
                  type="button"
                  class="self-start py-0.5 px-2 rounded-sm bg-warn-soft text-warn text-footnote font-semibold whitespace-nowrap"
                  onClick={() => openSettings("routing")}
                >
                  {t("app.goDefaultModel")}
                </button>
              </Show>
              <Size label={t("card.prompt")} value={`~${compact.format(c().tokens.head)} ${t("card.tokens")}`} full />
              <Show when={cardHasGallery()}>
                <div class="flex items-center gap-2 pt-1">
                  <Segment
                    label={t("common.view")}
                    value={activeTab()}
                    options={[
                      { value: "opening", label: t("card.opening") },
                      { value: "gallery", label: t("card.gallery") },
                    ]}
                    onPick={setTab}
                  />
                </div>
              </Show>
            </section>
            <Show when={showOpeningsList()}>
              <div class="openings-wrap">
                {openingsHead()}
                <ul
                  class="openings -m-2 p-2 [list-style:''] flex flex-col gap-2 overflow-x-hidden overflow-y-auto overscroll-contain"
                  role="listbox"
                  tabindex="0"
                  aria-label={t("card.pickOpening")}
                  aria-activedescendant={`opening-${at()}`}
                  onKeyDown={onKey}
                >
                  <For each={listed()} keyed={(x) => x.i}>
                    {(x) => (
                      <li
                        id={`opening-${x().i}`}
                        role="option"
                        class="version flex-none flex-col items-stretch gap-1 p-3 rounded-card text-footnote cursor-default"
                        aria-selected={x().i === at() ? "true" : "false"}
                        onClick={() => setAt(x().i)}
                      >
                        <Line g={x().g} i={x().i} />
                      </li>
                    )}
                  </For>
                  <Show when={!listed().length}>
                    <li class="py-3 px-2 text-ink-3 text-footnote text-center">{t("card.noOpeningMatch")}</li>
                  </Show>
                </ul>
              </div>
            </Show>
            <Show when={activeTab() === "opening"}>
              <section class="opening flex flex-col min-h-0 w-full" aria-label={t("card.opening")}>
                <Show
                  when={opening()}
                  fallback={
                    <div class="well empty min-h-0 flex flex-col items-center justify-center text-center text-ink-3">
                      <p class="text-body leading-body">{t("card.noOpening")}</p>
                    </div>
                  }
                >
                  {(g) => (
                    <div class="well min-h-0 flex flex-col">
                      <div class="wscroll flex flex-col flex-1 min-h-0 w-full overscroll-contain gap-(--gap-item) font-prose text-prose leading-prose wrap-anywhere">
                        <Show when={g().title}>
                          {(title) => (
                            <h2 class="m-0 font-sans text-heading leading-tight font-[650] text-ink">{title()}</h2>
                          )}
                        </Show>
                        <Show when={g().narrated} fallback={<Prose text={g().text} />}>
                          <p class="m-0 font-sans text-body leading-body text-ink-2">{g().text}</p>
                        </Show>
                      </div>
                    </div>
                  )}
                </Show>
                <footer class="foot flex-none flex items-center">
                  {/* the phone's stepper and its sheet; the desktop has the list column instead (card.css) */}
                  <Show when={openings().length > 1}>
                    <span class="siblings">
                      <button
                        class="icon"
                        aria-label={t("card.prevOpening")}
                        disabled={at() === 0}
                        onClick={() => setAt(at() - 1)}
                      >
                        <Prev />
                      </button>
                      <Popover controller={openingsPop}>
                        <PopoverTrigger
                          class="inline-flex items-center gap-1 text-footnote font-[550] whitespace-nowrap [&_svg]:size-[11px] [&_svg]:text-ink-3"
                          aria-label={t("card.pickOpening")}
                        >
                          {at() + 1} / {openings().length}
                          <Up />
                        </PopoverTrigger>
                        <PopoverContent
                          id="openings"
                          class="versions"
                          aria-label={t("card.pickOpening")}
                          side="top"
                          align="start"
                          sideOffset={8}
                        >
                          {openingsHead(true)}
                          <For each={listed()} keyed={(x) => x.i}>
                            {(x) => (
                              <button
                                type="button"
                                class="version flex-none flex-col items-stretch gap-1 p-3 rounded-base text-footnote cursor-default"
                                aria-current={x().i === at() ? "true" : undefined}
                                onClick={() => {
                                  setAt(x().i)
                                  openingsPop.close()
                                }}
                              >
                                <Line g={x().g} i={x().i} />
                              </button>
                            )}
                          </For>
                          <Show when={!listed().length}>
                            <div class="py-3 px-2 text-ink-3 text-footnote text-center">{t("card.noOpeningMatch")}</div>
                          </Show>
                        </PopoverContent>
                      </Popover>
                      <button
                        class="icon"
                        aria-label={t("card.nextOpening")}
                        disabled={at() === openings().length - 1}
                        onClick={() => setAt(at() + 1)}
                      >
                        <Next />
                      </button>
                    </span>
                  </Show>
                  <Show when={opening()}>
                    {(g) => <Size label={t("card.opening")} value={lengthOf(g(), " " + t("card.tokens"))} />}
                  </Show>
                  <Show when={startFailed()}>
                    <span class="warn" role="alert">
                      {t("card.startFailed")}
                    </span>
                  </Show>
                  <Button
                    type="button"
                    class={{
                      "begin ms-auto flex-none inline-flex items-center gap-1 h-(--control) px-4 rounded-pill text-body font-semibold active:scale-[0.98] [&_svg]:size-[15px]": true,
                      "bg-primary text-primary-ink shadow-1": isFresh(),
                      "bg-fill text-ink": !isFresh(),
                    }}
                    disabled={busy() || !!starting()}
                    onClick={() => void begin()}
                  >
                    {isFresh() ? t("card.begin") : t("side.newStory")}
                    <Change />
                  </Button>
                </footer>
              </section>
            </Show>
            <Show when={activeTab() === "gallery"}>
              <section class="gallery flex flex-col min-h-0 w-full min-w-0" aria-label={t("card.gallery")}>
                <header class="gallery-head flex flex-none items-center justify-between flex-wrap gap-2 min-h-(--control)">
                  <span class="inline-flex items-baseline gap-2 text-footnote font-semibold text-ink-2">
                    <span>{t("card.gallery")}</span>
                    <span class="gallery-count text-ink-2 text-footnote font-medium tabular-nums">
                      {gallery().unlockedCount} / {gallery().totalCount}
                    </span>
                  </span>
                  <Show when={gallery().hasGated}>
                    <div class="inline-flex items-center ms-auto gap-2 text-ink-2 text-footnote">
                      <span>{t("card.showAll")}</span>
                      <Switch
                        on={showAll()}
                        label={t("card.showAll")}
                        onFlip={() => {
                          const next = !showAll()
                          setShowAll(next)
                          if (!next) setPeeked(emptyPeeked)
                        }}
                      />
                    </div>
                  </Show>
                </header>
                <div class="gallery-scroll scroller flex flex-col flex-1 min-h-0 gap-6 overscroll-contain">
                  <For each={gallery().catalogs} keyed={(cat) => cat.id}>
                    {(cat) => (
                      <div class="flex flex-col gap-3" data-catalog={cat().id}>
                        <Show when={gallery().catalogs.length > 1}>
                          <h2 class="m-0 text-ink-3 text-footnote font-semibold leading-body">
                            {catalogTitle(c(), cat().id)}
                          </h2>
                        </Show>
                        <div class="grid grid-cols-[repeat(auto-fill,minmax(min(10.5rem,100%),1fr))] gap-3 items-start">
                          <For each={cat().items} keyed={(item) => item.id}>
                            {(item) => (
                              <figure
                                class="gallery-tile flex flex-col m-0 min-w-0 gap-1"
                                data-catalog={item().catalog}
                                data-item={item().id}
                                data-state={item().masked ? "masked" : "revealed"}
                              >
                                <MediaFrame
                                  class="gallery-frame"
                                  focus={item().focus}
                                  aspect={item().aspect}
                                  masked={item().masked}
                                  lazy
                                  src={item().masked ? undefined : item().url}
                                  label={item().masked ? t("card.spoiler") : item().label}
                                  onUnmask={() =>
                                    setPeeked((prev) => (prev.has(item().key) ? prev : new Set(prev).add(item().key)))
                                  }
                                  lightbox={!item().masked}
                                />
                                <figcaption
                                  class="gallery-caption min-h-[calc(var(--text-footnote)*var(--leading-body))] text-ink-2 text-footnote leading-body whitespace-normal wrap-anywhere"
                                  aria-hidden={item().masked ? "true" : undefined}
                                >
                                  {item().revealed ? item().label : ""}
                                </figcaption>
                              </figure>
                            )}
                          </For>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </section>
            </Show>
          </article>
        )}
      </Show>
    </div>
  )
}
