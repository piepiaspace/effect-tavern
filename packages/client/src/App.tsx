import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { TimelineNode as Node, InvocationToken } from "@effect-tavern/runtime/src/projection.ts"
// One screen: the reading line as sections, the draft growing at its end, a composer at the bottom. A turn's actions
// sit under what they act on (#101): a row under the player's bubble (revise, copy), a row under the prose (the
// Record pill, drawn when the turn has a ledger and opening a full-page sheet of it, src/record.ts projecting it; the
// 小剧场 menu; the version count; Swipe / Reword / Edit), the turn's 小剧场 between its prose and that row; the last
// section carries the Options container, whose rows fill
// the composer and never send. The frame around it is the shell's (shell.tsx, #117): the sidebar of cards and
// stories with the persona and writing rows, the reader's keys (Timeline, Inspector, 读数), and under 72rem the
// phone's drawer and sheets. The pages (home, card, Timeline, Settings, Writing, 读数: Status and the portraits;
// Inspect) fill the stage card over the reader, which stays mounted under them so
// a turn in flight keeps streaming. The sheets are dialogs and the snippet menu a popover over the box, both
// @ui-sdk's (#181): it holds the behaviour, the styles are ours. This file is the reader: the flow and the column; readings.tsx draws the
// Record's pieces, composer.tsx the box, inspector.tsx the Inspect page, bridge.ts the atom → accessor read they all use.
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import type { JSX } from "@solidjs/web"
import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  For,
  isPending,
  lazy,
  Loading,
  onSettled,
  Show,
} from "solid-js"
import { read } from "./bridge.ts"
import { readerAnchor } from "./frontend/host.ts"
import { ReaderFrontendShell } from "./frontend/shell-surfaces.tsx"
import { hasLatestViews, LatestViewSlot, NodeViewSlots } from "./frontend/surfaces.tsx"
import { Composer } from "./composer.tsx"
import { copyText } from "./host.ts"
import { Home } from "./home.tsx"
import { imeController } from "./ime.ts"
import { Back, Check, Close, Copy, Down, Edit, Insert, Warning } from "./icons.tsx"
import { blocks } from "./markdown.ts"
import { Prose } from "./prose.tsx"
import {
  claimedNodeTheaters,
  Demand,
  Failed,
  RecordSheet,
  sameIds,
  StageMenu,
  SettleTurn,
  Settlement,
  Rewrite,
  StatusPage,
  Theater,
} from "./readings.tsx"
import { lineOf, suggestions, versions } from "./record.ts"
import { Shell } from "./shell.tsx"
import { shrinkwrap } from "./shrinkwrap.ts"
import { Swipe } from "./swipe.ts"
import { VersionsPicker } from "./versions-picker.tsx"
import { wide } from "./viewport.ts"
import {
  childrenByParent,
  updateComposition,
  dismiss,
  draft,
  draftParent,
  drafting,
  drawn,
  editing,
  error,
  isEditing,
  isRevising,
  log,
  lost,
  page,
  path,
  prose,
  registry,
  isRunning,
  stories,
  revise,
  revising,
  setReaderCovered,
  settling,
  stage,
  stageNames,
  storyCard,
  type Draft as DraftState,
  type Failure,
  type Id,
  type Page,
  working,
} from "./store.ts"
import { Tip } from "./tooltip.tsx"
import { turn } from "./turn.ts"
import { fetchStories } from "./wire.ts"
import { leadKind, settleKind, TurnStatus } from "./turn-status.tsx"
import { mountBack } from "./back.ts"
import { close, onKey, pageCode } from "./pages.ts"
import { scroll } from "./tabs.ts"
import { t } from "./i18n.ts"

const CardPage = lazy(() => import("./card.tsx"), { export: "CardPage" })
const Inspect = lazy(() => import("./inspector.tsx"), { export: "Inspect" })
const PromptTreePage = lazy(() => import("./prompt-tree.tsx"), { export: "PromptTreePage" })
const Settings = lazy(() => import("./settings.tsx"), { export: "Settings" })
const ManuscriptPage = lazy(() => import("./workshop.tsx"), { export: "ManuscriptPage" })
const Workshop = lazy(() => import("./workshop.tsx"), { export: "Workshop" })
const Timeline = lazy(() => import("./timeline.tsx"), { export: "Timeline" })
const WritingPage = lazy(() => import("./writing.tsx"), { export: "WritingPage" })
/** Each lazily loaded page's code, by the page's kind. */
export const chunks: Partial<Record<string, { preload: () => Promise<unknown> }>> = {
  card: CardPage,
  inspect: Inspect,
  "prompt-tree": PromptTreePage,
  settings: Settings,
  manuscript: ManuscriptPage,
  workshop: Workshop,
  timeline: Timeline,
  writing: WritingPage,
}
const landed = new Set<string>()
/** A page's code on its way, nothing when it is here. One that fails is LazyPage's to show: this only ends the wait
 *  (and is never an unhandled rejection). */
