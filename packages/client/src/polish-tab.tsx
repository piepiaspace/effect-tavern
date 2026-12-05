import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { Entry, PolishConfig, PolishJudge, PolishScope } from "@effect-tavern/runtime/src/polish.ts"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu"
import { createMemo, createSignal, For, Show } from "solid-js"
import { blurField, dialogHandle, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Close, Clue, Export, Import, More, Plus } from "./icons.tsx"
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

type EditorState =
  | {
      kind: "lexicon"
      isNew: boolean
      id: string
      pattern: string
      hint: string
      capMode: CapMode
      max: string
      enabled: boolean
    }
  | {
      kind: "judge"
      isNew: boolean
      id: string
      label: string
      judge: string
      scope: PolishScope
      enabled: boolean
    }

const isCapped = (e: Entry) => e.max !== undefined && e.max > 0

export const PolishTab = (props: { pack: Layer; onSave: Save }) => {
  const packId = () => props.pack.id
  const lex = (): readonly Entry[] => props.pack.lexicon ?? []
  const polish = (): PolishConfig | undefined => props.pack.polish
  const echoOn = () => polish()?.echo === true
  const judges = (): readonly PolishJudge[] => polish()?.judges ?? []

  const [filter, setFilter] = createSignal<PolishFilter>("all")
  const [query, setQuery] = createSignal("")
  const [notice, setNotice] = createSignal<{ text: string; error?: boolean } | null>(() => (packId(), null))
  const [editing, setEditing] = createSignal<EditorState | null>(() => (packId(), null))
  const dlg = dialogHandle()

  let file!: HTMLInputElement
  let patternInput: HTMLInputElement | undefined
  let judgeLabelInput: HTMLInputElement | undefined

  const setLex = (edit: (entries: readonly Entry[]) => readonly Entry[]) =>
    void props.onSave((p) => {
      const next = edit(p.lexicon ?? [])
      const { lexicon: _, ...rest } = p
      return next.length ? { ...rest, lexicon: [...next] } : rest
    })

  const setPolish = (edit: (cur: PolishConfig | undefined) => PolishConfig | undefined) =>
    void props.onSave((p) => {
      const next = cleanPolish(edit(p.polish))
      const { polish: _, ...rest } = p
      return next ? { ...rest, polish: next } : rest
    })

  const toggleEcho = () => {
    blurField()
    setPolish((cur) => ({ ...cur, echo: cur?.echo !== true }))
  }

  const openNew = () => {
    blurField()
    setNotice(null)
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
    blurField()
    setNotice(null)
    const capped = isCapped(entry)
    setEditing({
      kind: "lexicon",
      isNew: false,
      id: entry.id,
      pattern: entry.pattern,
      hint: entry.hint ?? "",
      capMode: capped ? "cap" : "ban",
      max: capped ? formatMax(entry.max) : "",
      enabled: entry.enabled !== false,
    })
    void dlg.open()
  }

  const openJudge = (item: PolishJudge) => {
    blurField()
    setNotice(null)
    setEditing({
      kind: "judge",
      isNew: false,
      id: item.id,
      label: item.label,
      judge: item.judge,
      scope: item.scope ?? "paragraph",
      enabled: item.enabled !== false,
    })
    void dlg.open()
  }

  const switchNewKind = (kind: RuleKind) => {
    const cur = editing()
    if (!cur || !cur.isNew || cur.kind === kind) return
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

  const saveEditor = () => {
    const cur = editing()
    if (!cur) return
    if (cur.kind === "lexicon") {
      const pattern = cur.pattern.trim()
      if (!pattern) {
        patternInput?.focus()
        return
      }
      const parsedMax = cur.capMode === "cap" ? parseMax(cur.max) : undefined
      const entry = cleanLex({
        id: cur.id,
        pattern,
        hint: cur.hint,
        ...(parsedMax !== undefined ? { max: parsedMax } : {}),
        ...(cur.enabled ? {} : { enabled: false }),
      })
      setLex((entries) => (cur.isNew ? [entry, ...entries] : entries.map((e) => (e.id === entry.id ? entry : e))))
      if (cur.isNew) {
        if (
          (filter() === "capped" && !isCapped(entry)) ||
          (filter() === "ban" && isCapped(entry)) ||
          filter() === "semantic"
        )
          setFilter("all")
        if (query().trim()) setQuery("")
      }
    } else {
      const label = cur.label.trim()
      const judge = cur.judge.trim()
      if (!label && !judge) {
        judgeLabelInput?.focus()
        return
      }
      const item = cleanJudge({
        id: cur.id,
        label: label || judge.slice(0, 16),
        judge,
        scope: cur.scope,
        ...(cur.enabled ? {} : { enabled: false }),
      })
      setPolish((p) => ({
        ...p,
        judges: cur.isNew ? [...(p?.judges ?? []), item] : (p?.judges ?? []).map((j) => (j.id === item.id ? item : j)),
      }))
      if (cur.isNew) {
        if (filter() === "ban" || filter() === "capped") setFilter("all")
        if (query().trim()) setQuery("")
      }
    }
    dlg.close()
  }

  const removeEditing = () => {
    const cur = editing()
    if (!cur || cur.isNew) return
    if (cur.kind === "lexicon") {
      setLex((entries) => entries.filter((e) => e.id !== cur.id))
    } else {
      setPolish((p) => ({
        ...p,
        judges: (p?.judges ?? []).filter((j) => j.id !== cur.id),
      }))
    }
    dlg.close()
  }

  const onFile = async (f: File) => {
    const r = parseLexicon(await f.text())
    if ("error" in r) return setNotice({ text: r.error, error: true })
    setLex((entries) => {
      const merged = mergeLexicon(entries, r.entries)
      setNotice({ text: t("writing.importN", { n: merged.length - entries.length }) })
      return merged
    })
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
                <button
                  type="button"
                  class="polish-filter-btn"
                  aria-pressed={filter() === f ? "true" : "false"}
                  onClick={() => (blurField(), setFilter(f))}
                >
                  <span>{filterLabel(f)}</span>
                  <span class="polish-filter-count mono">{counts()[f]}</span>
                </button>
              )}
            </For>
          </div>

          <label class="polish-search">
            <Clue aria-hidden="true" />
            <input
              type="search"
              enterkeyhint="search"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder={t("writing.searchEntries")}
              aria-label={t("writing.searchLexicon")}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.isComposing || e.keyCode === 229) return
                if (e.key !== "Escape") return
                e.preventDefault()
                setQuery("")
                e.currentTarget.blur()
              }}
            />
            <Show when={query().length > 0}>
              <button
                type="button"
                class="icon sm polish-search-clear"
                aria-label={t("prompts.clearSearch")}
                onClick={() => setQuery("")}
              >
                <Close aria-hidden="true" />
              </button>
            </Show>
          </label>

          <div class="polish-toolbar-actions">
            <button
              type="button"
              class="polish-echo-pill"
              aria-pressed={echoOn() ? "true" : "false"}
              onClick={toggleEcho}
            >
              <span class="polish-echo-dot" aria-hidden="true" />
              <span>{t("polish.echo")}</span>
            </button>
            <button type="button" class="btn polish-add-btn" onClick={openNew}>
              <Plus aria-hidden="true" />
              <span>{t("polish.add")}</span>
            </button>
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
                <div class="polish-empty-actions">
                  <button type="button" class="btn" onClick={openNew}>
                    <Plus aria-hidden="true" />
                    <span>{t("polish.add")}</span>
                  </button>
                  <button type="button" class="btn ghost" onClick={() => file.click()}>
                    <Import aria-hidden="true" />
                    <span>{t("writing.import")}</span>
                  </button>
                </div>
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
                          <button
                            type="button"
                            class="polish-row"
                            data-off={off() ? "true" : undefined}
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
                          </button>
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
                          <button
                            type="button"
                            class="polish-row"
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
                              <span class={{ "polish-meta-tag": true, mono: capped() }}>
                                {capped() ? `${formatMax(x().max)}${t("polish.maxUnit")}` : t("polish.maxBan")}
                              </span>
                            </span>
                          </button>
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

      <Modal title={modalTitle()} narrow controller={dlg} onClose={() => setEditing(null)}>
        <Show when={editing()}>
          {(cur) => (
            <form
              class="polish-modal-form"
              onSubmit={(e) => {
                e.preventDefault()
                saveEditor()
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
                    const patch = (p: Partial<Extract<EditorState, { kind: "lexicon" }>>) =>
                      setEditing((prev) => (prev && prev.kind === "lexicon" ? { ...prev, ...p } : prev))
                    return (
                      <>
                        <div class="mfield">
                          <label for="polish-pattern">{t("writing.pattern")}</label>
                          <input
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
                            onInput={(e) => patch({ pattern: e.currentTarget.value })}
                          />
                        </div>

                        <div class="mfield">
                          <label for="polish-hint">{t("writing.hint")}</label>
                          <input
                            id="polish-hint"
                            class="field"
                            type="text"
                            enterkeyhint="done"
                            placeholder={t("writing.hintPlaceholder")}
                            value={lexCur().hint}
                            onInput={(e) => patch({ hint: e.currentTarget.value })}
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
                              <input
                                id="polish-max"
                                class="field mono"
                                type="text"
                                inputmode="decimal"
                                enterkeyhint="done"
                                placeholder="2"
                                value={lexCur().max}
                                onInput={(e) => patch({ max: e.currentTarget.value })}
                              />
                              <span class="polish-max-suffix">{t("polish.maxUnit")}</span>
                            </div>
                          </div>
                        </Show>

                        <div class="polish-modal-toggle">
                          <span>{t("polish.enabled")}</span>
                          <Switch
                            label={t("polish.enabled")}
                            on={lexCur().enabled}
                            onFlip={() => patch({ enabled: !lexCur().enabled })}
                          />
                        </div>
                      </>
                    )
                  }}
                </Show>

                <Show when={cur().kind === "judge" ? (cur() as Extract<EditorState, { kind: "judge" }>) : undefined}>
                  {(jCur) => {
                    const patch = (p: Partial<Extract<EditorState, { kind: "judge" }>>) =>
                      setEditing((prev) => (prev && prev.kind === "judge" ? { ...prev, ...p } : prev))
                    return (
                      <>
                        <div class="mfield">
                          <label for="polish-judge-label">{t("polish.judgeLabel")}</label>
                          <input
                            id="polish-judge-label"
                            ref={(el) => (judgeLabelInput = el)}
                            class="field"
                            type="text"
                            required
                            enterkeyhint="next"
                            placeholder={t("polish.judgeLabelPlaceholder")}
                            value={jCur().label}
                            onInput={(e) => patch({ label: e.currentTarget.value })}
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
                          <textarea
                            id="polish-judge-criteria"
                            class="field"
                            rows={3}
                            required
                            placeholder={t("polish.judgeCriteriaPlaceholder")}
                            value={jCur().judge}
                            onInput={(e) => patch({ judge: e.currentTarget.value })}
                          />
                        </div>

                        <div class="polish-modal-toggle">
                          <span>{t("polish.enabled")}</span>
                          <Switch
                            label={t("polish.enabled")}
                            on={jCur().enabled}
                            onFlip={() => patch({ enabled: !jCur().enabled })}
                          />
                        </div>
                      </>
                    )
                  }}
                </Show>
              </div>

              <div class="modal-foot">
                <Show when={!cur().isNew}>
                  <button type="button" class="btn sm ghost danger" onClick={removeEditing}>
                    {t("common.delete")}
                  </button>
                </Show>
                <span class="spacer" />
                <button type="button" class="btn sm ghost" onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </button>
                <button type="submit" class="btn sm primary">
                  {t("common.save")}
                </button>
              </div>
            </form>
          )}
        </Show>
      </Modal>
    </section>
  )
}
