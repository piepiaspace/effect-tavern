// Prompt Tree is a read-only cut of the narrate request, scoped to the template, opening, or story node that owns it.
// The left side shows the request and source attribution, while the right side holds controls for the active facet.
import type { CardId, ResourceId } from "@effect-tavern/runtime/src/ids.ts"
import type { PreviewNarrateResult, ResourceEntryView } from "@effect-tavern/runtime/src/preview.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { OmittedReason, SourceRef } from "@effect-tavern/runtime/src/trace.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { hatEntryActive } from "@effect-tavern/runtime/src/fragment.ts"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { identify } from "@effect-tavern/provider/src/names.ts"
import { Menu, Stepper, Switch, Tick, WrapMark, Segment } from "./controls.tsx"
import { Family } from "./family.tsx"
import { budgetLine, windowTag } from "./budget-fields.tsx"
import { Back, EyeOff, Fold, Next, Plugs, Swipe, Warning } from "./icons.tsx"
import { t, type Key } from "./i18n.ts"
import { close, openPreviewEditor, openStoryPage } from "./pages.ts"
import {
  buildPreviewRequest,
  defaultMemory,
  diagnosticText,
  getPromptTreeMemory,
  modifiedFields,
  moveCut,
  omittedRows,
  reusePreviewOutline,
  scrubPlayPreview,
  setPromptTreeMemory,
  sourceDestination,
  type PromptTreeMemory,
} from "./prompt-tree-state.ts"
import { RequestView, SourceDetailCard, wrappedExpandKey } from "./request-view.tsx"
import { openSettings, pickedAtom } from "./settings-navigation.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { cards, cardTitle, characterCards, hats, isFreeChat, nameTable, packs, stories } from "./library.ts"
import { FREE_CHAT_ID } from "@effect-tavern/runtime/src/library.ts"
import { log } from "./turn-state.ts"
import { fetchPreview, fetchStoryNodes } from "./wire.ts"

const enumKey = (value: unknown) => JSON.stringify(value)

const OMITTED_REASON: Record<OmittedReason, Key> = {
  when_false: "promptTree.reasonWhenFalse",
  disabled: "promptTree.reasonDisabled",
  empty_text: "promptTree.reasonEmptyText",
  empty_slot: "promptTree.reasonEmptySlot",
  folded: "promptTree.reasonFolded",
  outside_window: "promptTree.reasonOutsideWindow",
  invalid: "promptTree.reasonInvalid",
  not_wrapped: "promptTree.reasonNotWrapped",
  earlier_passage: "promptTree.reasonEarlierPassage",
}

const RESIDENCY_STATUS: Record<ResourceEntryView["residencyStatus"], Key> = {
  none: "promptTree.resNone",
  resident_in_window: "promptTree.resWindow",
  resident_permanent: "promptTree.resPermanent",
  delivered_this_turn: "promptTree.resThisTurn",
}

const omittedReasonLabel = (r: OmittedReason) => t(OMITTED_REASON[r])
const residencyLabel = (s: ResourceEntryView["residencyStatus"]) => t(RESIDENCY_STATUS[s])
const ALERT_TONE: Record<string, string> = { warn: "bg-warn-soft text-warn", error: "bg-danger-soft text-danger" }
const LABEL = "font-semibold text-ink-2 select-none"
const ALERT = "flex items-center gap-2 py-2 px-3 rounded-card"
const META = "pt-meta-item text-ink-3"
const COND = "ms-auto text-ink-3 text-caption max-w-56 truncate font-mono"
const DOT = "size-1.5 rounded-pill bg-ok shrink-0"
const ABSENT = "pt-meta-item text-ink-3 pt-absent inline-flex items-center gap-1"
const SNIP = "flex-1 min-w-0 text-ink-2 truncate"
const BY = "m-0 text-caption text-ink-2"

/** One number per log the page has seen: a cut on the open story is asked again whenever its log moves. */
const logStamps = new WeakMap<object, number>()
let logCount = 0
const stampOf = (l: object): number => {
  let n = logStamps.get(l)
  if (n === undefined) logStamps.set(l, (n = ++logCount))
  return n
}

