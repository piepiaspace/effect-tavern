import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { Entry, PolishConfig, PolishJudge, PolishScope } from "@effect-tavern/runtime/src/polish.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/solid/menu"
import { Textarea } from "@ui-sdk/solid/textarea"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { blurField, dialogHandle, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Check, Close, Clue, Export, Import, More, Plus } from "./icons.tsx"
import type { Save } from "./layer-tabs.tsx"
import {
  cleanJudge,
  cleanLex,
  cleanPolish,
  FILE,
  formatMax,
  mergeLexicon,
  parseLexicon,
  parseMax,
  serializeLexicon,
} from "./lexicon.ts"
import { saveFile } from "./wire.ts"

type PolishFilter = "all" | "ban" | "capped" | "semantic"
const FILTERS: readonly PolishFilter[] = ["all", "ban", "capped", "semantic"]

type RuleKind = "lexicon" | "judge"
type CapMode = "ban" | "cap"

interface LexSnapshot {
  pattern: string
  hint: string
  capMode: CapMode
  max: string
  enabled: boolean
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

const isCapped = (e: Entry) => e.max !== undefined && e.max > 0

export const PolishTab = (props: { pack: Layer; onSave: Save }) => {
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
  })

  let file!: HTMLInputElement
  let patternInput: HTMLInputElement | undefined
  let maxInput: HTMLInputElement | undefined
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
      const capMode: CapMode = filter() === "capped" ? "cap" : "ban"
      setEditing({
        kind: "lexicon",
        isNew: true,
        id: newId("lex"),
        pattern: "",
        hint: "",
        capMode,
        max: capMode === "cap" ? "2" : "",
        enabled: true,
      })
    }
    void dlg.open()
    requestAnimationFrame(() => (filter() === "semantic" ? judgeLabelInput : patternInput)?.focus())
  }

  const openLexicon = (entry: Entry) => {
    editorEpoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    const capped = isCapped(entry)
    const snap: LexSnapshot = {
      pattern: entry.pattern,
      hint: entry.hint ?? "",
      capMode: capped ? "cap" : "ban",
      max: capped ? formatMax(entry.max) : "",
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
        pattern: "",
        hint: "",
        capMode: "ban",
        max: "",
        enabled: true,
      })
      requestAnimationFrame(() => patternInput?.focus())
    }
  }

  const saveEditor = async () => {
    const cur = editing()
    if (!cur || saving()) return
    const epoch = editorEpoch
    setFormError(null)
    if (cur.kind === "lexicon") {
      const pattern = cur.pattern.trim()
      if (!pattern) {
        setFormError(t("polish.patternRequired"))
        patternInput?.focus()
        return
      }
      const patternChanged = cur.isNew || !cur.initial || pattern !== cur.initial.pattern.trim()
      if (patternChanged && lex().some((e) => e.id !== cur.id && e.pattern.trim() === pattern)) {
        setFormError(t("polish.duplicatePattern"))
        patternInput?.focus()
        return
      }
      let parsedMax: number | undefined
      if (cur.capMode === "cap") {
        parsedMax = parseMax(cur.max)
        if (parsedMax === undefined) {
          setFormError(t("polish.invalidMax"))
          maxInput?.focus()
          return
        }
      }
      setSaving(true)
      try {
        if (cur.isNew) {
          const entry = cleanLex({
            id: cur.id,
            pattern,
            hint: cur.hint,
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
              const nextPattern = !init || pattern !== init.pattern.trim() ? pattern : e.pattern
              const nextHint = !init || cur.hint.trim() !== init.hint.trim() ? cur.hint.trim() || undefined : e.hint
              const nextMax =
                !init || cur.capMode !== init.capMode || cur.max.trim() !== init.max.trim() ? parsedMax : e.max
              const nextEnabled = !init || cur.enabled !== init.enabled ? (cur.enabled ? undefined : false) : e.enabled
              return cleanLex({
                id: e.id,
                pattern: nextPattern,
                ...(nextHint !== undefined ? { hint: nextHint } : {}),
                ...(nextMax !== undefined ? { max: nextMax } : {}),
                ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
              })
            }),
          )
        }
        if (epoch === editorEpoch) dlg.close()
      } catch {
        if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
      } finally {
        if (epoch === editorEpoch) setSaving(false)
      }
    } else {
      const label = cur.label.trim()
      const judge = cur.judge.trim()
      if (!label) {
        setFormError(t("polish.judgeLabelRequired"))
        judgeLabelInput?.focus()
        return
      }
      if (!judge) {
        setFormError(t("polish.judgeCriteriaRequired"))
        judgeCriteriaInput?.focus()
        return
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
        }
        if (epoch === editorEpoch) dlg.close()
      } catch {
        if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
      } finally {
        if (epoch === editorEpoch) setSaving(false)
      }
    }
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

  const onFile = async (f: File) => {
    const r = parseLexicon(await f.text())
    if ("error" in r) return setNotice({ text: r.error, error: true })
    let addedCount = 0
    try {
      await setLex((entries) => {
        const merged = mergeLexicon(entries, r.entries)
        addedCount = merged.length - entries.length
        return merged
      })
      setNotice({ text: t("writing.importN", { n: addedCount }) })
    } catch {
      setNotice({ text: t("writing.saveFailed"), error: true })
    }
  }

  const exportFile = () => {
    void saveFile(new Blob([serializeLexicon(lex())], { type: "application/json" }), FILE).catch(() =>
      setNotice({ text: t("polish.exportFailed"), error: true }),
    )
  }

  const counts = createMemo(() => {
    let ban = 0
    let capped = 0
    for (const e of lex()) {
      if (isCapped(e)) capped++
      else ban++
    }
    const semantic = judges().length
    return { all: ban + capped + semantic, ban, capped, semantic }
  })

  const shownJudges = createMemo(() => {
    const f = filter()
    if (f === "ban" || f === "capped") return []
    const needle = query().trim().toLowerCase()
    if (!needle) return judges()
    return judges().filter((j) => j.label.toLowerCase().includes(needle) || j.judge.toLowerCase().includes(needle))
  })

  const shownLex = createMemo(() => {
    const f = filter()
    if (f === "semantic") return []
    const needle = query().trim().toLowerCase()
    return lex().filter((e) => {
      if (f === "ban" && isCapped(e)) return false
      if (f === "capped" && !isCapped(e)) return false
      if (!needle) return true
      return e.pattern.toLowerCase().includes(needle) || (e.hint ?? "").toLowerCase().includes(needle)
    })
  })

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

  const capOptions = (): readonly Option<CapMode>[] => [
    { value: "ban", label: t("polish.modeBan") },
    { value: "cap", label: t("polish.modeCap") },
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
            <Menu
              presentation="auto"
              onAction={(id) => {
                blurField()
                if (id === "import") file.click()
                if (id === "export") exportFile()
              }}
            >
              <MenuTrigger class="icon polish-more-btn" aria-label={t("polish.more")}>
                <More aria-hidden="true" />
              </MenuTrigger>
              <MenuContent class="popup-list framed" side="bottom" align="end" sideOffset={4}>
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
                <MenuSeparator class="popup-sep" />
                <MenuItem class="item" value="import">
                  <span class="name">
                    <Import aria-hidden="true" />
                    <span class="text">{t("writing.import")}</span>
                  </span>
                </MenuItem>
                <MenuItem class="item" value="export" disabled={!lex().length}>
                  <span class="name">
                    <Export aria-hidden="true" />
                    <span class="text">{t("common.export")}</span>
                  </span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </div>
      </search>

      <input
        type="file"
        accept=".json,application/json"
        hidden
        ref={(el) => (file = el)}
        onChange={(e) => {
          const f = e.currentTarget.files?.[0]
          e.currentTarget.value = ""
          if (f) void onFile(f)
        }}
      />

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
                <Button class="btn ghost" onClick={() => file.click()}>
                  <Import aria-hidden="true" />
                  <span>{t("writing.import")}</span>
                </Button>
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
                              <Show when={off()}>
                                <span class="polish-meta-off">{t("polish.disabled")}</span>
                              </Show>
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
                  <div class="polish-list">
                    <For each={shownLex()} keyed={(x) => x.id}>
                      {(x) => {
                        const off = () => x().enabled === false
                        const capped = () => isCapped(x())
                        return (
                          <Button
                            class="polish-row"
                            aria-label={x().pattern}
                            data-off={off() ? "true" : undefined}
                            data-pack-item={x().id}
                            onClick={() => openLexicon(x())}
                          >
                            <span class="polish-row-primary mono">{x().pattern}</span>
                            <span class="polish-row-note">{x().hint ?? ""}</span>
                            <span class="polish-row-meta">
                              <Show when={off()}>
                                <span class="polish-meta-off">{t("polish.disabled")}</span>
                              </Show>
                              <Show
                                when={capped()}
                                fallback={
                                  <Show when={filter() === "all"}>
                                    <span class="polish-meta-ban" role="img" aria-label={t("polish.maxBan")}>
                                      ∅
                                    </span>
                                  </Show>
                                }
                              >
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
            {(cur) => (
              <Switch
                label={t("polish.enabled")}
                on={cur().enabled}
                onFlip={() => setEditing((prev) => (prev ? { ...prev, enabled: !prev.enabled } : prev))}
              />
            )}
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
                            enterkeyhint="next"
                            placeholder={t("writing.patternPlaceholder")}
                            value={lexCur().pattern}
                            onValueChange={(v) => patch({ pattern: v })}
                          />
                        </div>

                        <div class="mfield">
                          <label for="polish-hint">{t("writing.hint")}</label>
                          <Input
                            id="polish-hint"
                            class="field"
                            type="text"
                            enterkeyhint="done"
                            placeholder={t("writing.hintPlaceholder")}
                            value={lexCur().hint}
                            onValueChange={(v) => patch({ hint: v })}
                          />
                        </div>

                        <div class="mfield">
                          <span>{t("polish.triggerMode")}</span>
                          <Segment
                            label={t("polish.triggerMode")}
                            value={lexCur().capMode}
                            options={capOptions()}
                            onPick={(v) => {
                              const capMode = v
                              patch({
                                capMode,
                                ...(capMode === "cap" && !lexCur().max.trim() ? { max: "2" } : {}),
                              })
                            }}
                          />
                        </div>

                        <Show when={lexCur().capMode === "cap"}>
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
