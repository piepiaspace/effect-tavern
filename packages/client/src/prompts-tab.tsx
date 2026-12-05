import { staticLore } from "@effect-tavern/runtime/src/card.ts"
import { policy } from "@effect-tavern/runtime/src/lore.ts"
import { PALETTE_LIMIT, PALETTE_TAGS, type PaletteTag } from "@effect-tavern/runtime/src/layer.ts"
import { canonicalJson } from "@effect-tavern/runtime/src/canonical-json.ts"
import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/solid/accordion"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/solid/dialog"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/solid/segmented-control"
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  For,
  onCleanup,
  reconcile,
  Show,
  snapshot,
  untrack,
} from "solid-js"
import { autosize } from "./autosize.ts"
import { ask, blurField, dialogHandle, Menu, newId, type Option, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Caret, Close, Clue, More, Plus, Trash } from "./icons.tsx"
import { leaveArea, leaveInput, type Save } from "./layer-tabs.tsx"
import { isConstrainedFiction as isConstrainedFragment } from "@effect-tavern/runtime/src/fragment.ts"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"
import {
  layerOf,
  MAX_ENTRY_SECTIONS,
  paletteLabel,
  promptsOf,
  type PromptItem,
  type PromptMode,
  type PromptOrigin,
  type PromptResidency,
  type PromptSection,
  type PromptSource,
} from "./pack.ts"
import type { Pack } from "./store.ts"
import { coarse, openingFocus } from "./viewport.ts"
import { settleAssetWrites } from "./wire.ts"

type FilterMode = "all" | PromptMode

export type PromptsTabProps =
  | {
      source: "pack"
      pack: Pack
      packs?: readonly Pack[]
      reload: number
      focusItem?: { id: string; seq: number }
      onSave: Save
      onTransferred?: (id: string, renamed: readonly RenamedItem[]) => void
    }
  | {
      source: "card"
      prompts: readonly PromptItem[]
      reload: number
      onChange: (items: PromptItem[]) => void
    }

const SAVE_DELAY = 350
const MODES: readonly PromptMode[] = ["always", "auto", "manual"]
const FILTERS: readonly FilterMode[] = ["all", "always", "auto", "manual"]

const modeLabel = (m: PromptMode) =>
  m === "always" ? t("prompts.modeAlways") : m === "auto" ? t("prompts.modeAuto") : t("prompts.modeManual")

const residencyLabel = (r: PromptResidency) =>
  r === "window" ? t("invoke.window") : r === "turn" ? t("invoke.turn") : t("invoke.permanent")

const isConstrainedFiction = (item: PromptItem) => item.from?.kind === "fiction" && isConstrainedFragment(item.from.raw)
const isMultiLayer = (item: PromptItem) => (item.layers?.length ?? 0) > 1
const isGatedLore = (item: PromptItem) => item.from?.kind === "lore" && !staticLore(item.from.raw)

const charCountOf = (item: PromptItem) => {
  let total = isMultiLayer(item) ? item.layers!.reduce((sum, l) => sum + l.trim().length, 0) : item.body.trim().length
  for (const s of item.sections) total += s.body.trim().length
  return total
}

const firstLineOf = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? ""

const isEmptyPrompt = (item: PromptItem) =>
  isMultiLayer(item)
    ? !item.layers!.some((l) => l.trim()) && !item.sections.some((s) => s.body.trim())
    : !item.body.trim() && !item.sections.some((s) => s.body.trim())

const displayTitleOf = (item: PromptItem) => item.title.trim() || t("prompts.untitled")

const promptContent = (p: Pack) => canonicalJson(p.entries ?? [])