export const PromptTreePage = () => {
  const strip = read(tabs)
  const shelf = read(cards)
  const packList = read(packs)
  const lib = read(stories)
  const activeLog = read(log)
  const hatList = read(hats)
  const picked = read(pickedAtom)

  const tab = createMemo(() => activeOf(strip()))
  const tabId = () => tab().id

  const [revision, edited] = createSignal(0)
  const mem = createMemo((): PromptTreeMemory => {
    revision()
    const existing = getPromptTreeMemory(tabId())
    if (existing) return existing
    // A page restored with no memory: its owner is read off the page under it
    const origin = tab().under.at(-1)
    if (origin === "settings") {
      const hatId = hatList().find((h) => h.id === picked().templates)?.id
      return { ...defaultMemory("hat", null), ...(hatId !== undefined && { hatId }) }
    }
    const fallbackCard = tab().card ?? characterCards(shelf())[0]?.id ?? FREE_CHAT_ID
    if (origin === "manuscript") return defaultMemory("card", fallbackCard)
    const storyId = lib()?.stories.find((s) => s.id === tab().story && s.card === fallbackCard)?.id
    return { ...defaultMemory("play", fallbackCard), mode: storyId === undefined ? "sandbox" : "story", storyId }
  })
  const [pane, setPane] = createSignal<"outline" | "controls">("outline")
  const [cacheRevision, cacheChanged] = createSignal(0)
  let lastShown: { context: string; value: PreviewNarrateResult } | undefined
  const [slowContext, setSlowContext] = createSignal<string | null>(null)
  const [errMsg, setErrMsg] = createSignal<string | null>(null)
  const [fetchedStory, setFetchedStory] = createSignal<{
    id: number
    nodes: readonly Node[]
    head: number | null
  } | null>(null)

  // Per-mount caches (discarded automatically when leaving Prompt Tree so returning from an editor is always fresh).
  const previewCache = new Map<string, PreviewNarrateResult>()
  const storyNodesCache = new Map<number, { nodes: readonly Node[]; head: number | null }>()
  type Timing = "immediate" | "step" | "text"
  let timing: Timing = "immediate"

  const update = (patch: Partial<PromptTreeMemory>, next: Timing = "immediate") => {
    timing = next
    const id = tabId()
    setPromptTreeMemory(id, { ...(getPromptTreeMemory(id) ?? mem()), ...patch })
    edited((n) => n + 1)
  }

  // Stories belonging to the currently previewed card.
  const cardId = createMemo(() => mem().cardId)
  const cardStories = createMemo(() => {
    const cid = cardId()
    if (!cid) return []
    return (lib()?.stories ?? []).filter((s) => s.card === cid)
  })

  // Derive story nodes synchronously from activeLog / cache / fetchedStory (zero effect relay tear).
  const storyView = createMemo(() => {
    const m = mem()
    if (m.mode !== "story" || m.storyId === undefined)
      return { nodes: [] as readonly Node[], head: null as number | null }
    if (m.storyId === lib()?.current) {
      const curLog = activeLog()
      return { nodes: [...curLog.nodes.values()].sort((a, b) => a.id - b.id), head: curLog.head }
    }
    const cached = storyNodesCache.get(m.storyId)
    if (cached) return cached
    const f = fetchedStory()
    if (f && f.id === m.storyId) return { nodes: f.nodes, head: f.head }
    return { nodes: [] as readonly Node[], head: null as number | null }
  })
  const storyNodes = () => storyView().nodes
  const storyHead = () => storyView().head

  // Fetch story nodes only when not active and not already cached.
  const inactiveStoryId = createMemo(() => {
    const m = mem()
    const sid = m.mode === "story" ? m.storyId : undefined
    return sid !== undefined && sid !== lib()?.current ? sid : undefined
  })
  createEffect(
    () => inactiveStoryId(),
    (sid) => {
      if (sid === undefined || storyNodesCache.has(sid)) return
      const ac = new AbortController()
      void fetchStoryNodes(sid, ac.signal).then(
        (snap) => {
          if (ac.signal.aborted) return
          const l = L.of(snap)
          const nodes = [...l.nodes.values()].sort((a, b) => a.id - b.id)
          storyNodesCache.set(sid, { nodes, head: l.head })
          setFetchedStory({ id: sid, nodes, head: l.head })
        },
        () => {},
      )
      return () => ac.abort()
    },
  )

  // The open story moves under the page (a turn committed in the background, a record settling): its log, which the node
  // list already reads, is part of the request's key, so a cut that follows the head shows the new head and one on a
  // node a settlement amended is asked again.
  const liveLog = createMemo(() => {
    const m = mem()
    return m.mode === "story" && m.storyId !== undefined && m.storyId === lib()?.current
      ? stampOf(activeLog())
      : undefined
  })

  // Narrow memo over request-affecting fields so selection / message-expand edits skip `buildPreviewRequest` and `JSON.stringify`.
  const requestInputs = createMemo(
    () => {
      const m = mem()
      return {
        tab: tabId(),
        owner: m.owner,
        hatId: m.hatId,
        cardId: m.cardId,
        mode: m.mode,
        storyId: m.storyId,
        nodeId: m.nodeId,
        greetingIndex: m.greetingIndex,
        fields: m.fields,
        events: m.events,
        assumedReads: m.assumedReads,
        inputText: m.inputText,
        inputNote: m.inputNote,
        inputInvoke: m.inputInvoke,
        live: liveLog(),
        m,
      }
    },
    {
      equals: (a, b) =>
        a.tab === b.tab &&
        a.owner === b.owner &&
        a.hatId === b.hatId &&
        a.cardId === b.cardId &&
        a.mode === b.mode &&
        a.storyId === b.storyId &&
        a.nodeId === b.nodeId &&
        a.greetingIndex === b.greetingIndex &&
        a.fields === b.fields &&
        a.events === b.events &&
        a.assumedReads === b.assumedReads &&
        a.inputText === b.inputText &&
        a.inputNote === b.inputNote &&
        a.inputInvoke === b.inputInvoke &&
        a.live === b.live,
    },
  )

  // Fetch preview whenever the preview request parameters change.
  // Layout and selection edits leave the request key unchanged.
  const requestEntry = createMemo(
    () => {
      const { tab, owner, hatId, cardId, mode, storyId, live, m } = requestInputs()
      const body = buildPreviewRequest(m)
      // Keep the outline mounted across edits within the same tab, owner, template, card, mode, and story
      // (including branch node, greeting, fields, events, and input). Switching any of those clears the outline so
      // unrelated or author-only data never lingers.
      const context = JSON.stringify({
        tab,
        owner,
        hat: hatId,
        card: cardId,
        mode,
        story: storyId,
      })
      return { body, context, key: JSON.stringify([context, body, live]) }
    },
    { equals: (a, b) => a.key === b.key },
  )

  const result = createMemo<PreviewNarrateResult | null>(() => {
    const { key, context } = requestEntry()
    cacheRevision()
    return previewCache.get(key) ?? (lastShown?.context === context ? lastShown.value : null)
  })
  // Entered from play: a condition that reads a hidden field is not shown, and an entry it left out is not listed.
  const play = createMemo(() => mem().owner === "play")
  const selectedKey = createMemo(() => mem().selectedKey)
  const expandedMessages = createMemo(() => mem().expandedMessages, {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  })
  const shown = createMemo<PreviewNarrateResult | null>(() => {
    if (errMsg() !== null) return null
    const r = result()
    return !r || !play() ? r : scrubPlayPreview(r)
  })
  /** The cut's card, as the result says; before one lands, the card the request names. */
  const carded = createMemo(() => {
    const r = result()
    return r ? r.facet !== "hat" : mem().cardId !== null
  })
  /** What a card adds to the shown cut: absent for the template alone. */
  const shownCard = createMemo(() => {
    const r = shown()
    return r && r.facet !== "hat" ? r : undefined
  })
  const simulatableResources = createMemo(
    () => {
      const c = shownCard()
      if (!c) return []
      const reads = mem().assumedReads
      const invokes = mem().inputInvoke
      return c.resources.filter(
        (res) =>
          res.activation !== "always" ||
          res.modelSelectable ||
          res.playerSelectable ||
          res.simulatedRead ||
          res.playerInvoked ||
          res.totalLayers > 1 ||
          res.sections.some((s) => s.inCatalog || reads.includes(s.resourceId)) ||
          reads.includes(res.resourceId) ||
          invokes.includes(res.resourceId),
      )
    },
    { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  )
  const resultStory = () => {
    const r = result()
    return r?.facet === "story" ? r.story : undefined
  }
  /** The card at an opening, for its author: play offers no opening controls. */
  const opening = createMemo(() => {
    const r = result()
    return r?.facet === "card" && r.card.id === mem().cardId && !play() ? r : undefined
  })

  const omitted = createMemo(() => omittedRows(shown()?.omitted ?? []))
  const loading = () => slowContext() === requestEntry().context && !previewCache.has(requestEntry().key)

  type Entry = ReturnType<typeof requestEntry>
  let active: { entry: Entry; controller: AbortController } | undefined
  let pending: { entry: Entry; readyAt: number; step: boolean } | undefined
  let wake: ReturnType<typeof setTimeout> | undefined
  let lastStep = -Infinity

  // At most one request runs in a context. While it runs, only the newest unsent input matters.
  const dispatch = async () => {
    if (!pending || active) return
    clearTimeout(wake)
    const { entry, readyAt, step } = pending
    const wait = readyAt - performance.now()
    if (wait > 0) {
      wake = setTimeout(() => void dispatch(), Math.ceil(wait))
      return
    }
    pending = undefined
    const { key, context, body } = entry
    const controller = new AbortController()
    active = { entry, controller }
    if (step) lastStep = performance.now()
    const busyTimer = setTimeout(() => {
      if (!controller.signal.aborted) setSlowContext(context)
    }, 150)
    try {
      const response = await fetchPreview(body, controller.signal)
      if (controller.signal.aborted) return
      const value = reusePreviewOutline(lastShown?.context === context ? lastShown.value : undefined, response)
      previewCache.set(key, value)
      if (previewCache.size > 64) previewCache.delete(previewCache.keys().next().value!)
      if (key === requestEntry().key) {
        lastShown = { context, value }
        cacheChanged((n) => n + 1)
      }
    } catch {
      if (!controller.signal.aborted && key === requestEntry().key) setErrMsg(t("promptTree.previewError"))
    } finally {
      clearTimeout(busyTimer)
      if (!controller.signal.aborted) {
        active = undefined
        setSlowContext(null)
        void dispatch()
      }
    }
  }

  createEffect(
    () => requestEntry(),
    (entry) => {
      const nextTiming = timing
      timing = "immediate"
      clearTimeout(wake)
      pending = undefined
      setErrMsg(null)
      if (active && active.entry.context !== entry.context) {
        active.controller.abort()
        active = undefined
        setSlowContext(null)
        lastStep = -Infinity
      }
      const cached = previewCache.get(entry.key)
      if (cached) {
        previewCache.delete(entry.key)
        previewCache.set(entry.key, cached)
        lastShown = { context: entry.context, value: cached }
        return
      }
      if (active?.entry.key === entry.key) return
      const readyAt = nextTiming === "text" ? performance.now() + 120 : nextTiming === "step" ? lastStep + 75 : 0
      pending = { entry, readyAt, step: nextTiming === "step" }
      queueMicrotask(() => void dispatch())
    },
  )
  onSettled(() => () => {
    pending = undefined
    clearTimeout(wake)
    active?.controller.abort()
  })

  const currentCardTitle = () => {
    const r = result()
    if (r && r.facet !== "hat" && r.card.title)
      return isFreeChat(r.card.id, shelf()) ? t("home.freeChat") : r.card.title
    const cid = r?.facet === "hat" ? null : mem().cardId
    if (!cid) return ""
    return cardTitle(shelf().find((c) => c.id === cid) ?? cid, shelf())
  }
  /** The Hat editor's subject: the template it opened on, or the routed one it wears. */
  const hatTitle = () => {
    const m = mem()
    if (m.owner !== "hat") return ""
    return hatList().find((h) => h.id === m.hatId)?.name ?? result()?.connection.hatName ?? ""
  }

  const resolveDest = (source: SourceRef) => {
    const m = mem()
    const cid = m.cardId
    return sourceDestination(source, {
      cardId: cid,
      hasPack: (id) => packList().some((p) => p.id === id),
      isFreeChatCard: isFreeChat(cid, shelf()),
      hasStory: m.mode === "story" && m.storyId !== undefined,
      hasNode: (nodeId) => storyNodes().some((n) => n.id === nodeId),
    })
  }

  const jumpTo = (source: SourceRef) => {
    const dest = resolveDest(source)
    if (!dest.ok || !dest.target) return
    const m = mem()
    switch (dest.target.kind) {
      case "workshop":
        void openPreviewEditor(dest.target.cardId, "manuscript", dest.target.tab)
        break
      case "pack":
        openSettings("packs", dest.target.packId, dest.target.location)
        break
      case "hat":
        openSettings("templates", dest.target.hatId)
        break
      case "persona":
        openSettings("personas", dest.target.personaId)
        break
      case "inspect":
      case "timeline":
        if (m.storyId !== undefined)
          void openStoryPage(m.storyId, dest.target.kind === "timeline" ? "timeline" : { inspect: dest.target.nodeId })
        break
    }
  }

  /** A move of the cut: the trial picks named against where it was go with it (prompt-tree-state.ts `moveCut`). */
  const move = (patch: Partial<PromptTreeMemory>) => update(moveCut(mem(), patch))

  const switchMode = (nextMode: "sandbox" | "story") => {
    if (nextMode === mem().mode) return
    if (nextMode === "story") {
      const list = cardStories()
      if (!list.length) return
      const activeId = tab().story
      const picked = list.find((s) => s.id === activeId)?.id ?? list[0].id
      move({ mode: "story", storyId: picked, nodeId: undefined })
    } else {
      move({ mode: "sandbox" })
    }
  }

  const setField = (path: string, value: PromptTreeMemory["fields"][string], timing: Timing = "immediate") => {
    update({ fields: { ...mem().fields, [path]: value } }, timing)
  }

  const resetFields = () => update({ fields: {} })

  const toggleEvent = (ev: string) => {
    const cur = mem().events
    update({ events: cur.includes(ev) ? cur.filter((x) => x !== ev) : [...cur, ev] })
  }

  let mainPane: HTMLElement | undefined
  let pendingAnchor: { rid: string; top: number; scrollTop: number } | null = null
  const anchorResource = (parentRid: string) => {
    if (!mainPane) return
    const el = mainPane.querySelector<HTMLElement>(`.pt-res-card[data-rid="${CSS.escape(parentRid)}"]`)
    if (el) pendingAnchor = { rid: parentRid, top: el.getBoundingClientRect().top, scrollTop: mainPane.scrollTop }
  }
  createEffect(
    () => shown(),
    () => {
      const a = pendingAnchor
      if (!a || !mainPane) return
      pendingAnchor = null
      if (Math.abs(mainPane.scrollTop - a.scrollTop) > 2) return
      const el = mainPane.querySelector<HTMLElement>(`.pt-res-card[data-rid="${CSS.escape(a.rid)}"]`)
      if (el) mainPane.scrollTop += el.getBoundingClientRect().top - a.top
    },
  )

  const parentOf = (resourceId: string) => {
    const hash = resourceId.indexOf("#")
    return hash >= 0 ? resourceId.slice(0, hash) : resourceId
  }

  const toggleAssumedRead = (resourceId: string) => {
    const parentRid = parentOf(resourceId)
    anchorResource(parentRid)
    const cur = mem().assumedReads
    const adding = !cur.includes(resourceId)
    const assumedReads = adding ? [...cur, resourceId] : cur.filter((x) => x !== resourceId)
    // Switching a parent entry to simulated model read clears its player invoke cleanly (no stale double-delivery).
    const inputInvoke =
      adding && resourceId === parentRid ? mem().inputInvoke.filter((x) => x !== resourceId) : mem().inputInvoke
    update({ assumedReads, inputInvoke })
  }

  const toggleInvoke = (resourceId: ResourceId, modelReadable: boolean) => {
    anchorResource(resourceId)
    const cur = mem().inputInvoke
    const adding = !cur.includes(resourceId)
    const inputInvoke = adding ? [...cur, resourceId] : cur.filter((x) => x !== resourceId)
    // Switching to player invoke clears the parent's model-read tick; turning it off on a player-only entry drops its sections too.
    const assumedReads = adding
      ? mem().assumedReads.filter((x) => x !== resourceId)
      : !modelReadable
        ? mem().assumedReads.filter((x) => !x.startsWith(`${resourceId}#`))
        : mem().assumedReads
    update({ inputInvoke, assumedReads })
  }

  const toggleExpandMsg = (idx: number) => {
    const cur = mem().expandedMessages
    update({ expandedMessages: cur.includes(idx) ? cur.filter((x) => x !== idx) : [...cur, idx] })
  }

  /** Every message's expansion key: the outer ones by index, the wrapped ones apart (request-view.tsx). */
  const expandKeys = () => {
    const r = result()
    return [
      ...(r?.traces ?? []).map((tr) => tr.index),
      ...(r?.wrap?.traces ?? []).map((tr) => wrappedExpandKey(tr.index)),
    ]
  }
  const allExpanded = () => {
    const keys = expandKeys()
    return keys.length > 0 && keys.every((k) => expandedMessages().includes(k))
  }

  const toggleExpandAll = () => {
    update({ expandedMessages: allExpanded() ? [] : expandKeys() })
  }
  /** The hat worn wraps (#220). */
  const wraps = () => !!shown()?.connection.wrap

  const displayedMessages = () => {
    const r = result()
    if (!r) return []
    if (r.connection.routingSource === "none" || !r.wiredMessages) return r.messages
    // RequestView reads messages[trace.index]: a message the wire leaves out (no wiredRole) shows as assembled, so the
    // rows after it stay on their own text
    const wired = r.wiredMessages
    let j = 0
    return r.traces.map((tr) => (tr.wiredRole === undefined ? r.messages[tr.index] : wired[j++]))
  }

  const connectionTooltip = () => {
    const c = result()?.connection
    if (!c) return ""
    if (c.routingSource === "none") return t("promptTree.noConnectionNote")
    const parts = [c.providerName, c.modelId, c.format, c.deliver === "tool" && t("promptTree.deliverTool")]
    return parts.filter(Boolean).join(" / ") || c.routingSource || ""
  }

  const modifiedFieldCount = () => modifiedFields(mem().fields, opening()?.fields ?? [])

  const sampleCards = createMemo(() => characterCards(shelf()))
  /** The Hat editor applies a card as a sample, or none: the template alone. */
  const pickSample = (cardId: CardId | null) => {
    if (cardId === mem().cardId) return
    move({
      cardId,
      mode: "sandbox",
      storyId: undefined,
      nodeId: undefined,
      fields: {},
      events: [],
      greetingIndex: undefined,
    })
  }
  /** The worn hat leads review stages too; this preview is narrate's request, so that slot is marked absent. */
  const reviewHeld = (hatId: string | undefined) => {
    const h = hatList().find((x) => x.id === hatId)
    return (h?.review?.head ?? []).some(hatEntryActive)
  }

  /** The trial turn's input: its line, and the note to the narrator any turn can carry, at an opening or a story's node
   *  alike (a note the page did not show would still be sent). */
  const TrialInput = (props: { id: string; label: string }) => (
    <div class="pt-group flex flex-col gap-1">
      <label class={LABEL} for={props.id}>
        {props.label}
      </label>
      <textarea
        id={props.id}
        class="pt-textarea hairline"
        rows="2"
        enterkeyhint="enter"
        placeholder={t("promptTree.inputPlaceholder")}
        value={mem().inputText}
        onInput={(e) => update({ inputText: e.currentTarget.value }, "text")}
      />
      <input
        type="text"
        class="pt-input hairline"
        aria-label={t("promptTree.playerNote")}
        placeholder={t("promptTree.notePlaceholder")}
        enterkeyhint="done"
        value={mem().inputNote}
        onInput={(e) => update({ inputNote: e.currentTarget.value }, "text")}
      />
    </div>
  )

  const [selectedOmitted, setSelectedOmitted] = createSignal<string | null>(null)
  const [eventDraft, setEventDraft] = createSignal("")
  const [eventsOpen, setEventsOpen] = createSignal(false)
  const addCustomEvent = () => {
    const ev = eventDraft().trim()
    if (!ev) return
    if (!mem().events.includes(ev)) update({ events: [...mem().events, ev] })
    setEventDraft("")
  }

  return (
    <div class="inspect pt-page" data-pane={pane() === "outline" ? "pipeline" : "node"}>
      <header class="top">
        <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
          <Back />
        </button>
        <div class="pt-title-wrap flex items-center gap-2 min-w-0 flex-1">
          <h1 class="block">{t("promptTree.title")}</h1>
          <Show when={hatTitle()}>
            <span class="hidden lg:inline text-ink-2 text-body truncate">{hatTitle()}</span>
          </Show>
          <Show when={carded() && currentCardTitle()}>
            <span class="hidden lg:inline text-ink-2 text-body truncate">{currentCardTitle()}</span>
            <Show when={mem().owner === "hat"}>
              <span class="tag soft">{t("promptTree.sampleCard")}</span>
            </Show>
          </Show>
        </div>

        <div class="pt-header-end flex items-center gap-2 shrink-0">
          <Show when={carded() && !play()}>
            <span class="pt-mode">
              <Segment
                small
                label={t("promptTree.mode")}
                value={mem().mode}
                options={[
                  { value: "sandbox", label: t("promptTree.modeSandbox") },
                  {
                    value: "story",
                    label: t("promptTree.modeStory"),
                    disabled: !cardStories().length,
                    tip: cardStories().length ? undefined : t("promptTree.noStoriesForCard"),
                  },
                ]}
                onPick={switchMode}
              />
            </span>
          </Show>

          <Show when={result()}>
            {(r) => {
              const c = () => r().connection
              const isNone = () => c().routingSource === "none"
              return (
                <button
                  type="button"
                  class={{ "pt-conn": true, warn: isNone() }}
                  data-tip={connectionTooltip()}
                  onClick={() => openSettings("routing")}
                >
                  <Show
                    when={!isNone()}
                    fallback={
                      <>
                        <Warning aria-hidden="true" />
                        <span>{t("promptTree.noConnection")}</span>
                      </>
                    }
                  >
                    <Show when={c().modelId} fallback={<Plugs aria-hidden="true" />}>
                      {(mid) => <Family id={mid()} />}
                    </Show>
                    <span class="truncate">
                      {identify(nameTable().names, c().modelId ?? c().format ?? c().routingSource ?? "").displayName}
                    </span>
                  </Show>
                </button>
              )
            }}
          </Show>

          <span class="panes">
            <Segment
              small
              label={t("promptTree.view")}
              value={pane()}
              options={[
                { value: "outline", label: t("promptTree.paneOutline") },
                { value: "controls", label: t("promptTree.paneControls") },
              ]}
              onPick={setPane}
            />
          </span>
        </div>
      </header>

      <div class="cols">
        <section
          class="pane pipeline pt-main"
          ref={(el) => (mainPane = el)}
          aria-label={t("promptTree.paneOutline")}
          data-selectable
        >
          <Show when={loading() && !shown() && !errMsg()}>
            <span class="pt-meta-item text-ink-3" role="status">
              {t("promptTree.updating")}
            </span>
          </Show>
          <Show when={errMsg()}>
            {(msg) => (
              <div class={[ALERT, "bg-danger-soft text-danger"]} role="alert">
                <Warning class="shrink-0 size-4" aria-hidden="true" />
                <div>
                  <strong>{t("promptTree.previewError")}</strong>
                  <pre class="mt-1 mb-0 whitespace-pre-wrap wrap-anywhere font-mono text-caption">{msg()}</pre>
                </div>
              </div>
            )}
          </Show>

          <Show when={shown()}>
            {(r) => (
              <>
                <div class="flex items-center flex-wrap gap-2 px-1 text-caption text-ink-2 select-none">
                  <span class="pt-meta-item font-mono">{t("promptTree.messageCount", { n: r().traces.length })}</span>
                  <Show when={r().connection.hatName}>
                    {(hn) => (
                      <span class="pt-meta-item inline-flex items-center gap-1">
                        {t("promptTree.hatActive", { name: hn() })}
                        <Show when={wraps()}>
                          <WrapMark />
                        </Show>
                      </span>
                    )}
                  </Show>
                  <Show when={reviewHeld(r().connection.hatId)}>
                    <span class={ABSENT} data-tip={t("promptTree.reviewNotPreviewed")}>
                      <EyeOff class="size-[1em]" aria-hidden="true" />
                      {t("settings.slotReview")}
                    </span>
                  </Show>
                  <Show when={r().connection.deliver === "tool"}>
                    <span class="tag soft pt-deliver-chip">
                      {t("promptTree.deliverTool")}
                      {" · "}
                      {r().connection.toolChoice === "force" ? t("settings.hatToolForce") : t("settings.hatToolAuto")}
                    </span>
                  </Show>
                  <Show when={shownCard()?.upstream.lookup.status !== "not_applicable" && shownCard()}>
                    {(c) => (
                      <span class="pt-meta-item text-ink-3">
                        {c().upstream.lookup.status === "simulated_assumed"
                          ? t("promptTree.upstreamSimulated", { n: c().upstream.lookup.assumedReads.length })
                          : t("promptTree.upstreamSkipped")}
                      </span>
                    )}
                  </Show>
                  <span class={[META, !loading() && "invisible"]} role={loading() ? "status" : undefined}>
                    {t("promptTree.updating")}
                  </span>
                  <span class="rv-spacer" />
                  <Show when={expandKeys().length > 0}>
                    <button
                      type="button"
                      class="icon sm"
                      aria-label={t("promptTree.toggleExpandAll")}
                      aria-pressed={allExpanded() ? "true" : "false"}
                      data-tip={t("promptTree.toggleExpandAll")}
                      onClick={toggleExpandAll}
                    >
                      <Fold aria-hidden="true" />
                    </button>
                  </Show>
                </div>

                <Show when={r().connection.routingSource === "none"}>
                  <div class={[ALERT, "bg-alpha-1 text-ink-2"]}>
                    <span>{t("promptTree.noConnectionNote")}</span>
                    <button type="button" class="btn sm" onClick={() => openSettings("routing")}>
                      {t("app.goDefaultModel")}
                    </button>
                  </div>
                </Show>

                <Show when={r().diagnostics.length > 0}>
                  <div class="pt-diags flex flex-col gap-2">
                    <For each={r().diagnostics} keyed={false}>
                      {(d) => (
                        <div class={[ALERT, ALERT_TONE[d().level] ?? "bg-alpha-1 text-ink-2"]}>
                          <Warning class="shrink-0 size-4" aria-hidden="true" />
                          <span>{diagnosticText(d())}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <RequestView
                  messages={displayedMessages()}
                  traces={r().traces}
                  tool={r().connection.tool}
                  wrap={r().wrap}
                  cache={r().connection.cache}
                  wireError={r().wireError}
                  deliver={r().connection.deliver}
                  selectedKey={selectedKey()}
                  onSelectKey={(k) => update({ selectedKey: k })}
                  expandedMessages={expandedMessages()}
                  onToggleExpand={toggleExpandMsg}
                  resolveDestination={resolveDest}
                  onJump={jumpTo}
                />

                {/* Secondary section 1: Omitted items (collapsed by default) */}
                <details
                  class="pt-fold"
                  open={mem().showOmitted || undefined}
                  onToggle={(e) => {
                    if (e.currentTarget.open !== mem().showOmitted) update({ showOmitted: e.currentTarget.open })
                  }}
                >
                  <summary>
                    <Next class="pt-chev" aria-hidden="true" />
                    <span>{t("promptTree.omittedTitle")}</span>
                    <span class="tag mono">{r().omitted.length}</span>
                  </summary>
                  <div class="flex flex-col pt-1 px-2 pb-2 gap-2">
                    <Show
                      when={r().omitted.length > 0}
                      fallback={<p class="pt-empty m-0 p-1 text-ink-3 text-footnote">{t("promptTree.omittedEmpty")}</p>}
                    >
                      <div class="flex flex-col gap-1">
                        <For each={omitted()} keyed={(row) => row.key}>
                          {(row) => {
                            const item = () => row().item
                            const key = () => row().key
                            const open = () => selectedOmitted() === key()
                            const detail = () => {
                              const earlier = item().earlierPassage
                              if (earlier)
                                return t("promptTree.turnsBeforePassage", {
                                  n: earlier.turns,
                                  boundary: earlier.boundary,
                                })
                              const cut = r()
                              const story = cut.facet === "story" ? cut.story : undefined
                              if (story && item().reason === "outside_window")
                                return t("promptTree.turnsOutsideWindow", { n: story.foldStart })
                              if (story?.summaryRange && item().reason === "folded")
                                return t("promptTree.turnsSummarized", { n: story.foldStart, ...story.summaryRange })
                              return item().detail
                            }
                            return (
                              <div class={{ "pt-omitted-wrap rounded-base overflow-hidden": true, open: open() }}>
                                <button
                                  type="button"
                                  class="pt-omitted-row"
                                  aria-expanded={open() ? "true" : "false"}
                                  onClick={() => setSelectedOmitted(open() ? null : key())}
                                >
                                  <Next class="rv-chev shrink-0" aria-hidden="true" />
                                  <span class="tag mono">{item().category}</span>
                                  <span class="font-medium truncate">{item().label ?? item().id}</span>
                                  <span class="tag soft">{omittedReasonLabel(item().reason)}</span>
                                  <Show when={item().source.whenText}>
                                    {(w) => (
                                      <span class={COND} data-tip={w()}>
                                        {w()}
                                      </span>
                                    )}
                                  </Show>
                                </button>
                                <Show when={open()}>
                                  <div class="pt-omitted-detail flex flex-col p-2 gap-2">
                                    <Show when={detail()}>{(text) => <p class={BY}>{text()}</p>}</Show>
                                    <Show when={item().missingHoles?.length ? item().missingHoles : undefined}>
                                      {(holes) => (
                                        <p class={[BY, "font-mono"]}>
                                          {t("promptTree.missingHoles", { holes: holes().join(", ") })}
                                        </p>
                                      )}
                                    </Show>
                                    <SourceDetailCard
                                      source={item().source}
                                      excerpt={item().preview}
                                      destination={resolveDest(item().source)}
                                      onJump={jumpTo}
                                    />
                                  </div>
                                </Show>
                              </div>
                            )
                          }}
                        </For>
                      </div>
                    </Show>
                  </div>
                </details>

                {/* Secondary section 2: On-demand & manual entries (collapsed by default): hides plain 1-layer always entries */}
                <Show when={simulatableResources().length > 0}>
                  <details
                    class="pt-fold"
                    open={mem().showResources || undefined}
                    onToggle={(e) => {
                      if (e.currentTarget.open !== mem().showResources) update({ showResources: e.currentTarget.open })
                    }}
                  >
                    <summary>
                      <Next class="pt-chev" aria-hidden="true" />
                      <span>{t("promptTree.resourcesTitle")}</span>
                      <span class="tag mono">{simulatableResources().length}</span>
                      <Show when={mem().assumedReads.length > 0}>
                        <span class="tag ok">{t("promptTree.simulatedCount", { n: mem().assumedReads.length })}</span>
                      </Show>
                    </summary>
                    <div class="flex flex-col pt-1 px-2 pb-2 gap-2">
                      <div class="pt-res-list flex flex-col gap-1">
                        <For each={simulatableResources()} keyed={(res) => res.resourceId}>
                          {(res) => {
                            const delivered = () =>
                              res().residencyStatus === "delivered_this_turn" ||
                              res().residencyStatus === "resident_in_window" ||
                              res().residencyStatus === "resident_permanent"
                            const lockedPermanent = () =>
                              res().residencyStatus === "resident_permanent" &&
                              !res().simulatedRead &&
                              !res().playerInvoked
                            return (
                              <div class="pt-res-card" data-rid={res().resourceId}>
                                <div class="flex items-center flex-wrap gap-1">
                                  <span class="font-semibold text-ink">{res().title || t("prompts.untitled")}</span>
                                  <span class={{ tag: true, mono: true, ok: delivered() }}>
                                    {residencyLabel(res().residencyStatus)}
                                  </span>
                                  <Show when={res().totalLayers > 1}>
                                    <span class="tag mono">
                                      {t("promptTree.layerRatio", {
                                        unlocked: res().unlockedLayer,
                                        total: res().totalLayers,
                                      })}
                                    </span>
                                  </Show>
                                  <span class="inline-flex items-center ml-auto gap-1">
                                    <Show when={res().access.model}>
                                      <span class="tag soft">{t("promptTree.accessModel")}</span>
                                    </Show>
                                    <Show when={res().access.player}>
                                      <span class="tag soft">{t("promptTree.accessPlayer")}</span>
                                    </Show>
                                  </span>
                                </div>
                                <Show
                                  when={
                                    (!lockedPermanent() && res().access.model) ||
                                    res().access.player ||
                                    mem().assumedReads.includes(res().resourceId) ||
                                    mem().inputInvoke.includes(res().resourceId)
                                  }
                                >
                                  <div class="pt-res-actions flex flex-wrap gap-2">
                                    <Show
                                      when={
                                        (!lockedPermanent() && res().access.model) ||
                                        mem().assumedReads.includes(res().resourceId)
                                      }
                                    >
                                      <Tick
                                        class="pt-check"
                                        on={mem().assumedReads.includes(res().resourceId)}
                                        onFlip={() => toggleAssumedRead(res().resourceId)}
                                      >
                                        <span>{t("promptTree.simulateModelRead")}</span>
                                      </Tick>
                                    </Show>
                                    <Show when={res().access.player || mem().inputInvoke.includes(res().resourceId)}>
                                      <Tick
                                        class="pt-check"
                                        on={mem().inputInvoke.includes(res().resourceId)}
                                        onFlip={() => toggleInvoke(res().resourceId, res().access.model)}
                                      >
                                        <span>{t("promptTree.simulatePlayerInvoke")}</span>
                                      </Tick>
                                    </Show>
                                  </div>
                                </Show>
                                <Show when={res().sections.length > 0}>
                                  <div class="flex flex-wrap gap-1 pl-3">
                                    <For each={res().sections} keyed={(s) => s.resourceId}>
                                      {(sec) => {
                                        const canRead = () =>
                                          res().access.model ||
                                          sec().inCatalog ||
                                          mem().assumedReads.includes(sec().resourceId)
                                        return (
                                          <Tick
                                            class="pt-check sm"
                                            on={mem().assumedReads.includes(sec().resourceId)}
                                            disabled={!canRead()}
                                            onFlip={() => toggleAssumedRead(sec().resourceId)}
                                          >
                                            <span>{sec().title || t("prompts.untitled")}</span>
                                            <Show when={sec().resident}>
                                              <span class="tag mono">{t("promptTree.resWindow")}</span>
                                            </Show>
                                          </Tick>
                                        )
                                      }}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            )
                          }}
                        </For>
                      </div>
                    </div>
                  </details>
                </Show>

                {/* Secondary section 3: Sandbox events (collapsed by default, supports custom readout events) */}
                <Show when={opening()}>
                  {(o) => (
                    <details class="pt-fold" open={eventsOpen()} onToggle={(e) => setEventsOpen(e.currentTarget.open)}>
                      <summary>
                        <Next class="pt-chev" aria-hidden="true" />
                        <span>{t("promptTree.events")}</span>
                        <Show when={mem().events.length > 0}>
                          <span class="tag mono">{mem().events.length}</span>
                        </Show>
                      </summary>
                      <div class="pt-events flex flex-col pt-1 px-2 pb-2 gap-1">
                        <For each={o().opening.eventOptions} keyed={false}>
                          {(ev) => (
                            <Tick class="pt-check sm" on={mem().events.includes(ev())} onFlip={() => toggleEvent(ev())}>
                              <span class="mono">{ev()}</span>
                            </Tick>
                          )}
                        </For>
                        <For each={mem().events.filter((ev) => !o().opening.eventOptions.includes(ev))} keyed={false}>
                          {(ev) => (
                            <Tick class="pt-check sm" on onFlip={() => toggleEvent(ev())}>
                              <span class="mono">{ev()}</span>
                            </Tick>
                          )}
                        </For>
                        <input
                          type="text"
                          class="pt-input hairline"
                          aria-label={t("promptTree.events")}
                          placeholder={t("promptTree.eventPlaceholder")}
                          autocapitalize="none"
                          autocorrect="off"
                          spellcheck="false"
                          enterkeyhint="done"
                          value={eventDraft()}
                          onInput={(e) => setEventDraft(e.currentTarget.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.isComposing) {
                              e.preventDefault()
                              addCustomEvent()
                            }
                          }}
                        />
                      </div>
                    </details>
                  )}
                </Show>
              </>
            )}
          </Show>
        </section>

        <aside class="pane node" aria-label={t("promptTree.paneControls")}>
          {/* The Hat editor's sample card: none (the template alone) unless the author applies one */}
          <Show when={mem().owner === "hat" && sampleCards().length > 0}>
            <div class="pt-group flex flex-col gap-1">
              <span class={LABEL}>{t("promptTree.sampleCardSelect")}</span>
              <Menu
                fit
                small
                label={t("promptTree.sampleCardSelect")}
                value={JSON.stringify(mem().cardId)}
                options={[
                  { value: "null", label: t("promptTree.sampleCardNone") },
                  ...sampleCards().map((c) => ({ value: JSON.stringify(c.id), label: c.title })),
                ]}
                onPick={(value) => pickSample(JSON.parse(value))}
              />
            </div>
          </Show>

          <Show
            when={mem().cardId === null || (mem().mode === "sandbox" && !play())}
            fallback={
              /* Story branch mode controls */
              <>
                <Show when={cardStories().length}>
                  <div class="pt-group flex flex-col gap-1">
                    <span class={LABEL}>{t("promptTree.storySelect")}</span>
                    <Menu
                      fit
                      small
                      label={t("promptTree.storySelect")}
                      value={mem().storyId !== undefined ? String(mem().storyId) : undefined}
                      options={cardStories().map((s) => ({
                        value: String(s.id),
                        label: `${s.title ?? t("stories.newStory")} (#${s.turns})`,
                      }))}
                      onPick={(v) => {
                        const sid = lib()?.stories.find((row) => String(row.id) === v)?.id
                        if (sid !== undefined) move({ mode: "story", storyId: sid, nodeId: undefined })
                      }}
                    />
                  </div>
                </Show>
                <Show when={resultStory()}>
                  {(st) => (
                    <div class="flex flex-wrap gap-1 select-none">
                      <span class="tag mono">{t("promptTree.turnCount", { n: st().turnCount })}</span>
                      <span class="tag mono" data-tip={budgetLine(st().window)}>
                        {windowTag(st().window)}
                      </span>
                      <Show when={st().summarized && st().summaryRange}>
                        {(range) => <span class="tag ok">{t("promptTree.summarizedRange", range())}</span>}
                      </Show>
                      <Show when={st().foldStart > 0 && !st().summarized}>
                        <span class="tag warn">{t("promptTree.missingSummary")}</span>
                      </Show>
                      <Show when={st().settlementFailed}>
                        <span class="tag warn">{t("promptTree.settlementFailed")}</span>
                      </Show>
                    </div>
                  )}
                </Show>

                <Show when={mem().storyId !== undefined}>
                  <div class="pt-group flex flex-col gap-1">
                    <div class="flex items-center justify-between gap-2 min-h-control-sm select-none">
                      <span class={LABEL}>{t("promptTree.branchNode")}</span>
                    </div>
                    <div class="scroller flex flex-col gap-1 max-h-72 overflow-y-auto overscroll-contain [scrollbar-gutter:auto]">
                      <button
                        type="button"
                        class="pt-node-row"
                        aria-current={mem().nodeId === null ? "true" : undefined}
                        onClick={() => move({ nodeId: null })}
                      >
                        <span class="mono">—</span>
                        <span class={SNIP}>{t("promptTree.beforeFirstTurn")}</span>
                      </button>
                      <For each={storyNodes()} keyed={(n) => n.id}>
                        {(n) => {
                          const effectiveNodeId = () =>
                            mem().nodeId !== undefined ? mem().nodeId : (resultStory()?.nodeId ?? storyHead())
                          const active = () => effectiveNodeId() === n().id
                          const snippet = () =>
                            (n().prose || n().input.text || "").replace(/\s+/g, " ").trim().slice(0, 60)
                          return (
                            <button
                              type="button"
                              class="pt-node-row"
                              aria-current={active() ? "true" : undefined}
                              onClick={() => update({ nodeId: n().id })}
                            >
                              <span class="mono">#{n().id}</span>
                              <span class={SNIP}>{snippet() || t("promptTree.emptyTurn")}</span>
                              <Show when={storyHead() === n().id}>
                                <span class="tag ok">{t("promptTree.head")}</span>
                              </Show>
                            </button>
                          )
                        }}
                      </For>
                    </div>
                  </div>
                </Show>

                <TrialInput id="pt-story-input" label={t("promptTree.nextInput")} />
              </>
            }
          >
            {/* The template alone, or a card at an opening: its opening controls when the result offers them */}
            <Show when={opening()?.opening.greetings.length}>
              <div class="pt-group flex flex-col gap-1">
                <span class={LABEL}>{t("card.opening")}</span>
                <Menu
                  fit
                  small
                  label={t("card.opening")}
                  value={
                    opening()?.opening.greetingIndex === null
                      ? "__none__"
                      : String(opening()?.opening.greetingIndex ?? 0)
                  }
                  options={[
                    { value: "__none__", label: t("card.noOpening") },
                    ...(opening()?.opening.greetings ?? []).map((g) => ({
                      value: String(g.index),
                      label: `${g.index + 1}. ${g.label}`,
                    })),
                  ]}
                  onPick={(v) => update({ greetingIndex: v === "__none__" ? null : Number(v) })}
                />
              </div>
            </Show>

            <Show when={opening()?.fields.length}>
              <div class="pt-group flex flex-col gap-1">
                <div class="flex items-center justify-between gap-2 min-h-control-sm select-none">
                  <span class={LABEL}>{t("promptTree.fields")}</span>
                  <button
                    type="button"
                    class="icon sm pt-reset disabled:invisible"
                    disabled={modifiedFieldCount() === 0}
                    aria-label={t("promptTree.resetFields")}
                    data-tip={t("promptTree.resetFields")}
                    onClick={resetFields}
                  >
                    <Swipe aria-hidden="true" />
                  </button>
                </div>
                <div class="pt-fields flex flex-col gap-1">
                  <For each={opening()?.fields ?? []} keyed={(f) => f.path}>
                    {(f) => {
                      const localVal = () =>
                        Object.hasOwn(mem().fields, f().path) ? mem().fields[f().path] : f().value
                      const changed = () => localVal() !== f().initial
                      const fieldText = () => (typeof localVal() === "string" ? (localVal() as string) : "")
                      const numVal = () => (typeof localVal() === "number" ? (localVal() as number) : 0)
                      return (
                        <div class={{ "pt-field": true, changed: changed() }}>
                          <div class="flex items-center gap-1 min-w-0 flex-1 select-none">
                            <span class="text-footnote truncate" data-tip={f().path}>
                              {f().label}
                            </span>
                            <Show when={f().hidden}>
                              <span
                                class="inline-flex items-center text-ink-3 shrink-0"
                                data-tip={t("promptTree.hiddenField")}
                                aria-label={t("promptTree.hiddenField")}
                              >
                                <EyeOff class="size-[13px]" aria-hidden="true" />
                              </span>
                            </Show>
                            <Show when={changed()}>
                              <span class={DOT} aria-label={t("promptTree.modified")} />
                            </Show>
                          </div>
                          <Show when={f().type === "integer" || f().type === "number"}>
                            <Stepper
                              label={f().label}
                              value={numVal()}
                              min={f().min}
                              max={f().max}
                              step={f().type === "integer" ? 1 : 0.5}
                              onChange={(n) => setField(f().path, n, "step")}
                            />
                          </Show>
                          <Show when={f().type === "boolean"}>
                            <Switch
                              on={Boolean(localVal())}
                              label={f().label}
                              onFlip={() => setField(f().path, !localVal())}
                            />
                          </Show>
                          <Show when={f().type === "enum" && f().options?.length}>
                            <Menu
                              small
                              label={f().label}
                              value={enumKey(localVal()) ?? ""}
                              options={(f().options ?? []).map((option) => ({
                                value: enumKey(option),
                                label: typeof option === "string" ? option : JSON.stringify(option),
                              }))}
                              onPick={(v) => {
                                const option = (f().options ?? []).find((item) => enumKey(item) === v)
                                if (option !== undefined) setField(f().path, option)
                              }}
                            />
                          </Show>
                          <Show when={f().type === "string"}>
                            <input
                              type="text"
                              class="pt-input hairline"
                              aria-label={f().label}
                              autocapitalize="none"
                              autocorrect="off"
                              spellcheck="false"
                              enterkeyhint="done"
                              value={fieldText()}
                              onInput={(e) => setField(f().path, e.currentTarget.value, "text")}
                            />
                          </Show>
                          <Show when={f().type === "array" || f().type === "object"}>
                            <span class="mono text-footnote text-ink-3 truncate min-w-0">
                              {JSON.stringify(localVal())}
                            </span>
                          </Show>
                        </div>
                      )
                    }}
                  </For>
                </div>
              </div>
            </Show>

            <TrialInput id="pt-sandbox-input" label={t("promptTree.playerInput")} />
          </Show>
        </aside>
      </div>
    </div>
  )
}