const loading = (p: Page): Promise<void> | undefined => {
  const kind = typeof p === "object" ? "inspect" : p
  const chunk = chunks[kind]
  if (!chunk || landed.has(kind)) return undefined
  return chunk.preload().then(
    () => void landed.add(kind),
    () => {},
  )
}
pageCode.ready = async () => loading(registry.get(page))
export const preloadPages = () =>
  Promise.all(Object.keys(chunks).map((k) => Promise.resolve(loading(k as Page)))).then(() => {})
/** Holds the current page until a lazy page's chunk lands (#226); cold starts render immediately under LazyPage. */
const drawnPage = (asked: () => Page) => {
  let first = true
  return createMemo((): Page | Promise<Page> => {
    const p = asked()
    const start = first
    first = false
    const load = loading(p)
    return !load || start ? p : load.then(() => p)
  })
}

const paragraphs = blocks // the reader's own cut, so the editor opens on the paragraphs the reader drew

/** The prose in place, editable (Edit): the same paragraphs made contenteditable, so not a glyph moves when the editor
 *  opens (a textarea re-flowed the whole turn: its own padding, and a blank line where the paragraph gap was). The
 *  host is a rich one, so Enter is a paragraph as the browser makes it (a <p>, with the reader's gap) and ⇧↵ a newline
 *  in it, both what innerText reads back and `paragraphs` splits (in prose that newline is a paragraph on the way back); formatting and pasted markup are refused, text is
 *  text. ⌘↵ sends it as an `edit` sibling (record runs over the player's text, nothing is narrated), Escape
 *  cancels, and so does sending it unchanged or empty. Two keys under it do the same for a touch screen, which has
 *  neither. The paragraphs are plain DOM the editor fills once: the player's typing mutates them, and nothing reactive
 *  must own what it did not write. */
const Editor = (props: { text: string; onDone: (text?: string) => void }) => {
  let box!: HTMLDivElement
  const submit = () => {
    const t = paragraphs(box.innerText).join("\n\n")
    props.onDone(t && t !== paragraphs(props.text).join("\n\n") ? t : undefined)
    return true
  }
  // oxlint-disable-next-line solid/reactivity -- submit runs inside the keydown handler, where its reads are current
  const ime = imeController(submit)
  onSettled(() => {
    for (const p of paragraphs(props.text)) box.append(Object.assign(document.createElement("p"), { textContent: p }))
    document.execCommand("defaultParagraphSeparator", false, "p")
    box.focus()
    const end = box.lastChild?.lastChild ?? box // the caret inside the last paragraph's text, after its last character
    getSelection()?.collapse(end, end.textContent?.length ?? 0)
  })
  return (
    <>
      <div
        class="editor"
        contenteditable="true"
        aria-label={t("app.editProse")}
        ref={(el) => (box = el)}
        onBeforeInput={(e) => e.inputType.startsWith("format") && e.preventDefault()}
        onPaste={(e) => {
          e.preventDefault()
          const text = (e.clipboardData?.getData("text/plain") ?? "").replace(/\r?\n{2,}/g, "\n")
          document.execCommand("insertText", false, text)
        }}
        onCompositionStart={ime.compositionStart}
        onCompositionEnd={ime.compositionEnd}
        onKeyDown={(e) => (e.key === "Escape" ? props.onDone() : ime.keyDown(e))}
      />
      <div class="editkeys">
        <Tip label={t("common.cancel")} shortcut="esc" class="icon" onClick={() => props.onDone()}>
          <Close />
        </Tip>
        <Tip label={t("common.save")} shortcut="mod+enter" class="icon" onClick={submit}>
          <Check />
        </Tip>
      </div>
    </>
  )
}

/** Following the live edge the way every chat reader does (Cherry Studio's state, open-claude-ui's constants): one
 *  state that only the user's intent flips. A scroll event the program did not cause is the user's (content growing
 *  under the viewport fires none): past 40px from the bottom they are reading, back within it they follow again;
 *  growth while following sticks to the bottom unless their hand was on the column within 150ms (wheel, touch or
 *  pointer inside it, or a key outside a field; anchoring a turn clears it); the way back shows past 120px. The one
 *  deviation is the anchor: a new turn lands at its own top, where the last section's min-height puts the column's
 *  end at the scroller's bottom, so following holds from there. Programmatic scrolls are instant: a smooth one fires
 *  many events no one could attribute. The scroller is the column (.scroll), never the page. A press inside a card's
 *  view never reaches this page: the view's own resize says it (frontend host.ts `readerAnchor`), and is held. */
const follow = {
  on: true,
  ours: null as number | null,
  touched: -Infinity,
  landing: false,
  checkout: null as { index: number; top: number | "start" } | null,
}
const scroller = () => document.querySelector<HTMLElement>(".scroll")!
const gap = () => scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop
const lastEl = () => {
  const tail = document.querySelector("main > .head-actions") ?? document.querySelector("main > section:last-of-type")
  let last = tail?.lastElementChild
  if (last && !last.getClientRects().length) last = last.previousElementSibling // .actions is display: none while editing
  return last ?? document.querySelector("main > .frontend-latest-slot")
}
/** How much of the latest turn's content is below the viewport. The last section is at least a screen tall so a
 *  turn can land at its top; that filler is not something to jump to, so the way-back button reads the content's end. */