export const PromptsTab = (props: PromptsTabProps) => {
  const [items, setItems] = createStore<PromptItem[]>([])
  const [filter, setFilter] = createSignal<FilterMode>("all")
  const [query, setQuery] = createSignal("")
  const [paletteOpen, setPaletteOpen] = createSignal(false)
  const [openGroups, setOpenGroups] = createSignal<PaletteTag[]>([])
  const [editingId, setEditingId] = createSignal<string | null>(null)
  const [activeSecId, setActiveSecId] = createSignal<string | null>(null)
  const [activeLayerIdx, setActiveLayerIdx] = createSignal(0)
  const editor = dialogHandle()

  // a prompt just made opens on its title; under a finger the dialog takes the focus and a tap the field (viewport.ts)
  const [fresh, setFresh] = createSignal(false)
  let focusSecFor: string | null = null
  let secTitleInput: HTMLInputElement | undefined

  const source = (): PromptSource => props.source
  let basePack = untrack(() => (props.source === "pack" ? props.pack : undefined))
  const [ready, setReady] = createSignal(untrack(() => props.source === "card"))
  const [saving, setSaving] = createSignal(false)
  const [saveError, setSaveError] = createSignal("")
  let submitted: { content: string; version: number } | undefined
  let version = 0
  let confirmed = 0
  let saveTimer: ReturnType<typeof setTimeout> | undefined

  // Reopening a pack can race the last write from its previous editor.
  if (untrack(() => props.source === "pack")) {
    void settleAssetWrites("pack").then(() => setReady(true))
  }

  createEffect(
    () => {
      if (!ready() || editingId() || saving() || saveError()) return null
      return props.source === "pack"
        ? { kind: "pack" as const, pack: props.pack }
        : { kind: "card" as const, prompts: props.prompts }
    },
    (incoming) => {
      if (!incoming) return
      if (incoming.kind === "pack") {
        basePack = incoming.pack
        setItems(reconcile(promptsOf(incoming.pack)))
      } else {
        setItems(
          reconcile(
            incoming.prompts.map((x) => ({
              ...x,
              sections: x.sections.map((s) => ({ ...s })),
              ...(x.layers && { layers: [...x.layers] }),
            })),
          ),
        )
      }
    },
  )

  const clearTimer = () => {
    clearTimeout(saveTimer)
    saveTimer = undefined
  }

  createEffect(
    () => props.reload,
    (restored, previous) => {
      if (previous === undefined || restored === previous) return
      clearTimer()
      confirmed = version
      submitted = undefined
      setSaving(false)
      setSaveError("")
      editor.close()
      setEditingId(null)
      setActiveSecId(null)
      setActiveLayerIdx(0)
    },
  )

  const flushSave = () => {
    clearTimer()
    if (props.source === "card") {
      props.onChange(snapshot(items))
      return
    }
    const base = basePack
    if (!base) return
    const written = new Map<string, PromptOrigin>()
    const next = layerOf(base, snapshot(items), written)
    const content = promptContent(next)
    // Compare against the live acknowledged `props.pack` (not lagging `basePack`) when no write is in flight,
    // so a failed revert back to the original content still retries while an earlier save's post-PUT refresh settles.
    if (content === (submitted?.content ?? promptContent(props.pack))) {
      setSaveError("")
      return
    }

    // Keep the assigned storage id for subsequent edits (including renames), and keep
    // the UI id, current section and text exactly as the author is editing them.
    setItems((rows) => {
      for (const row of rows) {
        const origin = written.get(row.id)
        if (origin) row.from = origin
      }
    })
    const write = { content, version: ++version }
    submitted = write
    setSaving(true)
    setSaveError("")
    void props
      .onSave((p) => {
        const { entries: _, ...rest } = p
        return next.entries ? { ...rest, entries: next.entries } : rest
      })
      .then(
        () => {
          if (write.version > confirmed) {
            confirmed = write.version
            basePack = next
          }
          if (submitted !== write) return
          submitted = undefined
          setSaving(false)
        },
        (error: unknown) => {
          if (submitted !== write) return
          submitted = undefined
          setSaveError(error instanceof Error ? error.message : String(error))
          setSaving(false)
        },
      )
  }

  const scheduleSave = () => {
    if (props.source === "card") {
      props.onChange(snapshot(items))
      return
    }
    clearTimer()
    saveTimer = setTimeout(flushSave, SAVE_DELAY)
  }

  onCleanup(() => {
    if (saveTimer !== undefined) flushSave()
  })

  createEffect(
    () => activeSecId(),
    (id) => {
      if (!id || focusSecFor !== id) return
      focusSecFor = null
      requestAnimationFrame(() => secTitleInput?.focus())
    },
  )

  const editingItem = createMemo(() => {
    const id = editingId()
    return id ? (items.find((x) => x.id === id) ?? null) : null
  })

  const paletteOptions = (current?: PaletteTag): Option<PaletteTag | "none">[] => [
    { value: "none", label: t("prompts.noPaletteGroup") },
    ...PALETTE_TAGS.map((tag) => {
      const full = current !== tag && items.filter((row) => row.tag === tag).length >= PALETTE_LIMIT[tag]
      const name = paletteLabel(tag)
      return { value: tag, label: full ? t("prompts.paletteFull", { name }) : name, disabled: full }
    }),
  ]

  const activeSection = createMemo(() => {
    const item = editingItem()
    const secId = activeSecId()
    if (!item || !secId) return null
    return item.sections.find((s) => s.id === secId) ?? null
  })

  const counts = createMemo(() => {
    let always = 0
    let auto = 0
    let manual = 0
    for (const item of items) {
      if (item.mode === "always") always++
      else if (item.mode === "auto") auto++
      else manual++
    }
    return { all: items.length, always, auto, manual }
  })

  const filtered = createMemo(() => {
    const f = filter()
    const needle = query().trim().toLowerCase()
    return items.filter((item) => {
      if (f !== "all" && item.mode !== f) return false
      if (!needle) return true
      const haystack = [
        item.title,
        item.hint,
        item.body,
        ...(item.layers ?? []),
        ...item.sections.flatMap((s) => [s.title, s.body]),
      ]
        .join("\n")
        .toLowerCase()
      return haystack.includes(needle)
    })
  })

  const paletteGroups = createMemo(() => {
    if (props.source !== "pack") return []
    const rows = filtered()
    return PALETTE_TAGS.map((tag) => ({
      tag,
      items: rows.filter((item) => item.tag === tag),
    })).filter((g) => g.items.length > 0)
  })

  const regularItems = createMemo(() => (props.source === "pack" ? filtered().filter((item) => !item.tag) : filtered()))

  const activePalette = createMemo(() =>
    paletteGroups()
      .map((g) => g.items.find((item) => item.enabled))
      .filter((item): item is PromptItem => item !== undefined),
  )

  const showPalette = () => paletteOpen() || query().trim().length > 0 || regularItems().length === 0
  const shownGroups = () => (query().trim().length > 0 ? paletteGroups().map((g) => g.tag) : openGroups())

  let panelEl: HTMLElement | undefined
  let lastFocusedSeq = 0
  // The entry asked for is looked up in the list alone. The list is empty until `ready` lets the effect above fill it,
  // so this one need not read `ready` too: reading both ran it twice for the one write (once on the still-empty list).
  createEffect(
    () => {
      if (props.source !== "pack") return null
      const req = props.focusItem
      if (!req || req.seq === lastFocusedSeq) return null
      const hit = items.find((x) => x.from?.kind === "entry" && x.from.raw.id === req.id)
      return hit ? { id: req.id, seq: req.seq, tag: hit.tag } : null
    },
    (target) => {
      if (!target) return
      lastFocusedSeq = target.seq
      if (target.tag) {
        setPaletteOpen(true)
        setOpenGroups((prev) => (prev.includes(target.tag!) ? prev : [...prev, target.tag!]))
      }
      requestAnimationFrame(() => {
        panelEl?.querySelector<HTMLElement>(`[data-pack-item="${CSS.escape(target.id)}"]`)?.focus()
      })
    },
  )

  const updateItem = (id: string, fn: (draft: PromptItem) => void, mode: "immediate" | "debounced" = "immediate") => {
    setItems((list) => {
      const target = list.find((x) => x.id === id)
      if (!target) return
      fn(target)
      if (props.source === "pack" && target.enabled && target.tag) {
        for (const other of list) {
          if (other.id !== target.id && other.tag === target.tag && other.enabled) other.enabled = false
        }
      }
    })
    if (mode === "immediate") flushSave()
    else scheduleSave()
  }

  const openEditor = (id: string) => {
    blurField()
    setEditingId(id)
    setActiveSecId(null)
    setActiveLayerIdx(0)
    void editor.open()
  }

  const onEditorClosed = () => {
    const closedId = editingId()
    if (closedId) {
      let closedTag: PaletteTag | undefined
      setItems((list) => {
        const idx = list.findIndex((x) => x.id === closedId)
        if (idx < 0) return
        const target = list[idx]
        for (let j = target.sections.length - 1; j >= 0; j--) {
          const s = target.sections[j]
          if (!s.body.trim()) target.sections.splice(j, 1)
        }
        if (isEmptyPrompt(target)) list.splice(idx, 1)
        else closedTag = target.tag
      })
      if (closedTag) {
        setPaletteOpen(true)
        setOpenGroups((prev) => (prev.includes(closedTag!) ? prev : [...prev, closedTag!]))
      }
      flushSave()
    }
    setEditingId(null)
    setActiveSecId(null)
    setActiveLayerIdx(0)
    setFresh(false)
  }

  const createPrompt = () => {
    blurField()
    const id = newId("prompt")
    const p = policy(source(), { activation: "always" })
    const fresh: PromptItem = {
      id,
      title: "",
      body: "",
      enabled: true,
      mode: "always",
      hint: "",
      position: "head",
      residency: p.residency,
      playerAccess: p.access.player,
      sections: [],
    }
    setFresh(true)
    if (filter() !== "all" && filter() !== "always") setFilter("all")
    setQuery("")
    setItems((list) => {
      list.push(fresh)
    })
    openEditor(id)
  }

  const removePrompt = (item: PromptItem) => {
    blurField()
    const run = () => {
      if (editingId() === item.id) {
        editor.close()
      }
      setItems((list) => {
        const idx = list.findIndex((x) => x.id === item.id)
        if (idx >= 0) list.splice(idx, 1)
      })
      flushSave()
    }
    const hasContent =
      Boolean(item.title.trim() || item.hint.trim() || item.body.trim() || item.layers?.some((l) => l.trim())) ||
      item.sections.length > 0
    if (hasContent) {
      ask(t("prompts.confirmDelete", { name: displayTitleOf(item) }), run)
    } else {
      run()
    }
  }

  const addSection = (itemId: string) => {
    blurField()
    const target = items.find((x) => x.id === itemId)
    if (!target || target.sections.length >= MAX_ENTRY_SECTIONS) return
    const secId = newId("sec")
    focusSecFor = secId
    setItems((list) => {
      const item = list.find((x) => x.id === itemId)
      if (item) {
        item.narrationOnly = false
        item.sections.push({ id: secId, title: "", body: "" })
      }
    })
    setActiveSecId(secId)
  }

  const removeSection = (itemId: string, sec: PromptSection) => {
    blurField()
    const run = () => {
      const target = items.find((x) => x.id === itemId)
      const prevIdx = target ? target.sections.findIndex((s) => s.id === sec.id) : -1
      setItems((list) => {
        const item = list.find((x) => x.id === itemId)
        if (!item) return
        const idx = item.sections.findIndex((s) => s.id === sec.id)
        if (idx >= 0) item.sections.splice(idx, 1)
      })
      flushSave()
      if (activeSecId() === sec.id) {
        const nextList = items.find((x) => x.id === itemId)?.sections ?? []
        const fallback = nextList[prevIdx] ?? nextList[prevIdx - 1] ?? null
        setActiveSecId(fallback ? fallback.id : null)
      }
    }
    if (sec.title.trim() || sec.body.trim()) {
      ask(t("packs.confirmDeleteSection", { name: sec.title.trim() || t("packs.untitledSection") }), run)
    } else {
      run()
    }
  }

  const saveNotice = () => (
    <Show when={saveError()}>
      {(message) => (
        <p role="alert">
          {message()}{" "}
          <button type="button" class="btn sm" onClick={flushSave}>
            {t("common.retry")}
          </button>
        </p>
      )}
    </Show>
  )

  const filterLabel = (f: FilterMode) => (f === "all" ? t("prompts.filterAll") : modeLabel(f))

  const PromptRow = (rowProps: { item: PromptItem }) => {
    const displayTitle = () => displayTitleOf(rowProps.item)
    const chars = () => charCountOf(rowProps.item)
    const secondaryCol = () =>
      rowProps.item.position === "tail"
        ? t("prompts.positionTail")
        : rowProps.item.sections.length > 0
          ? t("packs.sectionsCount", { n: rowProps.item.sections.length })
          : ""
    const microSummary = () => {
      const cur = rowProps.item
      if (cur.mode !== "always" && cur.hint.trim()) return cur.hint.trim()
      return firstLineOf(cur.body)
    }

    return (
      <div class="prompt-item" data-disabled={rowProps.item.enabled ? "false" : "true"}>
        <div class="prompt-row-wrap">
          <button
            type="button"
            class="prompt-row"
            data-pack-item={rowProps.item.from?.kind === "entry" ? rowProps.item.from?.raw.id : undefined}
            onClick={() => openEditor(rowProps.item.id)}
          >
            <span class="prompt-row-text">
              <span
                class={{
                  "prompt-row-title": true,
                  untitled: displayTitle() === t("prompts.untitled"),
                }}
              >
                {displayTitle()}
              </span>
              <Show when={microSummary()}>{(sum) => <span class="prompt-row-gist">{sum()}</span>}</Show>
            </span>

            <span class="prompt-row-cols">
              <span class="prompt-col-meta">{secondaryCol()}</span>
              <span class="prompt-col-chars mono">{chars() > 0 ? t("common.chars", { n: chars() }) : ""}</span>
              <span class="prompt-col-mode">{modeLabel(rowProps.item.mode)}</span>
            </span>
          </button>

          <div class="prompt-row-switch">
            <Switch
              on={rowProps.item.enabled}
              label={t("prompts.toggleItem", { name: displayTitle() })}
              onFlip={() =>
                updateItem(rowProps.item.id, (draft) => {
                  draft.enabled = !draft.enabled
                })
              }
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <section class="wpanel prompt-panel" ref={panelEl} role="tabpanel" aria-label={t("prompts.tab")}>
      <div class="prompt-toolbar">
        <div class="prompt-toolbar-in">
          <div class="prompt-filters" role="group" aria-label={t("prompts.filterLabel")}>
            <For each={FILTERS}>
              {(f) => (
                <button
                  type="button"
                  class="prompt-filter-btn"
                  aria-pressed={filter() === f ? "true" : "false"}
                  onClick={() => (blurField(), setFilter(f))}
                >
                  <span>{filterLabel(f)}</span>
                  <span class="prompt-filter-count mono">{counts()[f]}</span>
                </button>
              )}
            </For>
          </div>

          <label class="prompt-search">
            <Clue aria-hidden="true" />
            <input
              type="search"
              enterkeyhint="search"
              placeholder={t("prompts.searchPlaceholder")}
              aria-label={t("prompts.searchLabel")}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return
                e.preventDefault()
                setQuery("")
                e.currentTarget.blur()
              }}
            />
            <Show when={query().length > 0}>
              <button
                type="button"
                class="icon sm prompt-search-clear"
                aria-label={t("prompts.clearSearch")}
                onClick={() => setQuery("")}
              >
                <Close aria-hidden="true" />
              </button>
            </Show>
          </label>

          <div class="polish-toolbar-actions">
            <button type="button" class="btn prompt-add-btn" disabled={!ready()} onClick={createPrompt}>
              <Plus aria-hidden="true" />
              <span>{t("prompts.add")}</span>
            </button>
            <Show when={props.source === "pack" ? props : undefined}>
              {(packProps) => (
                <TabTransferMenu
                  pack={packProps().pack}
                  sections={["entries"]}
                  canExport={(packProps().pack.entries?.length ?? 0) > 0 || items.some((item) => !isEmptyPrompt(item))}
                  fileTag="prompts"
                  beforeTransfer={flushSave}
                  onImported={(id, renamed) => packProps().onTransferred?.(id, renamed)}
                  onNotice={(n) => {
                    if (n.error) setSaveError(n.text)
                  }}
                />
              )}
            </Show>
          </div>
        </div>
      </div>

      <Show when={!editingId()}>{saveNotice()}</Show>
      <div class="prompt-list scroller">
        <div class="prompt-column">
          <Show when={items.length > 0} fallback={<p class="prompt-empty">{t("prompts.empty")}</p>}>
            <Show when={filtered().length > 0} fallback={<p class="prompt-empty">{t("prompts.noMatch")}</p>}>
              <Show when={paletteGroups().length > 0}>
                <Collapsible
                  class="prompt-palette-box"
                  open={showPalette()}
                  onOpenChange={(open) => setPaletteOpen(open)}
                >
                  <CollapsibleTrigger class="prompt-palette-head">
                    <span class="prompt-palette-title">{t("writing.palette")}</span>
                    <div class="prompt-palette-active">
                      <For each={activePalette()} keyed={(item) => item.id}>
                        {(item) => <span class="tag clip">{displayTitleOf(item())}</span>}
                      </For>
                    </div>
                    <Caret class="prompt-palette-caret" aria-hidden="true" />
                  </CollapsibleTrigger>
                  <CollapsiblePanel class="prompt-palette-panel">
                    <Accordion
                      class="prompt-palette-acc"
                      value={shownGroups()}
                      onValueChange={(next) => setOpenGroups(next)}
                    >
                      <For each={paletteGroups()} keyed={(g) => g.tag}>
                        {(group) => {
                          const active = () => group().items.find((item) => item.enabled)
                          return (
                            <AccordionItem class="prompt-palette-card" value={group().tag}>
                              <AccordionHeader class="prompt-palette-card-head">
                                <AccordionTrigger class="prompt-palette-card-trigger">
                                  <span class="prompt-palette-card-title">{paletteLabel(group().tag)}</span>
                                  <span class="prompt-palette-card-meta">
                                    <Show when={active()}>
                                      {(entry) => <span class="tag clip">{displayTitleOf(entry())}</span>}
                                    </Show>
                                    <span class="prompt-palette-card-count mono">{group().items.length}</span>
                                    <Caret class="prompt-palette-caret" aria-hidden="true" />
                                  </span>
                                </AccordionTrigger>
                              </AccordionHeader>
                              <AccordionPanel class="prompt-palette-card-panel">
                                <For each={group().items} keyed={(x) => x.id}>
                                  {(item) => <PromptRow item={item()} />}
                                </For>
                              </AccordionPanel>
                            </AccordionItem>
                          )
                        }}
                      </For>
                    </Accordion>
                  </CollapsiblePanel>
                </Collapsible>
              </Show>
              <For each={regularItems()} keyed={(x) => x.id}>
                {(item) => <PromptRow item={item()} />}
              </For>
            </Show>
          </Show>
        </div>
      </div>

      <Dialog controller={editor} onOpenChangeComplete={(open) => !open && onEditorClosed()}>
        <DialogContent
          class="modal prompt-modal"
          initialFocus={openingFocus(fresh() ? ".prompt-title-input" : undefined, coarse())}
        >
          <Show when={editingItem()}>
            {(item) => {
              const displayTitle = () => displayTitleOf(item())
              const constrainedFiction = () => isConstrainedFiction(item())
              const multiLayer = () => isMultiLayer(item())
              const gated = () => isGatedLore(item())
              const lockedToAlways = () => constrainedFiction() || item().position === "tail"
              const modeLocked = () => constrainedFiction() || multiLayer() || gated()
              const hasSections = () => item().sections.length > 0
              const canHaveSections = () => !constrainedFiction() && !multiLayer() && item().position !== "tail"
              const canSetPosition = () =>
                !constrainedFiction() && !multiLayer() && !gated() && item().mode === "always"
              const showResidency = () => {
                const cur = item()
                return (
                  !isConstrainedFiction(cur) &&
                  (cur.mode === "auto" || cur.mode === "manual" || (cur.mode === "always" && cur.sections.length > 0))
                )
              }
              const showAllowManual = () => !constrainedFiction() && item().mode === "auto"
              const showAdvanced = () => showResidency() || showAllowManual() || canSetPosition()
              const residencyOptions = (): readonly PromptResidency[] =>
                item().mode === "manual" ? ["turn", "window"] : ["window", "turn", "permanent"]
              const totalChars = () => charCountOf(item())
              const peekSummary = () => {
                const cur = item()
                if (cur.mode !== "always" && cur.hint.trim()) return cur.hint.trim()
                return firstLineOf(cur.body)
              }
              const peekMeta = () => {
                const parts: string[] = []
                if (item().position === "tail") parts.push(t("prompts.positionTail"))
                else if (item().sections.length > 0) parts.push(t("packs.sectionsCount", { n: item().sections.length }))
                if (totalChars() > 0) parts.push(t("common.chars", { n: totalChars() }))
                parts.push(modeLabel(item().mode))
                return parts.join(" · ")
              }

              return (
                <>
                  <DialogTitle class="sr-only">{displayTitle()}</DialogTitle>
                  {saveNotice()}
                  <div class="prompt-sheet-grab" aria-hidden="true" />

                  <div class="prompt-peek-wrap">
                    <div class="prompt-peek" data-disabled={item().enabled ? "false" : "true"}>
                      <span class="prompt-peek-dot" data-on={item().enabled ? "true" : "false"} aria-hidden="true" />
                      <div class="prompt-peek-main">
                        <div class="prompt-peek-top">
                          <span
                            class={{
                              "prompt-peek-title": true,
                              untitled: !item().title.trim() && item().from?.kind !== "fiction",
                            }}
                          >
                            {displayTitle()}
                          </span>
                          <Show when={activeSection()}>
                            {(sec) => (
                              <span class="prompt-peek-crumb">
                                / {sec().title.trim() || t("packs.untitledSection")}
                              </span>
                            )}
                          </Show>
                        </div>
                        <Show when={peekSummary()}>{(sum) => <span class="prompt-peek-gist">{sum()}</span>}</Show>
                      </div>
                      <span class="prompt-peek-meta mono">{peekMeta()}</span>
                    </div>
                  </div>

                  <header class="prompt-modal-head">
                    <div
                      class="prompt-mode-tabs"
                      role="group"
                      aria-label={t("invoke.mode")}
                      title={modeLocked() || lockedToAlways() ? t("prompts.modeLockHint") : undefined}
                    >
                      <For each={MODES}>
                        {(m) => (
                          <button
                            type="button"
                            class="prompt-mode-tab"
                            aria-pressed={item().mode === m ? "true" : "false"}
                            disabled={modeLocked() ? m !== item().mode : lockedToAlways() && m !== "always"}
                            onClick={() => {
                              blurField()
                              updateItem(item().id, (draft) => {
                                const prev = draft.mode
                                draft.mode = m
                                if (m !== "always") draft.narrationOnly = false
                                if (m === "manual") {
                                  draft.residency = "turn"
                                  draft.playerAccess = true
                                } else if (m === "auto") {
                                  if (prev === "manual") draft.residency = "window"
                                  if (prev !== "auto")
                                    draft.playerAccess = policy(source(), { activation: "on_demand" }).access.player
                                } else {
                                  if (draft.residency === "turn") draft.residency = "window"
                                  draft.playerAccess = false
                                }
                              })
                            }}
                          >
                            {modeLabel(m)}
                          </button>
                        )}
                      </For>
                    </div>

                    <span class="spacer" />

                    <Show when={showAdvanced()}>
                      <Popover>
                        <PopoverTrigger class="icon sm prompt-more-trigger" aria-label={t("prompts.advanced")}>
                          <More aria-hidden="true" />
                        </PopoverTrigger>
                        <PopoverContent class="prompt-pop" align="end" sideOffset={6} collisionPadding={12}>
                          <PopoverTitle class="sr-only">{t("prompts.advanced")}</PopoverTitle>

                          <Show when={showResidency()}>
                            <div class="prompt-pop-group">
                              <div class="prompt-pop-head">
                                <span class="prompt-pop-label">{t("invoke.residency")}</span>
                              </div>
                              <div class="prompt-pop-pills" role="group" aria-label={t("invoke.residency")}>
                                <For each={residencyOptions()}>
                                  {(r) => (
                                    <button
                                      type="button"
                                      class="prompt-pop-pill"
                                      aria-pressed={item().residency === r ? "true" : "false"}
                                      onClick={() =>
                                        updateItem(item().id, (draft) => {
                                          draft.residency = r
                                        })
                                      }
                                    >
                                      {residencyLabel(r)}
                                    </button>
                                  )}
                                </For>
                              </div>
                            </div>
                          </Show>

                          <Show when={showAllowManual()}>
                            <div class="prompt-pop-group">
                              <div class="prompt-pop-toggle">
                                <span class="prompt-pop-label">{t("prompts.allowManual")}</span>
                                <Switch
                                  on={item().playerAccess}
                                  label={t("prompts.allowManual")}
                                  onFlip={() =>
                                    updateItem(item().id, (draft) => {
                                      draft.playerAccess = !draft.playerAccess
                                    })
                                  }
                                />
                              </div>
                            </div>
                          </Show>

                          <Show when={source() === "card" && canSetPosition() && !hasSections()}>
                            <div class="prompt-pop-group">
                              <div class="prompt-pop-toggle">
                                <span class="prompt-pop-label">{t("prompts.narrationOnly")}</span>
                                <Switch
                                  on={!!item().narrationOnly}
                                  label={t("prompts.narrationOnly")}
                                  onFlip={() =>
                                    updateItem(item().id, (draft) => {
                                      draft.narrationOnly = !draft.narrationOnly
                                    })
                                  }
                                />
                              </div>
                            </div>
                          </Show>

                          <Show when={canSetPosition()}>
                            <div class="prompt-pop-group" data-locked={hasSections() ? "true" : "false"}>
                              <div class="prompt-pop-head">
                                <span class="prompt-pop-label">{t("prompts.positionLabel")}</span>
                                <Show when={hasSections()}>
                                  <span class="prompt-pop-hint">{t("prompts.sectionsLockHint")}</span>
                                </Show>
                              </div>
                              <div class="prompt-pop-pills" role="group" aria-label={t("prompts.positionLabel")}>
                                <button
                                  type="button"
                                  class="prompt-pop-pill"
                                  disabled={hasSections()}
                                  aria-pressed={item().position === "head" ? "true" : "false"}
                                  onClick={() =>
                                    updateItem(item().id, (draft) => {
                                      draft.position = "head"
                                    })
                                  }
                                >
                                  {t("prompts.positionHead")}
                                </button>
                                <button
                                  type="button"
                                  class="prompt-pop-pill"
                                  disabled={hasSections()}
                                  aria-pressed={item().position === "tail" ? "true" : "false"}
                                  onClick={() => {
                                    setActiveSecId(null)
                                    updateItem(item().id, (draft) => {
                                      draft.position = "tail"
                                      draft.mode = "always"
                                    })
                                  }}
                                >
                                  {t("prompts.positionTail")}
                                </button>
                              </div>
                            </div>
                          </Show>
                        </PopoverContent>
                      </Popover>
                    </Show>

                    <Show when={props.source === "pack" && item().from?.kind === "entry" && !isEmptyPrompt(item())}>
                      <ItemTransferActions
                        pack={(props as Extract<PromptsTabProps, { source: "pack" }>).pack}
                        packs={(props as Extract<PromptsTabProps, { source: "pack" }>).packs ?? []}
                        section="entries"
                        itemId={
                          item().from!.kind === "entry"
                            ? (item().from as { kind: "entry"; raw: { id: string } }).raw.id
                            : item().id
                        }
                        itemName={displayTitle()}
                        beforeTransfer={flushSave}
                        onCopied={(_, renamed) => {
                          if (props.source === "pack") props.onTransferred?.(props.pack.id, renamed)
                        }}
                        onMoved={(_, renamed) => {
                          clearTimer()
                          confirmed = version
                          submitted = undefined
                          setSaving(false)
                          setSaveError("")
                          setEditingId(null)
                          setActiveSecId(null)
                          setActiveLayerIdx(0)
                          editor.close()
                          if (props.source === "pack") props.onTransferred?.(props.pack.id, renamed)
                        }}
                      />
                    </Show>

                    <button
                      type="button"
                      class="icon sm prompt-del-btn"
                      aria-label={t("prompts.delete")}
                      onClick={() => removePrompt(item())}
                    >
                      <Trash aria-hidden="true" />
                    </button>

                    <Switch
                      on={item().enabled}
                      label={t("prompts.toggleItem", { name: displayTitle() })}
                      onFlip={() =>
                        updateItem(item().id, (draft) => {
                          draft.enabled = !draft.enabled
                        })
                      }
                    />

                    <DialogClose class="icon sm" aria-label={t("common.close")}>
                      <Close aria-hidden="true" />
                    </DialogClose>
                  </header>

                  <div class="prompt-modal-canvas" data-disabled={item().enabled ? "false" : "true"}>
                    <div class="prompt-modal-top">
                      <input
                        type="text"
                        class="prompt-title-input"
                        enterkeyhint="done"
                        placeholder={t("prompts.titlePlaceholder")}
                        aria-label={t("prompts.titleLabel")}
                        value={item().title}
                        onInput={(e) => {
                          const v = e.currentTarget.value
                          updateItem(
                            item().id,
                            (draft) => {
                              draft.title = v
                            },
                            "debounced",
                          )
                        }}
                        onBlur={flushSave}
                        onKeyDown={leaveInput}
                      />

                      <Show when={source() === "pack"}>
                        <div class="prompt-tag-field" data-empty={item().tag ? undefined : "true"}>
                          <span class="prompt-tag-label">{t("prompts.standTag")}</span>
                          <Menu
                            small
                            label={t("prompts.standTag")}
                            value={item().tag ?? "none"}
                            options={paletteOptions(item().tag)}
                            onPick={(tag) =>
                              updateItem(item().id, (draft) => {
                                draft.tag = tag === "none" ? undefined : tag
                              })
                            }
                          />
                        </div>
                      </Show>

                      <Show when={!constrainedFiction()}>
                        <div
                          class="prompt-hint-collapse"
                          data-open={item().mode !== "always" ? "true" : "false"}
                          aria-hidden={item().mode === "always" ? "true" : "false"}
                        >
                          <div class="prompt-hint-inner">
                            <textarea
                              class="prompt-hint-input"
                              rows="1"
                              tabindex={item().mode === "always" ? -1 : 0}
                              ref={autosize(() => item().hint)}
                              placeholder={t("prompts.hintPlaceholder")}
                              aria-label={t("prompts.hintLabel")}
                              value={item().hint}
                              onInput={(e) => {
                                const v = e.currentTarget.value
                                updateItem(
                                  item().id,
                                  (draft) => {
                                    draft.hint = v
                                  },
                                  "debounced",
                                )
                              }}
                              onBlur={flushSave}
                              onKeyDown={leaveArea}
                            />
                          </div>
                        </div>
                        <div
                          class="prompt-hint-collapse"
                          data-open={item().mode === "auto" ? "true" : "false"}
                          aria-hidden={item().mode === "auto" ? "false" : "true"}
                        >
                          <div class="prompt-hint-inner">
                            <input
                              type="text"
                              class="prompt-hint-input"
                              enterkeyhint="done"
                              tabindex={item().mode === "auto" ? 0 : -1}
                              placeholder={t("prompts.judgeLabel")}
                              aria-label={t("prompts.judgeLabel")}
                              value={item().judge ?? ""}
                              onInput={(e) => {
                                const v = e.currentTarget.value
                                updateItem(
                                  item().id,
                                  (draft) => {
                                    draft.judge = v
                                  },
                                  "debounced",
                                )
                              }}
                              onBlur={flushSave}
                              onKeyDown={leaveInput}
                            />
                          </div>
                        </div>
                      </Show>

                      <Show when={multiLayer()}>
                        <SegmentedControl
                          class="prompt-sec-rail"
                          aria-label={t("prompts.layersRail")}
                          value={activeSecId() ? `sec:${activeSecId()}` : `layer:${activeLayerIdx()}`}
                          onValueChange={(v) => {
                            if (!v) return
                            blurField()
                            if (v.startsWith("sec:")) {
                              setActiveSecId(v.slice(4))
                            } else if (v.startsWith("layer:")) {
                              setActiveSecId(null)
                              setActiveLayerIdx(Number(v.slice(6)))
                            }
                          }}
                        >
                          <For each={item().layers} keyed={false}>
                            {(_, idx) => (
                              <SegmentedControlItem class="prompt-sec-tab" value={`layer:${idx}`}>
                                {t("prompts.layerN", { n: idx + 1 })}
                              </SegmentedControlItem>
                            )}
                          </For>
                          <For each={item().sections} keyed={(s) => s.id}>
                            {(sec) => (
                              <SegmentedControlItem
                                class={{ "prompt-sec-tab": true, untitled: !sec().title.trim() }}
                                value={`sec:${sec().id}`}
                              >
                                {sec().title.trim() || t("packs.untitledSection")}
                              </SegmentedControlItem>
                            )}
                          </For>
                        </SegmentedControl>
                      </Show>

                      <Show when={canHaveSections()}>
                        <div class="prompt-sec-rail" role="group" aria-label={t("prompts.sectionsRail")}>
                          <Show when={hasSections()}>
                            <button
                              type="button"
                              class="prompt-sec-tab"
                              aria-pressed={activeSecId() === null ? "true" : "false"}
                              onClick={() => (blurField(), setActiveSecId(null))}
                            >
                              {t("prompts.overviewTab")}
                            </button>
                            <For each={item().sections} keyed={(s) => s.id}>
                              {(sec) => (
                                <button
                                  type="button"
                                  class={{ "prompt-sec-tab": true, untitled: !sec().title.trim() }}
                                  aria-pressed={activeSecId() === sec().id ? "true" : "false"}
                                  onClick={() => (blurField(), setActiveSecId(sec().id))}
                                >
                                  {sec().title.trim() || t("packs.untitledSection")}
                                </button>
                              )}
                            </For>
                          </Show>

                          <button
                            type="button"
                            class="prompt-sec-add"
                            disabled={item().sections.length >= MAX_ENTRY_SECTIONS}
                            title={
                              item().sections.length >= MAX_ENTRY_SECTIONS
                                ? t("prompts.sectionsLimit", { n: MAX_ENTRY_SECTIONS })
                                : undefined
                            }
                            onClick={() => addSection(item().id)}
                          >
                            <Plus aria-hidden="true" />
                            <span>{t("packs.addSection")}</span>
                          </button>

                          <Show when={hasSections()}>
                            <span class="prompt-sec-quota mono">
                              {item().sections.length}/{MAX_ENTRY_SECTIONS}
                            </span>
                          </Show>
                        </div>
                      </Show>
                    </div>

                    <div class="prompt-editor-stage">
                      <Show
                        when={activeSection()}
                        fallback={
                          <textarea
                            class="prompt-editor-textarea scroller"
                            placeholder={
                              hasSections() ? t("prompts.overviewPlaceholder") : t("prompts.bodyPlaceholder")
                            }
                            aria-label={t("prompts.bodyLabel")}
                            value={multiLayer() ? (item().layers![activeLayerIdx()] ?? "") : item().body}
                            onInput={(e) => {
                              const v = e.currentTarget.value
                              if (multiLayer() && !v.trim()) return
                              const idx = activeLayerIdx()
                              updateItem(
                                item().id,
                                (draft) => {
                                  if (draft.layers && draft.layers.length > 1) {
                                    draft.layers[idx] = v
                                    if (idx === 0) draft.body = v
                                  } else {
                                    draft.body = v
                                  }
                                },
                                "debounced",
                              )
                            }}
                            onBlur={(e) => {
                              if (multiLayer() && !e.currentTarget.value.trim())
                                e.currentTarget.value = item().layers![activeLayerIdx()]
                              flushSave()
                            }}
                            onKeyDown={leaveArea}
                          />
                        }
                      >
                        {(sec) => (
                          <>
                            <div class="prompt-sec-editor-bar">
                              <input
                                type="text"
                                class="prompt-sec-title-input"
                                enterkeyhint="done"
                                placeholder={t("packs.sectionTitle")}
                                aria-label={t("packs.sectionTitle")}
                                value={sec().title}
                                ref={(el) => (secTitleInput = el)}
                                onInput={(e) => {
                                  const v = e.currentTarget.value
                                  updateItem(
                                    item().id,
                                    (draft) => {
                                      const target = draft.sections.find((s) => s.id === sec().id)
                                      if (target) target.title = v
                                    },
                                    "debounced",
                                  )
                                }}
                                onBlur={flushSave}
                                onKeyDown={leaveInput}
                              />
                              <Show when={sec().body.trim().length > 0}>
                                <span class="prompt-modal-chars mono">
                                  {t("common.chars", { n: sec().body.trim().length })}
                                </span>
                              </Show>
                              <button
                                type="button"
                                class="icon sm prompt-del-btn"
                                aria-label={t("packs.deleteSection")}
                                onClick={() => removeSection(item().id, sec())}
                              >
                                <Trash aria-hidden="true" />
                              </button>
                            </div>
                            <textarea
                              class="prompt-editor-textarea scroller"
                              placeholder={t("packs.sectionBody")}
                              aria-label={t("packs.sectionBody")}
                              value={sec().body}
                              onInput={(e) => {
                                const v = e.currentTarget.value
                                updateItem(
                                  item().id,
                                  (draft) => {
                                    const target = draft.sections.find((s) => s.id === sec().id)
                                    if (target) target.body = v
                                  },
                                  "debounced",
                                )
                              }}
                              onBlur={flushSave}
                              onKeyDown={leaveArea}
                            />
                          </>
                        )}
                      </Show>
                    </div>
                  </div>
                </>
              )
            }}
          </Show>
        </DialogContent>
      </Dialog>
    </section>
  )
}
