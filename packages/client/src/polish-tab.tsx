import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { Entry, PolishConfig, PolishJudge, PolishScope } from "@effect-tavern/runtime/src/polish.ts"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu"
import { createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { blurField, newId, type Option, Segment, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Close, Clue, Export, Import, More, Plus } from "./icons.tsx"
import { leaveArea, leaveInput, type Save } from "./layer-tabs.tsx"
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

type LexFilter = "all" | "enabled" | "capped"
const FILTERS: readonly LexFilter[] = ["all", "enabled", "capped"]

interface LexDraft {
  pattern: string
  hint: string
  max: string
  enabled: boolean
}

interface JudgeDraft {
  label: string
  judge: string
  scope: PolishScope
  enabled: boolean
}

const InlineInput = (props: {
  value: string
  placeholder?: string
  label: string
  class?: string
  inputmode?: "text" | "decimal"
  mono?: boolean
  code?: boolean
  packItem?: string
  onCommit: (value: string) => string | void
}) => {
  const [draft, setDraft] = createSignal(() => props.value)
  return (
    <input
      class={[props.class, { mono: !!props.mono }]}
      type="text"
      inputmode={props.inputmode}
      autocapitalize={props.code ? "none" : undefined}
      autocorrect={props.code ? "off" : undefined}
      spellcheck={props.code ? "false" : undefined}
      enterkeyhint="done"
      placeholder={props.placeholder}
      aria-label={props.label}
      data-pack-item={props.packItem}
      value={draft()}
      onInput={(e) => setDraft(e.currentTarget.value)}
      onChange={() => {
        const kept = props.onCommit(draft())
        if (kept !== undefined) setDraft(kept)
      }}
      onKeyDown={leaveInput}
    />
  )
}

const InlineArea = (props: {
  value: string
  placeholder?: string
  label: string
  class?: string
  onCommit: (value: string) => string | void
}) => {
  const [draft, setDraft] = createSignal(() => props.value)
  return (
    <textarea
      class={props.class}
      rows={1}
      placeholder={props.placeholder}
      aria-label={props.label}
      value={draft()}
      ref={autosize(draft)}
      onInput={(e) => setDraft(e.currentTarget.value)}
      onChange={() => {
        const kept = props.onCommit(draft())
        if (kept !== undefined) setDraft(kept)
      }}
      onKeyDown={leaveArea}
    />
  )
}

export const PolishTab = (props: { pack: Layer; onSave: Save }) => {
  const packId = () => props.pack.id
  const lex = (): readonly Entry[] => props.pack.lexicon ?? []
  const polish = (): PolishConfig | undefined => props.pack.polish
  const echoOn = () => polish()?.echo === true
  const judges = (): readonly PolishJudge[] => polish()?.judges ?? []

  const [filter, setFilter] = createSignal<LexFilter>("all")
  const [query, setQuery] = createSignal("")
  const [draft, setDraft] = createSignal<LexDraft | null>(() => (packId(), null))
  const [judgeDraft, setJudgeDraft] = createSignal<JudgeDraft | null>(() => (packId(), null))
  const [notice, setNotice] = createSignal<{ text: string; error?: boolean } | null>(() => (packId(), null))

  let file!: HTMLInputElement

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

  const editEntry = (id: string, patch: Partial<Entry>) =>
    setLex((entries) => entries.map((e) => (e.id === id ? cleanLex({ ...e, ...patch }) : e)).filter((e) => e.pattern))

  const removeEntry = (id: string) => setLex((entries) => entries.filter((entry) => entry.id !== id))

  const toggleEcho = () => {
    blurField()
    setPolish((cur) => ({ ...cur, echo: cur?.echo !== true }))
  }

  const editJudge = (id: string, patch: Partial<PolishJudge>) =>
    setPolish((cur) => ({
      ...cur,
      judges: (cur?.judges ?? []).map((j) => (j.id === id ? cleanJudge({ ...j, ...patch }) : j)),
    }))

  const removeJudge = (id: string) => {
    blurField()
    setPolish((cur) => ({
      ...cur,
      judges: (cur?.judges ?? []).filter((j) => j.id !== id),
    }))
  }

  const startDraft = () => {
    blurField()
    setNotice(null)
    setDraft({ pattern: "", hint: "", max: "", enabled: true })
  }

  const commitDraft = () => {
    const d = draft()
    if (!d) return
    setDraft(null)
    const pattern = d.pattern.trim()
    if (!pattern) return
    const max = parseMax(d.max)
    const entry = cleanLex({
      id: newId("lex"),
      pattern,
      hint: d.hint,
      ...(max !== undefined ? { max } : {}),
      ...(d.enabled ? {} : { enabled: false }),
    })
    if ((filter() === "capped" && max === undefined) || (filter() === "enabled" && !d.enabled)) setFilter("all")
    if (query().trim()) setQuery("")
    setLex((entries) => [entry, ...entries])
  }

  const startJudgeDraft = () => {
    blurField()
    setJudgeDraft({ label: "", judge: "", scope: "tail", enabled: true })
  }

  const commitJudgeDraft = () => {
    const d = judgeDraft()
    if (!d) return
    setJudgeDraft(null)
    if (!d.label.trim() && !d.judge.trim()) return
    const next = cleanJudge({
      id: newId("judge"),
      label: d.label,
      judge: d.judge,
      scope: d.scope,
      ...(d.enabled ? {} : { enabled: false }),
    })
    setPolish((cur) => ({ ...cur, judges: [...(cur?.judges ?? []), next] }))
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
    let enabled = 0
    let capped = 0
    const all = lex()
    for (const e of all) {
      if (e.enabled !== false) enabled++
      if (e.max !== undefined && e.max > 0) capped++
    }
    return { all: all.length, enabled, capped }
  })

  const shown = createMemo(() => {
    const f = filter()
    const needle = query().trim().toLowerCase()
    return lex().filter((e) => {
      if (f === "enabled" && e.enabled === false) return false
      if (f === "capped" && !(e.max !== undefined && e.max > 0)) return false
      if (!needle) return true
      return e.pattern.toLowerCase().includes(needle) || (e.hint ?? "").toLowerCase().includes(needle)
    })
  })

  const filterLabel = (f: LexFilter) =>
    f === "all" ? t("polish.filterAll") : f === "enabled" ? t("polish.filterEnabled") : t("polish.filterCapped")

  const scopeOptions = (): readonly Option<PolishScope>[] => [
    { value: "tail", label: t("polish.scopeTail") },
    { value: "paragraph", label: t("polish.scopeParagraph") },
  ]

  return (
    <section class="wpanel polish-panel" role="tabpanel" aria-label={t("packs.lexicon")}>
      <div class="polish-toolbar">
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
              placeholder={t("writing.searchEntries")}
              aria-label={t("writing.searchLexicon")}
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
                class="icon sm polish-search-clear"
                aria-label={t("prompts.clearSearch")}
                onClick={() => setQuery("")}
              >
                <Close aria-hidden="true" />
              </button>
            </Show>
          </label>

          <div class="polish-toolbar-actions">
            <button type="button" class="btn polish-add-btn" disabled={!!draft()} onClick={startDraft}>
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
      </div>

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

      <div class="polish-scroll scroller">
        <div class="polish-column">
          <Show when={notice()}>
            {(n) => (
              <div class="polish-notice" role={n().error ? "alert" : "status"}>
                <span class={{ tag: true, warn: n().error }}>{n().text}</span>
                <button type="button" class="icon sm" aria-label={t("common.close")} onClick={() => setNotice(null)}>
                  <Close aria-hidden="true" />
                </button>
              </div>
            )}
          </Show>

          <div class="polish-mech">
            <div class="polish-mech-row">
              <span class="polish-mech-label">{t("polish.echo")}</span>
              <Switch on={echoOn()} label={t("polish.echo")} onFlip={toggleEcho} />
            </div>

            <div class="polish-judges">
              <div class="polish-judges-head">
                <span class="polish-mech-label">{t("polish.judges")}</span>
                <Show when={judges().length > 0}>
                  <span class="polish-mech-count mono">{judges().length}</span>
                </Show>
                <span class="spacer" />
                <button
                  type="button"
                  class="btn sm ghost polish-add-judge"
                  disabled={!!judgeDraft()}
                  onClick={startJudgeDraft}
                >
                  <Plus aria-hidden="true" />
                  <span>{t("polish.addJudge")}</span>
                </button>
              </div>

              <Show when={judges().length > 0 || judgeDraft()}>
                <div class="polish-judge-list">
                  <For each={judges()} keyed={(j) => j.id}>
                    {(j) => (
                      <div class="polish-judge-row" data-disabled={j().enabled === false ? "true" : "false"}>
                        <div class="polish-judge-top">
                          <Switch
                            on={j().enabled !== false}
                            label={t("polish.toggleJudge", { name: j().label.trim() || t("prompts.untitled") })}
                            onFlip={() => editJudge(j().id, { enabled: j().enabled === false ? undefined : false })}
                          />
                          <InlineInput
                            class="polish-inline-input polish-judge-name"
                            value={j().label}
                            placeholder={t("polish.judgeLabelPlaceholder")}
                            label={t("polish.judgeLabel")}
                            onCommit={(v) => {
                              const trimmed = v.trim()
                              editJudge(j().id, { label: trimmed })
                              return trimmed
                            }}
                          />
                          <Segment
                            small
                            value={j().scope ?? "paragraph"}
                            options={scopeOptions()}
                            label={t("polish.judgeScope")}
                            onPick={(scope) => editJudge(j().id, { scope })}
                          />
                          <button
                            type="button"
                            class="icon sm polish-del-btn"
                            aria-label={t("polish.deleteJudge")}
                            onClick={() => removeJudge(j().id)}
                          >
                            <Close aria-hidden="true" />
                          </button>
                        </div>
                        <div class="polish-judge-body">
                          <InlineArea
                            class="polish-inline-area"
                            value={j().judge}
                            placeholder={t("polish.judgeCriteriaPlaceholder")}
                            label={t("polish.judgeCriteria")}
                            onCommit={(v) => {
                              const trimmed = v.trim()
                              editJudge(j().id, { judge: trimmed })
                              return trimmed
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </For>

                  <Show when={judgeDraft()}>
                    {(d) => (
                      <div
                        class="polish-judge-row polish-draft-row"
                        onFocusOut={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) commitJudgeDraft()
                        }}
                      >
                        <div class="polish-judge-top">
                          <Switch
                            on={d().enabled}
                            label={t("polish.toggleJudge", { name: d().label.trim() || t("prompts.untitled") })}
                            onFlip={() => setJudgeDraft((cur) => (cur ? { ...cur, enabled: !cur.enabled } : null))}
                          />
                          <input
                            class="polish-inline-input polish-judge-name"
                            type="text"
                            enterkeyhint="done"
                            placeholder={t("polish.judgeLabelPlaceholder")}
                            aria-label={t("polish.judgeLabel")}
                            value={d().label}
                            ref={(el) => requestAnimationFrame(() => el.focus())}
                            onInput={(e) =>
                              setJudgeDraft((cur) => (cur ? { ...cur, label: e.currentTarget.value } : null))
                            }
                            onKeyDown={leaveInput}
                          />
                          <Segment
                            small
                            value={d().scope}
                            options={scopeOptions()}
                            label={t("polish.judgeScope")}
                            onPick={(scope) => setJudgeDraft((cur) => (cur ? { ...cur, scope } : null))}
                          />
                          <button
                            type="button"
                            class="icon sm polish-del-btn"
                            aria-label={t("writing.discard")}
                            onClick={() => setJudgeDraft(null)}
                          >
                            <Close aria-hidden="true" />
                          </button>
                        </div>
                        <div class="polish-judge-body">
                          <textarea
                            class="polish-inline-area"
                            rows={1}
                            placeholder={t("polish.judgeCriteriaPlaceholder")}
                            aria-label={t("polish.judgeCriteria")}
                            value={d().judge}
                            ref={autosize(() => d().judge)}
                            onInput={(e) =>
                              setJudgeDraft((cur) => (cur ? { ...cur, judge: e.currentTarget.value } : null))
                            }
                            onKeyDown={leaveArea}
                          />
                        </div>
                      </div>
                    )}
                  </Show>
                </div>
              </Show>
            </div>
          </div>

          <div class="polish-lex">
            <Show
              when={lex().length > 0 || draft()}
              fallback={
                <div class="polish-empty">
                  <p>{t("writing.lexiconEmpty")}</p>
                  <div class="polish-empty-actions">
                    <button type="button" class="btn" onClick={startDraft}>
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
              <div class="polish-lex-head" aria-hidden="true">
                <span />
                <span>{t("polish.colPattern")}</span>
                <span>{t("writing.hint")}</span>
                <span class="polish-col-max">{t("polish.colMax")}</span>
                <span />
              </div>

              <Show when={draft()}>
                {(d) => (
                  <div
                    class="polish-lex-row polish-draft-row"
                    onFocusOut={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) commitDraft()
                    }}
                  >
                    <div class="polish-lex-switch">
                      <Switch
                        on={d().enabled}
                        label={t("polish.toggleEntry", { name: d().pattern.trim() || t("prompts.untitled") })}
                        onFlip={() => setDraft((cur) => (cur ? { ...cur, enabled: !cur.enabled } : null))}
                      />
                    </div>
                    <input
                      class="polish-inline-input polish-pattern mono"
                      type="text"
                      autocapitalize="none"
                      autocorrect="off"
                      spellcheck="false"
                      enterkeyhint="done"
                      placeholder={t("writing.patternPlaceholder")}
                      aria-label={t("writing.pattern")}
                      value={d().pattern}
                      ref={(el) => requestAnimationFrame(() => el.focus())}
                      onInput={(e) => setDraft((cur) => (cur ? { ...cur, pattern: e.currentTarget.value } : null))}
                      onKeyDown={leaveInput}
                    />
                    <input
                      class="polish-inline-input polish-hint"
                      type="text"
                      enterkeyhint="done"
                      placeholder={t("writing.hintPlaceholder")}
                      aria-label={t("writing.hint")}
                      value={d().hint}
                      onInput={(e) => setDraft((cur) => (cur ? { ...cur, hint: e.currentTarget.value } : null))}
                      onKeyDown={leaveInput}
                    />
                    <div class="polish-max-cell">
                      <input
                        class="polish-inline-input polish-max mono"
                        type="text"
                        inputmode="decimal"
                        enterkeyhint="done"
                        placeholder={t("polish.maxBan")}
                        aria-label={t("polish.maxLabel")}
                        value={d().max}
                        onInput={(e) => setDraft((cur) => (cur ? { ...cur, max: e.currentTarget.value } : null))}
                        onKeyDown={leaveInput}
                      />
                      <Show when={parseMax(d().max) !== undefined}>
                        <span class="polish-max-unit">{t("polish.maxUnit")}</span>
                      </Show>
                    </div>
                    <button
                      type="button"
                      class="icon sm polish-del-btn polish-lex-del"
                      aria-label={t("writing.discard")}
                      onClick={() => setDraft(null)}
                    >
                      <Close aria-hidden="true" />
                    </button>
                  </div>
                )}
              </Show>

              <For each={shown()} keyed={(x) => x.id}>
                {(x) => (
                  <div class="polish-lex-row" data-disabled={x().enabled === false ? "true" : "false"}>
                    <div class="polish-lex-switch">
                      <Switch
                        on={x().enabled !== false}
                        label={t("polish.toggleEntry", { name: x().pattern })}
                        onFlip={() => editEntry(x().id, { enabled: x().enabled === false ? undefined : false })}
                      />
                    </div>
                    <InlineInput
                      class="polish-inline-input polish-pattern"
                      mono
                      code
                      packItem={x().id}
                      label={t("writing.pattern")}
                      value={x().pattern}
                      onCommit={(v) => {
                        const trimmed = v.trim()
                        editEntry(x().id, { pattern: trimmed })
                        return trimmed
                      }}
                    />
                    <InlineInput
                      class="polish-inline-input polish-hint"
                      label={t("writing.hint")}
                      placeholder={t("writing.hintPlaceholder")}
                      value={x().hint ?? ""}
                      onCommit={(v) => {
                        const trimmed = v.trim()
                        editEntry(x().id, { hint: trimmed })
                        return trimmed
                      }}
                    />
                    <div class="polish-max-cell">
                      <InlineInput
                        class="polish-inline-input polish-max"
                        mono
                        inputmode="decimal"
                        label={t("polish.maxLabel")}
                        placeholder={t("polish.maxBan")}
                        value={formatMax(x().max)}
                        onCommit={(v) => {
                          const parsed = parseMax(v)
                          editEntry(x().id, { max: parsed })
                          return formatMax(parsed)
                        }}
                      />
                      <Show when={x().max !== undefined && x().max! > 0}>
                        <span class="polish-max-unit">{t("polish.maxUnit")}</span>
                      </Show>
                    </div>
                    <button
                      type="button"
                      class="icon sm polish-del-btn polish-lex-del"
                      aria-label={t("writing.deleteEntry")}
                      onClick={() => removeEntry(x().id)}
                    >
                      <Close aria-hidden="true" />
                    </button>
                  </div>
                )}
              </For>

              <Show when={lex().length > 0 && !shown().length && !draft()}>
                <p class="polish-no-match">{t("writing.noLexiconMatch")}</p>
              </Show>
            </Show>
          </div>
        </div>
      </div>
    </section>
  )
}