const hidden = () => {
  const last = lastEl()
  return last ? last.getBoundingClientRect().bottom - scroller().getBoundingClientRect().bottom : gap()
}
/** Tracks how far the composer's box rises above its one-line slot into `.scroll` (`--lift`), and hides any turn's
 *  action row the raised box reaches so outer keys never hang beside the narrower box on a wide stage. Strictly
 *  read-before-write: O(1) when the box sits at rest (`lift === 0`), and O(log N) binary search on the ordered
 *  sections when raised, avoiding forced layouts across off-screen `content-visibility: auto` turns. */
let lastLift = -1
let lastFoot: string | null = null
let coveredActions = new Set<HTMLElement>()
const syncLift = () => {
  const s = scroller()
  const box = document.querySelector<HTMLElement>(".composer .box")
  if (!s || !box) return
  // ── Read phase ──
  const sb = s.getBoundingClientRect().bottom
  const bt = box.getBoundingClientRect().top
  const lift = Math.max(0, Math.round(sb - bt))
  const nextCovered: HTMLElement[] = []
  if (lift > 0) {
    const sections = s.firstElementChild?.children
    if (sections && sections.length > 0) {
      // Sections are strictly ordered top-to-bottom; binary-search the first section whose bottom clears `bt - 6`.
      let lo = 0
      let hi = sections.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (sections[mid].getBoundingClientRect().bottom <= bt - 6) lo = mid + 1
        else hi = mid
      }
      for (let i = lo; i < sections.length; i++) {
        const sec = sections[i]
        const sr = sec.getBoundingClientRect()
        if (sr.top >= sb) break
        if (sr.bottom > bt - 6) {
          const a = sec.querySelector<HTMLElement>(":scope > .actions")
          if (a) {
            const ar = a.getBoundingClientRect()
            if (ar.bottom > bt - 6 && ar.top < sb) nextCovered.push(a)
          }
        }
      }
    }
  }
  // ── Write phase ──
  if (lift !== lastLift) {
    lastLift = lift
    const v = `${lift}px`
    s.style.setProperty("--lift", v)
    s.parentElement?.style.setProperty("--lift", v)
  }
  if (nextCovered.length === 0) {
    if (coveredActions.size > 0) {
      for (const a of coveredActions) a.removeAttribute("data-covered")
      coveredActions.clear()
    }
  } else {
    const nextSet = new Set(nextCovered)
    for (const a of coveredActions) {
      if (!nextSet.has(a)) a.removeAttribute("data-covered")
    }
    for (const a of nextSet) {
      if (!coveredActions.has(a)) a.setAttribute("data-covered", "")
    }
    coveredActions = nextSet
  }
}
/** Clamps `--foot` when the whole story down to its last action row already fits in `.scroll` with at least 12px to
 *  spare, so the 40px reserve for a two-row composer never causes a ghost scroll on a single-screen opening. */
