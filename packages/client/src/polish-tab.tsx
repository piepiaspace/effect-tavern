import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import {
  defaultTag,
  isValidPattern,
  POLISH_TAGS,
  scanPreview,
  type Entry,
  type PolishConfig,
  type PolishJudge,
  type PolishScope,
  type PolishTag,
} from "@effect-tavern/runtime/src/polish.ts"
import { Button } from "@ui-sdk/solid/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Input } from "@ui-sdk/solid/input"
import { MenuCheckboxItem, MenuItemIndicator } from "@ui-sdk/solid/menu"
import { Textarea } from "@ui-sdk/solid/textarea"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { blurField, dialogHandle, Menu, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Caret, Check, Close, Clue, Plus } from "./icons.tsx"
import type { Save } from "./layer-tabs.tsx"
import { cleanJudge, cleanLex, cleanPolish, formatMax, parseMax } from "./lexicon.ts"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"

type PolishFilter = "all" | "ban" | "capped" | "semantic"
const FILTERS: readonly PolishFilter[] = ["all", "ban", "capped", "semantic"]

type RuleKind = "lexicon" | "judge"

interface LexSnapshot {
  label: string
  pattern: string
  tag: PolishTag
  max: string
  enabled: boolean
}

const tagLabel = (tag: PolishTag): string => {
  switch (tag) {
    case "cliche":
      return t("polish.tagCliche")
    case "filler":
      return t("polish.tagFiller")
    case "density":
      return t("polish.tagDensity")
    case "tone":
      return t("polish.tagTone")
  }
}

interface JudgeSnapshot {
  label: string
  judge: string
  scope: PolishScope
  enabled: boolean
}

type EditorState =
  | ({
      kind: "lexicon"
      isNew: boolean
      id: string
      initial?: LexSnapshot
    } & LexSnapshot)
  | ({
      kind: "judge"
      isNew: boolean
      id: string
      initial?: JudgeSnapshot
    } & JudgeSnapshot)

const isCapped = (e: Entry) => defaultTag(e) === "density"