const applyFoot = () => {
  const s = scroller()
  const main = document.querySelector("main")
  if (!s || !main) return
  const last = lastEl()
  const room =
    last && !main.querySelector(":scope > .draft")
      ? s.clientHeight - (last.getBoundingClientRect().bottom - main.getBoundingClientRect().top)
      : 0
  const nextFoot = room >= 12 && room < 40 ? `${Math.floor(room)}px` : null
  if (nextFoot !== lastFoot) {
    lastFoot = nextFoot
    if (nextFoot !== null) {
      s.style.setProperty("--foot", nextFoot)
      s.parentElement?.style.setProperty("--foot", nextFoot)
    } else {
      s.style.removeProperty("--foot")
      s.parentElement?.style.removeProperty("--foot")
    }
  }
}
/** The room a held press added below the column's end (`--anchor-foot`), dropped once the column leaves it behind. */
const anchorFoot = () => Number.parseFloat(scroller().style.getPropertyValue("--anchor-foot")) || 0
const dropAnchorFoot = () => scroller().style.removeProperty("--anchor-foot")
const anchor = () => {
  follow.on = true
  follow.touched = -Infinity
  dropAnchorFoot()
  applyFoot()
  document.querySelector("main > section:last-of-type")?.scrollIntoView({ block: "start", behavior: "instant" })
  follow.ours = scroller().scrollTop
  syncLift()
}
const stick = () => {
  dropAnchorFoot()
  applyFoot()
  scroller().scrollTo({ top: scroller().scrollHeight, behavior: "instant" })
  follow.ours = scroller().scrollTop
  syncLift()
}
const hasSelection = () => {
  const sel = document.getSelection?.()
  return Boolean(sel && !sel.isCollapsed)
}
const Latest = () => {
  const [away, setAway] = createSignal(false)
  const lib = read(stories)
  const all = read(log)
  const open = read(drafting)
  let settledHead: Id | null = null
  // another story opened: the reader lands at its live edge whatever the hand was doing (the row was just clicked):
  // following is on when its nodes arrive, and that arrival sticks by itself (two stories of one opening are the same
  // height, so the growth the observer would see may never come)
  createEffect(
    () => lib()?.current,
    (cur, prev) => {
      if (prev !== undefined && cur !== prev) {
        follow.on = true
        follow.touched = -Infinity
        follow.landing = true
        follow.checkout = null
        settledHead = null
      }
    },
  )
  createEffect(
    () => {
      const curLog = all()
      const settled = curLog.head !== null && !working() && !open()
      return { curLog, settled }
    },
    ({ curLog, settled }, prev) => {
      if (follow.landing) {
        if (curLog === prev?.curLog) return
        follow.landing = false
        settledHead = settled ? curLog.head : null
        if (!hasSelection()) stick()
        return
      }
      if (!follow.checkout) {
        if (settled && settledHead !== curLog.head) {
          const target = curLog.head
          requestAnimationFrame(() => {
            if (all().head !== target || settledHead === target) return
            settledHead = target
            if (follow.on && !hasSelection() && performance.now() - follow.touched >= 150) stick()
          })
        }
        return
      }
      if (curLog === prev?.curLog) return
      const { index, top } = follow.checkout
      follow.checkout = null
      settledHead = curLog.head
      follow.touched = performance.now()
      const sec = document.querySelectorAll("main > section")[index]
      if (!sec) return
      if (top === "start") sec.scrollIntoView({ block: "start", behavior: "instant" })
      else scroller().scrollTop += sec.getBoundingClientRect().top - scroller().getBoundingClientRect().top - top
      follow.ours = scroller().scrollTop
      follow.on = gap() <= 2
      setAway(!follow.on && hidden() > 120)
    },
  )
  onSettled(() => {
    const mainEl = document.querySelector<HTMLElement>("main")
    const scrollEl = document.querySelector<HTMLElement>(".scroll")
    if (!mainEl || !scrollEl) return
    // Keep the selected text at its viewport position when a settled illustration is inserted above it.
    // The main element can keep its min-height through the insertion, so ResizeObserver alone misses it.
    let selection: { range: Range; top: number } | undefined
    const rememberSelection = () => {
      const sel = document.getSelection()
      selection = undefined
      if (!sel || sel.isCollapsed || !sel.rangeCount) return
      const range = sel.getRangeAt(0)
      if (mainEl.contains(range.commonAncestorContainer)) selection = { range, top: range.getBoundingClientRect().top }
    }
    const mediaChanges = new MutationObserver((changes) => {
      if (!selection || !mainEl.contains(selection.range.commonAncestorContainer)) return
      const isIllustration = (node: globalThis.Node) => node instanceof Element && node.matches(".illust")
      if (!changes.some((change) => [...change.addedNodes, ...change.removedNodes].some(isIllustration))) return
      const delta = selection.range.getBoundingClientRect().top - selection.top
      if (Math.abs(delta) <= 0.5) return
      const scroll = scroller()
      const top = scroll.scrollTop + delta
      // A short last turn can still fit the viewport after the insertion. Give its selected line
      // enough trailing space to reach its previous position before clamping scrollTop.
      const missing = Math.ceil(top - (scroll.scrollHeight - scroll.clientHeight))
      if (missing > 0) {
        const reserve = Number.parseFloat(scroll.style.getPropertyValue("--selection-foot")) || 0
        scroll.style.setProperty("--selection-foot", `${reserve + missing}px`)
      }
      scroll.scrollTop = top
    })
    const onSelectionChange = () => {
      rememberSelection()
      mediaChanges.disconnect()
      if (!selection) scroller().style.removeProperty("--selection-foot")
      if (selection) mediaChanges.observe(mainEl, { childList: true, subtree: true })
    }
    document.addEventListener("selectionchange", onSelectionChange)
    let booted = false
    let lastMainHeight = 0
    let syncFrame: number | undefined
    const scheduleSync = () => {
      if (syncFrame !== undefined) return
      syncFrame = requestAnimationFrame(() => {
        syncFrame = undefined
        // Read hidden() before syncLift() writes `--lift` / `data-covered` to avoid a forced layout.
        const isAway = !follow.on && hidden() > 120
        syncLift()
        setAway(isAway)
      })
    }
    const onScroll = () => {
      if (selection) rememberSelection()
      const s = scroller()
      const g = s.scrollHeight - s.clientHeight - s.scrollTop
      const t = follow.ours
      follow.ours = null
      if (t === null || Math.abs(s.scrollTop - t) > 2) {
        follow.on = g <= 40
        // the reader scrolled up past the room a held press added: it is all below the viewport, and goes unseen
        const foot = anchorFoot()
        if (foot > 0 && g >= foot) dropAnchorFoot()
      }
      scheduleSync()
    }
    // A press in a card's view that resizes it (frontend host.ts `readerAnchor`): the pressed point is read where it is
    // on screen as the new height lands, and put back there by the observer below, after layout (and the browser's own
    // overflow-anchor) and before paint. A view that shrinks under a column already at its end gets the room it needs
    // below (`--anchor-foot`), as a moved selection does. The press is the hand on the column: following holds only
    // where it leaves the column's end in reach, and nothing sticks meanwhile.
    let held: { frame: Element; offsetTop: number; top: number } | undefined
    readerAnchor.hold = (frame, offsetTop) => {
      if (!scrollEl.contains(frame)) return
      follow.touched = performance.now()
      const mine = (held = { frame, offsetTop, top: frame.getBoundingClientRect().top + offsetTop })
      // a resize that moved nothing in the column wakes no observer: the hold lapses after the frame it lands in
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (held === mine) held = undefined
        }),
      )
    }
    const keepHeld = (): boolean => {
      const h = held
      held = undefined
      if (!h?.frame.isConnected) return false
      const s = scroller()
      const delta = h.frame.getBoundingClientRect().top + h.offsetTop - h.top
      if (Math.abs(delta) > 0.5) {
        const top = s.scrollTop + delta
        const missing = Math.ceil(top - (s.scrollHeight - s.clientHeight))
        if (missing > 0) s.style.setProperty("--anchor-foot", `${anchorFoot() + missing}px`)
        s.scrollTop = top
        follow.ours = s.scrollTop
      }
      follow.on = gap() <= 40
      return true
    }
    const onInput = (e: Event) => {
      const t = e.target as HTMLElement
      const field = t.isContentEditable || t.matches?.("input, textarea")
      if (e.type === "keydown" ? !field : t.closest?.(".scroll")) follow.touched = performance.now()
    }
    // opening included: the first growth is the story loading, and following from the start lands at its live edge;
    // the scroller shrinking is the same event from the other side. Late record/demand amendments on an already-landed
    // turn (no draft and `head === settledHead`) or an active text selection never yank scroll: CSS overflow-anchor
    // keeps the visible prose paragraph stationary.
    const ro = new ResizeObserver(() => {
      // Read phase first: avoid forcing synchronous layout after mutating `--foot` / `--lift`.
      const s = scroller()
      const mainHeight = mainEl.offsetHeight
      const mainChanged = booted && mainHeight !== lastMainHeight
      lastMainHeight = mainHeight
      const head = all().head
      const amendedSettledTurn = booted && !open() && mainChanged && head !== null && head === settledHead
      booted = true
      applyFoot()
      if (keepHeld()) {
        // where the press put it: nothing sticks
      } else if (amendedSettledTurn) follow.on = gap() <= 40
      else if (follow.on && !hasSelection() && performance.now() - follow.touched >= 150) {
        dropAnchorFoot()
        s.scrollTo({ top: s.scrollHeight, behavior: "instant" })
        follow.ours = s.scrollTop
      }
      // Read hidden() before syncLift() mutates `--lift` / `data-covered`.
      const isAway = !follow.on && hidden() > 120
      syncLift()
      setAway(isAway)
    })
    ro.observe(mainEl)
    ro.observe(scroller())
    const boxRo = new ResizeObserver(scheduleSync)
    const box = document.querySelector(".composer .box")
    if (box) boxRo.observe(box)
    // a tab's scroll (tabs.ts): read when it is left; put back on the way in once the story has rendered (after the
    // landing's stick), where following holds only when that is within reach of the end
    scroll.get = () => (scrollEl.isConnected ? scrollEl.scrollTop : 0)
    scroll.set = (top) =>
      void requestAnimationFrame(() => {
        if (!scrollEl.isConnected) return
        follow.landing = false
        follow.checkout = null
        applyFoot()
        scrollEl.scrollTop = top
        follow.ours = scrollEl.scrollTop
        follow.on = gap() <= 40
        syncLift()
        setAway(!follow.on && hidden() > 120)
      })
    const inputs = ["wheel", "touchmove", "keydown", "pointerdown"] as const
    scrollEl.addEventListener("scroll", onScroll, { passive: true })
    for (const e of inputs) addEventListener(e, onInput, { passive: true })
    return () => {
      scroll.get = () => 0
      scroll.set = () => {}
      readerAnchor.hold = () => {}
      if (syncFrame !== undefined) cancelAnimationFrame(syncFrame)
      lastLift = -1
      lastFoot = null
      coveredActions.clear()
      document.removeEventListener("selectionchange", onSelectionChange)
      mediaChanges.disconnect()
      ro.disconnect()
      boxRo.disconnect()
      scrollEl.removeEventListener("scroll", onScroll)
      for (const e of inputs) removeEventListener(e, onInput)
    }
  })
  return (
    <Show when={away()}>
      <button
        type="button"
        class="icon latest"
        aria-label={t("app.jumpToLatest")}
        onClick={() => {
          follow.on = true
          stick()
        }}
      >
        <Down />
      </button>
    </Show>
  )
}

/** The node being written: anchored at the top when it starts, quiet status before first character, blur-in prose
 *  reveal while streaming, settling pill once prose finishes. A failed turn stays as a grey ghost with
 *  the error under it (its line is back in the box unless the reader already started typing, and copy remains available). */
export const Draft = (props: {
  d: DraftState
  phase: Phase | null
  error: Failure | null
  lost?: boolean
  covered?: boolean
}) => {
  onSettled(() => {
    if (!props.covered) anchor()
  })
  const done = () => settling(props.phase)
  const writing = () => !done() && !props.error && !props.lost // waiting on a retry is still
  // While covered by Timeline/Settings/etc., stop tracking `props.d.text` so streaming deltas skip Prose parsing and DOM layout
  // until the reader is uncovered, where the full accumulated text lands in a single frame (#313).
  const renderedText = createMemo<string>((prev) => (props.covered ? (prev ?? "") : props.d.text))
  const hasProse = () => renderedText().length > 0
  return (
    <section class={{ draft: true, dead: props.error !== null }}>
      <Said
        input={props.d.input}
        invocations={props.d.composition?.invocations ?? props.d.invocations}
        canCopy={props.error !== null}
        eager
      />
      <div class="drafts">
        <div class="now" aria-busy={writing() ? "true" : undefined}>
          <Show
            when={hasProse()}
            fallback={
              <Show when={writing()}>
                <TurnStatus
                  kind={leadKind(props.phase, props.d)}
                  variant="lead"
                  immediate={props.phase !== null && props.phase !== "narrate"}
                />
              </Show>
            }
          >
            <Prose text={renderedText()} open={writing()} />
          </Show>
        </div>
      </div>
      <Show when={done()}>
        <footer class="actions">
          <TurnStatus kind={settleKind(props.phase)} variant="pill" />
        </footer>
      </Show>
      <Show when={props.error}>
        {(e) => (
          <div class="error" role="alert">
            <Warning aria-hidden="true" />
            <div class="body">
              <Show when={e().phase}>{(p) => <span class="phase">{t(stageNames[p()])}</span>}</Show>
              <span>
                <Failed error={e()} />
              </span>
            </div>
            <button type="button" class="icon" aria-label={t("common.dismiss")} onClick={dismiss}>
              <Close />
            </button>
          </div>
        )}
      </Show>
      <Show when={props.lost}>
        <div class="error" role="alert">
          <Warning aria-hidden="true" />
          <div class="body">
            <span>{t("app.connectionLost")}</span>
          </div>
          <button type="button" class="btn sm" onClick={() => void turn.reconnect()}>
            {t("common.retry")}
          </button>
        </div>
      </Show>
    </section>
  )
}