export const PolishTab = (props: {
  pack: Layer
  packs?: readonly Layer[]
  onSave: Save
  onTransferred?: (id: string, renamed: readonly RenamedItem[]) => void
}) => {
  // Equality-checked memo: same-ID pack updates after an async save must NOT wipe an open draft or notice.
  const packId = createMemo(() => props.pack.id)
  const lex = (): readonly Entry[] => props.pack.lexicon ?? []
  const polish = (): PolishConfig | undefined => props.pack.polish
  const judges = (): readonly PolishJudge[] => polish()?.judges ?? []

  const [filter, setFilter] = createSignal<PolishFilter>("all")
  const [query, setQuery] = createSignal("")
  const [notice, setNotice] = createSignal<{ text: string; error?: boolean } | null>(null)
  const [editing, setEditing] = createSignal<EditorState | null>(null)
  const [formError, setFormError] = createSignal<string | null>(null)
  const [saving, setSaving] = createSignal(false)
  const [testOpen, setTestOpen] = createSignal(false)
  const [testSample, setTestSample] = createSignal("")
  const dlg = dialogHandle()

  let editorEpoch = 0
  // Reset transient state and close the modal only when switching to a genuinely different pack.
  let prevPackId: string | undefined
  createEffect(packId, (id) => {
    if (prevPackId === undefined) {
      prevPackId = id
      return
    }
    if (id === prevPackId) return
    prevPackId = id
    editorEpoch++
    dlg.close()
    setEditing(null)
    setFormError(null)
    setNotice(null)
    setSaving(false)
    setTestOpen(false)
    setTestSample("")
  })

  let labelInput: HTMLInputElement | undefined
  let patternInput: HTMLInputElement | undefined
  let maxInput: HTMLInputElement | undefined
  let testBackdrop: HTMLDivElement | undefined
  let judgeLabelInput: HTMLInputElement | undefined
  let judgeCriteriaInput: HTMLTextAreaElement | undefined

  const setLex = (edit: (entries: readonly Entry[]) => readonly Entry[]) =>
    props.onSave((p) => {
      const next = edit(p.lexicon ?? [])
      const { lexicon: _, ...rest } = p
      return next.length ? { ...rest, lexicon: [...next] } : rest
    })

  const setPolish = (edit: (cur: PolishConfig | undefined) => PolishConfig | undefined) =>
    props.onSave((p) => {
      const next = cleanPolish(edit(p.polish))
      const { polish: _, ...rest } = p
      return next ? { ...rest, polish: next } : rest
    })

  const openNew = () => {
    editorEpoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    setTestOpen(false)
    setTestSample("")
    if (filter() === "semantic") {
      setEditing({
        kind: "judge",
        isNew: true,
        id: newId("judge"),
        label: "",
        judge: "",
        scope: "tail",
        enabled: true,
      })
    } else {
      const density = filter() === "capped"
      setEditing({
        kind: "lexicon",
        isNew: true,
        id: newId("lex"),
        label: "",
        pattern: "",
        tag: density ? "density" : "cliche",
        max: density ? "2" : "",
        enabled: true,
      })
    }
    void dlg.open()
    requestAnimationFrame(() => (filter() === "semantic" ? judgeLabelInput : labelInput)?.focus())
  }

  const openLexicon = (entry: Entry) => {
    editorEpoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    setTestOpen(false)
    setTestSample("")
    const tag = defaultTag(entry)
    const snap: LexSnapshot = {
      label: entry.label ?? "",
      pattern: entry.pattern,
      tag,
      max: tag === "density" ? formatMax(entry.max) || "2" : "",
      enabled: entry.enabled !== false,
    }
    setEditing({ kind: "lexicon", isNew: false, id: entry.id, initial: snap, ...snap })
    void dlg.open()
  }

  const openJudge = (item: PolishJudge) => {
    editorEpoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    const snap: JudgeSnapshot = {
      label: item.label,
      judge: item.judge,
      scope: item.scope ?? "paragraph",
      enabled: item.enabled !== false,
    }
    setEditing({ kind: "judge", isNew: false, id: item.id, initial: snap, ...snap })
    void dlg.open()
  }

  const switchNewKind = (kind: RuleKind) => {
    const cur = editing()
    if (!cur || !cur.isNew || cur.kind === kind) return
    setFormError(null)
    if (kind === "judge") {
      setEditing({
        kind: "judge",
        isNew: true,
        id: newId("judge"),
        label: "",
        judge: "",
        scope: "tail",
        enabled: true,
      })
      requestAnimationFrame(() => judgeLabelInput?.focus())
    } else {
      setEditing({
        kind: "lexicon",
        isNew: true,
        id: newId("lex"),
        label: "",
        pattern: "",
        tag: "cliche",
        max: "",
        enabled: true,
      })
      requestAnimationFrame(() => labelInput?.focus())
    }
  }

  const persistEditor = async (): Promise<boolean> => {
    const cur = editing()
    if (!cur || saving()) return false
    const epoch = editorEpoch
    setFormError(null)
    if (cur.kind === "lexicon") {
      const pattern = cur.pattern.trim()
      if (!pattern) {
        setFormError(t("polish.patternRequired"))
        patternInput?.focus()
        return false
      }
      if (!isValidPattern(pattern)) {
        setFormError(t("polish.invalidPattern"))
        patternInput?.focus()
        return false
      }
      const patternChanged = cur.isNew || !cur.initial || pattern !== cur.initial.pattern.trim()
      if (patternChanged && lex().some((e) => e.id !== cur.id && e.pattern.trim() === pattern)) {
        setFormError(t("polish.duplicatePattern"))
        patternInput?.focus()
        return false
      }
      let parsedMax: number | undefined
      if (cur.tag === "density") {
        parsedMax = parseMax(cur.max)
        if (parsedMax === undefined) {
          setFormError(t("polish.invalidMax"))
          maxInput?.focus()
          return false
        }
      }
      setSaving(true)
      try {
        if (cur.isNew) {
          const entry = cleanLex({
            id: cur.id,
            ...(cur.label.trim() ? { label: cur.label.trim() } : {}),
            pattern,
            tag: cur.tag,
            ...(parsedMax !== undefined ? { max: parsedMax } : {}),
            ...(cur.enabled ? {} : { enabled: false }),
          })
          await setLex((entries) => [entry, ...entries])
          if (epoch === editorEpoch) {
            if (
              (filter() === "capped" && !isCapped(entry)) ||
              (filter() === "ban" && isCapped(entry)) ||
              filter() === "semantic"
            )
              setFilter("all")
            if (query().trim()) setQuery("")
          }
        } else {
          // Field-level diff merge onto latest committed row so rapid sequential saves never clobber earlier edits.
          const init = cur.initial
          await setLex((entries) =>
            entries.map((e) => {
              if (e.id !== cur.id) return e
              const nextLabel =
                !init || cur.label.trim() !== init.label.trim() ? cur.label.trim() || undefined : e.label
              const nextPattern = !init || pattern !== init.pattern.trim() ? pattern : e.pattern
              const nextTag = !init || cur.tag !== init.tag ? cur.tag : defaultTag(e)
              const nextMax = nextTag === "density" ? parsedMax : undefined
              const nextEnabled = !init || cur.enabled !== init.enabled ? (cur.enabled ? undefined : false) : e.enabled
              return cleanLex({
                id: e.id,
                ...(nextLabel !== undefined ? { label: nextLabel } : {}),
                pattern: nextPattern,
                tag: nextTag,
                ...(nextMax !== undefined ? { max: nextMax } : {}),
                ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
              })
            }),
          )
          if (epoch === editorEpoch) {
            const snap: LexSnapshot = {
              label: cur.label,
              pattern: cur.pattern,
              tag: cur.tag,
              max: cur.tag === "density" ? cur.max : "",
              enabled: cur.enabled,
            }
            setEditing((prev) =>
              prev && prev.kind === "lexicon" && prev.id === cur.id ? { ...prev, initial: snap } : prev,
            )
          }
        }
        return true
      } catch {
        if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
        return false
      } finally {
        if (epoch === editorEpoch) setSaving(false)
      }
    } else {
      const label = cur.label.trim()
      const judge = cur.judge.trim()
      if (!label) {
        setFormError(t("polish.judgeLabelRequired"))
        judgeLabelInput?.focus()
        return false
      }
      if (!judge) {
        setFormError(t("polish.judgeCriteriaRequired"))
        judgeCriteriaInput?.focus()
        return false
      }
      setSaving(true)
      try {
        if (cur.isNew) {
          const item = cleanJudge({
            id: cur.id,
            label,
            judge,
            scope: cur.scope,
            ...(cur.enabled ? {} : { enabled: false }),
          })
          await setPolish((p) => ({ ...p, judges: [...(p?.judges ?? []), item] }))
          if (epoch === editorEpoch) {
            if (filter() === "ban" || filter() === "capped") setFilter("all")
            if (query().trim()) setQuery("")
          }
        } else {
          const init = cur.initial
          await setPolish((p) => ({
            ...p,
            judges: (p?.judges ?? []).map((j) => {
              if (j.id !== cur.id) return j
              const nextLabel = !init || label !== init.label.trim() ? label : j.label
              const nextJudge = !init || judge !== init.judge.trim() ? judge : j.judge
              const nextScope = !init || cur.scope !== init.scope ? cur.scope : j.scope
              const nextEnabled = !init || cur.enabled !== init.enabled ? (cur.enabled ? undefined : false) : j.enabled
              return cleanJudge({
                id: j.id,
                label: nextLabel,
                judge: nextJudge,
                ...(nextScope !== undefined ? { scope: nextScope } : {}),
                ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
              })
            }),
          }))
          if (epoch === editorEpoch) {
            const snap: JudgeSnapshot = {
              label: cur.label,
              judge: cur.judge,
              scope: cur.scope,
              enabled: cur.enabled,
            }
            setEditing((prev) =>
              prev && prev.kind === "judge" && prev.id === cur.id ? { ...prev, initial: snap } : prev,
            )
          }
        }
        return true
      } catch {
        if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
        return false
      } finally {
        if (epoch === editorEpoch) setSaving(false)
      }
    }
  }

  const saveEditor = async () => {
    const epoch = editorEpoch
    if ((await persistEditor()) && epoch === editorEpoch) dlg.close()
  }

  const removeEditing = async () => {
    const cur = editing()
    if (!cur || cur.isNew || saving()) return
    const epoch = editorEpoch
    setFormError(null)
    setSaving(true)
    try {
      if (cur.kind === "lexicon") {
        await setLex((entries) => entries.filter((e) => e.id !== cur.id))
      } else {
        await setPolish((p) => ({
          ...p,
          judges: (p?.judges ?? []).filter((j) => j.id !== cur.id),
        }))
      }
      if (epoch === editorEpoch) dlg.close()
    } catch {
      if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
    } finally {
      if (epoch === editorEpoch) setSaving(false)
    }
  }

  const counts = createMemo(
    () => {
      let ban = 0
      let capped = 0
      for (const e of lex()) {
        if (isCapped(e)) capped++
        else ban++
      }
      const semantic = judges().length
      return { all: ban + capped + semantic, ban, capped, semantic }
    },
    {
      equals: (a, b) => a.all === b.all && a.ban === b.ban && a.capped === b.capped && a.semantic === b.semantic,
    },
  )

  const shownJudges = createMemo(
    () => {
      const f = filter()
      if (f === "ban" || f === "capped") return []
      const needle = query().trim().toLowerCase()
      if (!needle) return judges()
      return judges().filter((j) => j.label.toLowerCase().includes(needle) || j.judge.toLowerCase().includes(needle))
    },
    {
      equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
    },
  )

  const shownLex = createMemo(
    () => {
      const f = filter()
      if (f === "semantic") return []
      const needle = query().trim().toLowerCase()
      return lex().filter((e) => {
        if (f === "ban" && isCapped(e)) return false
        if (f === "capped" && !isCapped(e)) return false
        if (!needle) return true
        return (
          (e.label ?? "").toLowerCase().includes(needle) ||
          e.pattern.toLowerCase().includes(needle) ||
          tagLabel(defaultTag(e)).toLowerCase().includes(needle) ||
          defaultTag(e).includes(needle)
        )
      })
    },
    {
      equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
    },
  )

  const testSegments = createMemo(
    () => {
      const cur = editing()
      const sample = testSample()
      if (!cur || cur.kind !== "lexicon" || !sample) return []
      const pat = cur.pattern.trim()
      if (!pat) return [{ text: sample, hit: false }]
      const max = cur.tag === "density" ? parseMax(cur.max) : undefined
      return scanPreview(sample, {
        pattern: pat,
        tag: cur.tag,
        ...(max !== undefined ? { max } : {}),
      })
    },
    {
      equals: (a, b) => a.length === b.length && a.every((x, i) => x.text === b[i].text && x.hit === b[i].hit),
    },
  )

  const totalShown = () => shownJudges().length + shownLex().length
  const hasAny = () => lex().length > 0 || judges().length > 0

  const filterLabel = (f: PolishFilter) =>
    f === "all"
      ? t("polish.filterAll")
      : f === "ban"
        ? t("polish.filterBan")
        : f === "capped"
          ? t("polish.filterCapped")
          : t("polish.filterSemantic")

  const kindOptions = (): readonly Option<RuleKind>[] => [
    { value: "lexicon", label: t("polish.kindLexicon") },
    { value: "judge", label: t("polish.kindJudge") },
  ]

  const scopeOptions = (): readonly Option<PolishScope>[] => [
    { value: "tail", label: t("polish.scopeTail") },
    { value: "paragraph", label: t("polish.scopeParagraph") },
  ]

  const modalTitle = () => {
    const cur = editing()
    if (!cur) return ""
    if (cur.isNew) return t("polish.newRule")
    return cur.kind === "lexicon" ? t("polish.editLexicon") : t("polish.editJudge")
  }

  return (
    <section class="wpanel polish-panel" role="tabpanel" aria-label={t("packs.lexicon")}>
      <search class="polish-toolbar">
        <div class="polish-toolbar-in">
          <div class="polish-filters" role="group" aria-label={t("polish.filterLabel")}>
            <For each={FILTERS}>
              {(f) => (
                <Button
                  class="polish-filter-btn"
                  aria-label={filterLabel(f)}
                  aria-pressed={filter() === f ? "true" : "false"}
                  onClick={() => (blurField(), setFilter(f))}
                >
                  <span>{filterLabel(f)}</span>
                  <span class="polish-filter-count mono">{counts()[f]}</span>
                </Button>
              )}
            </For>
          </div>

          <label class="polish-search">
            <Clue aria-hidden="true" />
            <Input
              type="search"
              enterkeyhint="search"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder={t("writing.searchEntries")}
              aria-label={t("writing.searchLexicon")}
              value={query()}
              onValueChange={(v) => setQuery(v)}
              onKeyDown={(e) => {
                if (e.isComposing || e.keyCode === 229) return
                if (e.key !== "Escape") return
                e.preventDefault()
                setQuery("")
                e.currentTarget.blur()
              }}
            />
            <Show when={query().length > 0}>
              <Button
                class="icon sm polish-search-clear"
                aria-label={t("prompts.clearSearch")}
                onClick={() => setQuery("")}
              >
                <Close aria-hidden="true" />
              </Button>
            </Show>
          </label>

          <div class="polish-toolbar-actions">
            <Button class="btn polish-add-btn" onClick={openNew}>
              <Plus aria-hidden="true" />
              <span>{t("polish.add")}</span>
            </Button>
            <TabTransferMenu
              pack={props.pack}
              sections={["lexicon", "judges"]}
              canExport={hasAny()}
              fileTag="polish"
              extra={
                <MenuCheckboxItem
                  class="item"
                  value="echo"
                  checked={polish()?.echo !== false}
                  onCheckedChange={(checked) => {
                    blurField()
                    void setPolish((p) => ({ ...p, echo: checked }))
                  }}
                >
                  <span class="name">
                    <span class="text">{t("polish.echo")}</span>
                  </span>
                  <MenuItemIndicator keepMounted class="tick" aria-hidden="true">
                    <Check />
                  </MenuItemIndicator>
                </MenuCheckboxItem>
              }
              onImported={(id, renamed) => props.onTransferred?.(id, renamed)}
              onNotice={(n) => setNotice(n)}
            />
          </div>
        </div>
      </search>

      <div class="polish-body scroller">
        <div class="polish-body-in">
          <Show when={notice()}>
            {(n) => (
              <p
                class={{ tag: true, warn: n().error, wrap: !n().error, "polish-notice": true }}
                role={n().error ? "alert" : "status"}
              >
                {n().text}
              </p>
            )}
          </Show>

          <Show
            when={hasAny()}
            fallback={
              <div class="polish-empty">
                <p>{t("writing.lexiconEmpty")}</p>
              </div>
            }
          >
            <Show when={totalShown() > 0} fallback={<p class="polish-no-match">{t("writing.noLexiconMatch")}</p>}>
              <Show when={shownJudges().length > 0}>
                <div class="polish-section">
                  <Show when={filter() === "all" && shownLex().length > 0}>
                    <div class="polish-section-head">
                      <span>{t("polish.judges")}</span>
                      <span class="mono">{shownJudges().length}</span>
                    </div>
                  </Show>
                  <div class="polish-list">
                    <For each={shownJudges()} keyed={(j) => j.id}>
                      {(j) => {
                        const off = () => j().enabled === false
                        const scope = () => (j().scope === "tail" ? t("polish.scopeTail") : t("polish.scopeParagraph"))
                        return (
                          <Button
                            class="polish-row"
                            aria-label={j().label || t("polish.judgeLabel")}
                            data-off={off() ? "true" : undefined}
                            data-pack-item={j().id}
                            onClick={() => openJudge(j())}
                          >
                            <span class="polish-row-primary">{j().label || t("polish.judgeLabel")}</span>
                            <span class="polish-row-note">{j().judge}</span>
                            <span class="polish-row-meta">
                              <span class="polish-meta-tag">{scope()}</span>
                            </span>
                          </Button>
                        )
                      }}
                    </For>
                  </div>
                </div>
              </Show>

              <Show when={shownLex().length > 0}>
                <div class="polish-section">
                  <Show when={filter() === "all" && shownJudges().length > 0}>
                    <div class="polish-section-head">
                      <span>{t("polish.kindLexicon")}</span>
                      <span class="mono">{shownLex().length}</span>
                    </div>
                  </Show>
                  <div class="polish-lex-grid">
                    <For each={shownLex()} keyed={(x) => x.id}>
                      {(x) => {
                        const off = () => x().enabled === false
                        const capped = () => isCapped(x())
                        const label = () => x().label?.trim() || ""
                        const title = () => label() || x().pattern
                        const accessibleTitle = () =>
                          label() && lex().filter((e) => (e.label?.trim() || "") === label()).length > 1
                            ? `${label()} (${x().pattern})`
                            : title()
                        return (
                          <Button
                            class="polish-row polish-lex-row"
                            aria-label={accessibleTitle()}
                            data-off={off() ? "true" : undefined}
                            data-pack-item={x().id}
                            onClick={() => openLexicon(x())}
                          >
                            <span class={{ "polish-row-primary": true, mono: !label() }}>{title()}</span>
                            <span class="polish-row-meta">
                              <span class="polish-row-note">{tagLabel(defaultTag(x()))}</span>
                              <Show when={capped()}>
                                <span class="polish-meta-tag mono">
                                  {formatMax(x().max)}
                                  {t("polish.maxUnit")}
                                </span>
                              </Show>
                            </span>
                          </Button>
                        )
                      }}
                    </For>
                  </div>
                </div>
              </Show>
            </Show>
          </Show>
        </div>
      </div>

      <Modal
        title={modalTitle()}
        narrow
        controller={dlg}
        onClose={() => {
          editorEpoch++
          setEditing(null)
          setFormError(null)
          setSaving(false)
        }}
        extra={
          <Show when={editing()}>
            {(cur) => {
              const itemName = () => {
                const c = cur()
                return c.kind === "lexicon" ? c.label.trim() || c.pattern : c.label
              }
              return (
                <>
                  <Show when={!cur().isNew}>
                    <ItemTransferActions
                      pack={props.pack}
                      packs={props.packs ?? []}
                      section={cur().kind === "lexicon" ? "lexicon" : "judges"}
                      itemId={cur().id}
                      itemName={itemName()}
                      beforeTransfer={persistEditor}
                      onCopied={(_, renamed) => props.onTransferred?.(props.pack.id, renamed)}
                      onMoved={(_, renamed) => {
                        editorEpoch++
                        dlg.close()
                        props.onTransferred?.(props.pack.id, renamed)
                      }}
                      onError={(msg) => setFormError(msg)}
                    />
                  </Show>
                  <Switch
                    label={t("polish.enabled")}
                    on={cur().enabled}
                    onFlip={() => setEditing((prev) => (prev ? { ...prev, enabled: !prev.enabled } : prev))}
                  />
                </>
              )
            }}
          </Show>
        }
      >
        <Show when={editing()}>
          {(cur) => (
            <form
              class="polish-modal-form"
              novalidate
              onSubmit={(e) => {
                e.preventDefault()
                void saveEditor()
              }}
            >
              <div class="modal-body">
                <Show when={cur().isNew}>
                  <div class="mfield">
                    <span>{t("polish.ruleType")}</span>
                    <Segment
                      label={t("polish.ruleType")}
                      value={cur().kind}
                      options={kindOptions()}
                      onPick={(v) => switchNewKind(v)}
                    />
                  </div>
                </Show>

                <Show
                  when={cur().kind === "lexicon" ? (cur() as Extract<EditorState, { kind: "lexicon" }>) : undefined}
                >
                  {(lexCur) => {
                    const patch = (p: Partial<Extract<EditorState, { kind: "lexicon" }>>) => {
                      setFormError(null)
                      setEditing((prev) => (prev && prev.kind === "lexicon" ? { ...prev, ...p } : prev))
                    }
                    return (
                      <>
                        <div class="mfield">
                          <label for="polish-label">{t("polish.ruleLabel")}</label>
                          <Input
                            id="polish-label"
                            ref={(el) => (labelInput = el)}
                            class="field"
                            type="text"
                            enterkeyhint="next"
                            value={lexCur().label}
                            onValueChange={(v) => patch({ label: v })}
                          />
                        </div>

                        <div class="mfield">
                          <label for="polish-pattern">{t("writing.pattern")}</label>
                          <Input
                            id="polish-pattern"
                            ref={(el) => (patternInput = el)}
                            class="field mono"
                            type="text"
                            required
                            autocapitalize="none"
                            autocorrect="off"
                            spellcheck="false"
                            enterkeyhint="done"
                            value={lexCur().pattern}
                            onValueChange={(v) => patch({ pattern: v })}
                          />
                        </div>

                        <div class="mfield">
                          <span>{t("polish.tagLabel")}</span>
                          <Menu
                            label={t("polish.tagLabel")}
                            value={lexCur().tag}
                            options={POLISH_TAGS.map((value): Option<PolishTag> => ({
                              value,
                              label: tagLabel(value),
                            }))}
                            onPick={(tag) =>
                              patch({
                                tag,
                                ...(tag === "density" && !lexCur().max.trim() ? { max: "2" } : {}),
                              })
                            }
                          />
                        </div>

                        <Show when={lexCur().tag === "density"}>
                          <div class="mfield">
                            <label for="polish-max">{t("polish.maxLabel")}</label>
                            <div class="polish-max-field">
                              <Input
                                id="polish-max"
                                ref={(el) => (maxInput = el)}
                                class="field mono"
                                type="text"
                                inputmode="decimal"
                                enterkeyhint="done"
                                placeholder="2"
                                value={lexCur().max}
                                onValueChange={(v) => patch({ max: v })}
                              />
                              <span class="polish-max-suffix">{t("polish.maxUnit")}</span>
                            </div>
                          </div>
                        </Show>

                        <Collapsible open={testOpen()} onOpenChange={setTestOpen} class="polish-test">
                          <CollapsibleTrigger class="polish-test-trigger">
                            <Caret class="polish-test-caret" aria-hidden="true" />
                            <span>{t("polish.testMatch")}</span>
                          </CollapsibleTrigger>
                          <CollapsiblePanel class="polish-test-panel">
                            <div class="polish-test-editor">
                              <div class="polish-test-backdrop" aria-hidden="true" ref={(el) => (testBackdrop = el)}>
                                <For each={testSegments()}>
                                  {(s) => (s.hit ? <mark class="polish-test-mark">{s.text}</mark> : s.text)}
                                </For>
                                {testSample().endsWith("\n") ? "\u200b" : ""}
                              </div>
                              <Textarea
                                class="polish-test-input"
                                aria-label={t("polish.testSample")}
                                rows={3}
                                maxlength={4000}
                                value={testSample()}
                                onValueChange={setTestSample}
                                onScroll={(e) => {
                                  if (testBackdrop) testBackdrop.scrollTop = e.currentTarget.scrollTop
                                }}
                              />
                            </div>
                          </CollapsiblePanel>
                        </Collapsible>
                      </>
                    )
                  }}
                </Show>

                <Show when={cur().kind === "judge" ? (cur() as Extract<EditorState, { kind: "judge" }>) : undefined}>
                  {(jCur) => {
                    const patch = (p: Partial<Extract<EditorState, { kind: "judge" }>>) => {
                      setFormError(null)
                      setEditing((prev) => (prev && prev.kind === "judge" ? { ...prev, ...p } : prev))
                    }
                    return (
                      <>
                        <div class="mfield">
                          <label for="polish-judge-label">{t("polish.judgeLabel")}</label>
                          <Input
                            id="polish-judge-label"
                            ref={(el) => (judgeLabelInput = el)}
                            class="field"
                            type="text"
                            required
                            enterkeyhint="next"
                            placeholder={t("polish.judgeLabelPlaceholder")}
                            value={jCur().label}
                            onValueChange={(v) => patch({ label: v })}
                          />
                        </div>

                        <div class="mfield">
                          <span>{t("polish.judgeScope")}</span>
                          <Segment
                            label={t("polish.judgeScope")}
                            value={jCur().scope}
                            options={scopeOptions()}
                            onPick={(v) => patch({ scope: v })}
                          />
                        </div>

                        <div class="mfield">
                          <label for="polish-judge-criteria">{t("polish.judgeCriteria")}</label>
                          <div class="field-well polish-judge-well">
                            <Textarea
                              id="polish-judge-criteria"
                              rows={3}
                              required
                              placeholder={t("polish.judgeCriteriaPlaceholder")}
                              value={jCur().judge}
                              ref={(el) => {
                                judgeCriteriaInput = el
                                autosize(() => jCur().judge)(el)
                              }}
                              onValueChange={(v) => patch({ judge: v })}
                            />
                          </div>
                        </div>
                      </>
                    )
                  }}
                </Show>

                <Show when={formError()}>
                  {(msg) => (
                    <p class="tag warn polish-form-error" role="alert">
                      {msg()}
                    </p>
                  )}
                </Show>
              </div>

              <div class="modal-foot">
                <Show when={!cur().isNew}>
                  <Button class="btn sm ghost danger" disabled={saving()} onClick={() => void removeEditing()}>
                    {t("common.delete")}
                  </Button>
                </Show>
                <span class="spacer" />
                <Button class="btn sm ghost" disabled={saving()} onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </Button>
                <Button type="submit" class="btn sm primary" disabled={saving()}>
                  {t("common.save")}
                </Button>
              </div>
            </form>
          )}
        </Show>
      </Modal>
    </section>
  )
}