/** The player's line, and the word to the narrator when one rides with it (a note-only turn is that word alone). */
const Said = (props: {
  input: Input
  invocations?: readonly InvocationToken[]
  node?: Node
  canCopy?: boolean
  revising?: "text" | "note"
  eager?: boolean
}) => {
  // Selectable text bubble with hover/touch actions: revise (landed turns) and copy (landed or failed draft).
  const Bubble = (p: { field: "text" | "note"; text: string }) => (
    <div class={{ said: true, note: p.field === "note", revising: props.revising === p.field }} data-selectable>
      <Show when={p.field === field()}>
        <For each={props.node?.invocations ?? props.invocations ?? []}>
          {(item) => <span class="chip invocation">{item.title || t("prompts.untitled")}</span>}
        </For>
      </Show>
      {p.text}
    </div>
  )
  // the field the row speaks of: the line, or the note when the turn is that word alone
  const field = () => (props.input.text || !props.input.note ? "text" : "note")
  const busy = read(working)
  const [copied, setCopied] = createSignal(false)
  const copy = () =>
    void copyText(props.input[field()] ?? "").then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    })
  // Right-aligned shrink-wrapped bubble + marginal note + actions; omitted for input-less openings (shrinkwrap.ts).
  let block: HTMLDivElement | undefined
  onSettled(() => (block ? shrinkwrap(block, props.eager) : undefined))
  return (
    <Show when={props.input.text || props.input.note || props.input.invoke?.length}>
      <div class="spoke" ref={(el) => (block = el)}>
        <Show when={props.input.text || (!props.input.note && props.input.invoke?.length)}>
          <Bubble field="text" text={props.input.text} />
        </Show>
        <Show when={props.input.note}>
          <Bubble field="note" text={props.input.note!} />
        </Show>
        <div class="acts" role="toolbar" aria-label={t("app.lineActions")}>
          <button
            type="button"
            class="icon"
            aria-label={field() === "note" ? t("app.reviseNote") : t("app.reviseLine")}
            data-tip=""
            disabled={!props.node || busy()}
            onClick={() => {
              revise(props.node!, field())
              const box = field() === "note" ? ".composer textarea.note" : ".composer textarea:not(.note)"
              requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(box)?.focus())
            }}
          >
            <Edit />
          </button>
          <button
            type="button"
            class="icon"
            aria-label={t("common.copy")}
            data-tip=""
            disabled={(!props.node && !props.canCopy) || !(props.input[field()] ?? "")}
            onClick={copy}
          >
            <Show when={copied()} fallback={<Copy />}>
              <Check />
            </Show>
          </button>
        </div>
      </div>
    </Show>
  )
}

/** The raised container of this turn's options: a row fills the composer, never sends. No head: the one raised card
 *  at the flow's end, numbered rows with the insert glyph, says what it is; the name is for the screen reader. */
const Options = (props: { items: readonly string[] }) => (
  <div class="options" role="group" aria-label={t("app.options")}>
    <For each={props.items} keyed={false}>
      {(t, i) => (
        <button class="option" onClick={() => updateComposition({ text: t() })}>
          <span class="n">{i + 1}</span>
          <span>{t()}</span>
          <Insert aria-hidden="true" />
        </button>
      )}
    </For>
  </div>
)

const emptyConsumed: ReadonlySet<string> = new Set()

const hasOwnKeys = (obj: Readonly<Record<string, unknown>>): boolean => {
  for (const _ in obj) return true
  return false
}

const TurnFooter = (props: {
  node: Node
  n: number
  head: boolean
  last: boolean
  recent: boolean
  covered?: boolean
  consumedIds?: ReadonlySet<string>
}) => {
  const busy = read(working)
  const all = read(log)
  const byParent = read(childrenByParent)
  const vs = createMemo(() => versions(all(), props.node, byParent().get(props.node.parent)), {
    equals: (a, b) =>
      a.index === b.index &&
      a.varied === b.varied &&
      a.list.length === b.list.length &&
      a.list.every(
        (s, i) => s.id === b.list[i]?.id && prose(s) === prose(b.list[i]) && lineOf(s) === lineOf(b.list[i]),
      ),
  })
  const siblings = () => vs().list
  const go = (i: number) => {
    const sec = document.getElementById(`node-${props.node.id}`)
    if (sec) {
      const head = parseFloat(getComputedStyle(sec).scrollMarginTop) || 0
      const top = sec.getBoundingClientRect().top - scroller().getBoundingClientRect().top
      follow.checkout = { index: props.n - 1, top: top < head - 2 ? "start" : top }
    }
    turn.checkout(siblings()[i].id)
  }
  const ownConsumed = createMemo(
    () =>
      props.consumedIds ??
      (storyCard.current?.views?.length
        ? claimedNodeTheaters(storyCard.current, props.node, props.head)
        : emptyConsumed),
    { equals: sameIds },
  )
  const options = () => suggestions(storyCard.current?.layer.theaters, props.node, ownConsumed())
  return (
    <>
      <Show when={!isEditing(props.node.id)}>
        <footer class="actions">
          <RecordSheet node={props.node} n={props.n} />
          <Demand node={props.node} n={props.n} consumedIds={ownConsumed()} lazy={!props.recent} />
          <Show when={siblings().length > 1}>
            <VersionsPicker
              node={props.node}
              siblings={siblings()}
              index={vs().index}
              varied={vs().varied}
              busy={busy()}
              onGo={go}
            />
          </Show>
          <Show when={props.node.end === "stopped"}>
            <span class="end">{t("app.stopped")}</span>
          </Show>
          <Show when={props.node.end === "truncated"}>
            <span class="end">{t("app.truncated")}</span>
          </Show>
          <Show when={!props.covered}>
            <SettleTurn node={props.node} />
          </Show>
          <Rewrite
            rerun={!!lineOf(props.node) || !!props.node.input.invoke?.length}
            node={props.node.id}
            text={prose(props.node)}
            extra={
              <Show when={!props.covered}>
                <StageMenu node={props.node} n={props.n} lazy={!props.recent} menuOnly />
              </Show>
            }
          />
        </footer>
      </Show>
      <Show when={props.last && !busy() && options().length}>
        <Options items={options()} />
      </Show>
    </>
  )
}

const Section = (props: {
  node: Node
  n: number
  head: boolean
  last: boolean
  recent: boolean
  deferFooter?: boolean
  covered?: boolean
}) => {
  const revised = read(revising)
  const consumedIds = createMemo(
    () =>
      storyCard.current?.views?.length ? claimedNodeTheaters(storyCard.current, props.node, props.head) : emptyConsumed,
    { equals: sameIds },
  )
  const done = (text?: string) => {
    registry.set(editing, null)
    if (text !== undefined) turn.edit(props.node.id, text)
  }
  return (
    <section id={`node-${props.node.id}`}>
      <Said
        input={props.node.input}
        node={props.node}
        revising={isRevising(props.node.id) ? revised()?.field : undefined}
        eager={props.head}
      />
      <Show
        when={isEditing(props.node.id)}
        fallback={
          <Show when={prose(props.node)}>
            {(text) => <Prose text={text()} node={props.node} lazyMedia={!props.recent} />}
          </Show>
        }
      >
        <Editor text={prose(props.node)} onDone={done} />
      </Show>
      <Show when={props.node.stages}>
        <Settlement node={props.node} />
      </Show>
      <Show when={hasOwnKeys(props.node.theater)}>
        <Theater values={props.node.theater} consumedIds={consumedIds()} node={props.node} />
      </Show>
      <NodeViewSlots card={storyCard.current} node={props.node} head={props.head} />
      <Show when={!props.deferFooter}>
        <TurnFooter
          node={props.node}
          n={props.n}
          head={props.head}
          last={props.last}
          recent={props.recent}
          covered={props.covered}
          consumedIds={consumedIds()}
        />
      </Show>
    </section>
  )
}

const Reader = (props: { covered?: boolean }) => {
  const line = read(path)
  const d = read(draft)
  const phase = read(stage)
  const err = read(error)
  const gone = read(lost)
  const parent = read(draftParent)
  const open = read(drafting)
  const shown = createMemo(() => drawn(line(), parent() === undefined ? null : { parent: parent()! }), {
    equals: (a, b) => a.length === b.length && a.every((n, i) => n === b[i]),
  })
  const headNode = () => shown().at(-1)
  const headHasLatest = createMemo(() => hasLatestViews(storyCard.current, headNode()))
  createEffect(
    () => !!props.covered,
    (isCovered) => {
      setReaderCovered(isCovered)
      return () => setReaderCovered(false)
    },
  )
  return (
    <ReaderFrontendShell
      card={storyCard.current}
      nodes={line()}
      covered={props.covered}
      scrollContent={
        <div class="scroll">
          <main>
            <For each={shown()} keyed={(n) => n.id}>
              {(n, i) => (
                <Section
                  node={n()}
                  n={i() + 1}
                  covered={!!props.covered}
                  head={i() === shown().length - 1}
                  last={!open() && i() === shown().length - 1}
                  deferFooter={i() === shown().length - 1 && headHasLatest()}
                  recent={i() >= shown().length - 4}
                />
              )}
            </For>
            <Show when={d()}>
              {(dr) => <Draft d={dr()} phase={phase()} error={err()} lost={gone()} covered={!!props.covered} />}
            </Show>
            <LatestViewSlot card={storyCard.current} nodes={line()} />
            <Show when={headHasLatest() && headNode()}>
              {(head) => (
                <div class="head-actions" data-node-id={head().id}>
                  <TurnFooter node={head()} n={shown().length} head last={!open()} recent covered={!!props.covered} />
                </div>
              )}
            </Show>
          </main>
        </div>
      }
      footerContent={
        <>
          <Composer />
          <Latest />
        </>
      }
    />
  )
}

const LazyPage = (props: { settings?: boolean; children: JSX.Element }) => (
  <Errored
    fallback={(err, reset) => (
      <div class={{ "status-page": true, "settings-fallback": !!props.settings }}>
        <header>
          <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
            <Back />
          </button>
        </header>
        <div class="status-body">
          <div class="still">
            <div role="alert" class="error">
              <Warning aria-hidden="true" />
              <div class="body">
                <p>{String(err())}</p>
              </div>
              <button type="button" class="btn sm" onClick={reset}>
                {t("common.retry")}
              </button>
            </div>
          </div>
        </div>
      </div>
    )}
  >
    <Loading>{props.children}</Loading>
  </Errored>
)

export const App = () => {
  const pg = drawnPage(read(page))
  const covered = createMemo(() => pg() !== "reader")
  // Refresh the shelf while any foreground turn, motifs pass, handoff or dream is running.
  onSettled(() => {
    const id = setInterval(() => {
      if (registry.get(stories)?.stories.some(isRunning)) fetchStories().catch(() => {}) // the dots stay until a read succeeds
    }, 5000)
    return () => clearInterval(id)
  })
  // one Escape rule for every page over the reader, and the system's back one step out of what is on top (back.ts)
  onSettled(() => {
    addEventListener("keydown", onKey)
    const unmountBack = mountBack()
    return () => {
      removeEventListener("keydown", onKey)
      unmountBack()
    }
  })
  return (
    <Swipe enabled={!wide()} aria-label={t("side.swipe")}>
      <Shell loading={isPending(() => pg())}>
        <Reader covered={covered()} />
        {/* the pages fill the stage card over the reader (shell.css), each with its own head and Back; home has none */}
        <Show when={pg() === "home"}>
          <Home />
        </Show>
        <LazyPage>
          <Show when={pg() === "card"}>
            <CardPage />
          </Show>
          <Show when={pg() === "workshop"}>
            <Workshop />
          </Show>
          <Show when={pg() === "manuscript"}>
            <ManuscriptPage />
          </Show>
          <Show when={pg() === "timeline"}>
            <Timeline />
          </Show>
          <Show when={pg() === "writing"}>
            <WritingPage />
          </Show>
          <Show when={pg() === "status"}>
            <StatusPage />
          </Show>
          <Show when={pg() === "prompt-tree"}>
            <PromptTreePage />
          </Show>
          <Show when={typeof pg() === "object"}>
            <Inspect id={(pg() as { inspect: Id }).inspect} />
          </Show>
        </LazyPage>
      </Shell>
      {/* the settings stand on their own three-column skeleton over the canvas, under .shell-top */}
      <Show when={pg() === "settings"}>
        <LazyPage settings>
          <Settings />
        </LazyPage>
      </Show>
      {/* an agent's tab (a driven browser) told apart from the player's at a glance */}
      <Show when={navigator.webdriver}>
        <div class="automation" aria-hidden="true">
          automation
        </div>
      </Show>
    </Swipe>
  )
}
