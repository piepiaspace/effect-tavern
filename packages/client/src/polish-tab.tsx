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
import { createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { ask, blurField, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
import { type Key, t, words } from "./i18n.ts"
import { notify } from "./toast.tsx"
import { Caret, Check } from "./icons.tsx"
import type { Save } from "./layer-tabs.tsx"
import { cleanJudge, cleanLex, cleanPolish, formatMax, parseMax } from "./lexicon.ts"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"
import { PackDirectory, PackSection, ROW_CLS, usePackEditor } from "./pack-workbench.tsx"

type PolishFilter = "all" | "ban" | "capped" | "semantic"
const FILTERS: readonly PolishFilter[] = ["all", "ban", "capped", "semantic"]
const filterLabel = (f: PolishFilter) =>
  f === "all"
    ? t("polish.filterAll")
    : f === "ban"
      ? t("polish.filterBan")
      : f === "capped"
        ? t("polish.filterCapped")
        : t("polish.filterSemantic")

type RuleKind = "lexicon" | "judge"

interface LexSnapshot {
  label: string
  pattern: string
  tag: PolishTag
  max: string
  enabled: boolean
}

const TAG_LABEL: Record<PolishTag, Key> = {
  cliche: "polish.tagCliche",
  filler: "polish.tagFiller",
  density: "polish.tagDensity",
  tone: "polish.tagTone",
}
const tagLabel = (tag: PolishTag): string => t(TAG_LABEL[tag])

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
const TEST_MARK_CLS = "polish-test-mark bg-ok-soft text-transparent rounded-sm p-0"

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
  const [testOpen, setTestOpen] = createSignal(false)
  const [testSample, setTestSample] = createSignal("")
  const ed = usePackEditor<EditorState>(packId, {
    onReset: () => {
      setTestOpen(false)
      setTestSample("")
    },
  })
  const { editing, setEditing, formError, setFormError, saving, dlg } = ed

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

  const blankJudge = (): EditorState => ({
    kind: "judge",
    isNew: true,
    id: newId("judge"),
    label: "",
    judge: "",
    scope: "tail",
    enabled: true,
  })
  const blankLex = (density = false): EditorState => ({
    kind: "lexicon",
    isNew: true,
    id: newId("lex"),
    label: "",
    pattern: "",
    tag: density ? "density" : "cliche",
    max: density ? "2" : "",
    enabled: true,
  })

  const openNew = () => {
    const semantic = filter() === "semantic"
    ed.open(semantic ? blankJudge() : blankLex(filter() === "capped"))
    requestAnimationFrame(() => (semantic ? judgeLabelInput : labelInput)?.focus())
  }

  const openLexicon = (entry: Entry) => {
    const tag = defaultTag(entry)
    const snap: LexSnapshot = {
      label: entry.label ?? "",
      pattern: entry.pattern,
      tag,
      max: tag === "density" ? formatMax(entry.max) || "2" : "",
      enabled: entry.enabled !== false,
    }
    ed.open({ kind: "lexicon", isNew: false, id: entry.id, initial: snap, ...snap })
  }

  const openJudge = (item: PolishJudge) => {
    const snap: JudgeSnapshot = {
      label: item.label,
      judge: item.judge,
      scope: item.scope ?? "paragraph",
      enabled: item.enabled !== false,
    }
    ed.open({ kind: "judge", isNew: false, id: item.id, initial: snap, ...snap })
  }

  const switchNewKind = (kind: RuleKind) => {
    const cur = editing()
    if (!cur || !cur.isNew || cur.kind === kind) return
    setFormError(null)
    setEditing(kind === "judge" ? blankJudge() : blankLex())
    requestAnimationFrame(() => (kind === "judge" ? judgeLabelInput : labelInput)?.focus())
  }

  const runSave = async (work: Promise<unknown>, err: Key = "common.saveFailed"): Promise<boolean> => {
    const finish = ed.beginSave(err)
    return finish ? finish(work) : false
  }

  const persistEditor = async (): Promise<boolean> => {
    const cur = editing()
    if (!cur || saving()) return false
    setFormError(null)
    if (cur.kind === "lexicon") {
      const pattern = cur.pattern.trim()
      if (!pattern) {
        setFormError(words(() => t("polish.patternRequired")))
        patternInput?.focus()
        return false
      }
      if (!isValidPattern(pattern)) {
        setFormError(words(() => t("polish.invalidPattern")))
        patternInput?.focus()
        return false
      }
      const patternChanged = cur.isNew || !cur.initial || pattern !== cur.initial.pattern.trim()
      if (patternChanged && lex().some((e) => e.id !== cur.id && e.pattern.trim() === pattern)) {
        setFormError(words(() => t("polish.duplicatePattern")))
        patternInput?.focus()
        return false
      }
      let parsedMax: number | undefined
      if (cur.tag === "density") {
        parsedMax = parseMax(cur.max)
        if (parsedMax === undefined) {
          setFormError(words(() => t("polish.invalidMax")))
          maxInput?.focus()
          return false
        }
      }
      if (cur.isNew) {
        const entry = cleanLex({
          id: cur.id,
          ...(cur.label.trim() ? { label: cur.label.trim() } : {}),
          pattern,
          tag: cur.tag,
          ...(parsedMax !== undefined ? { max: parsedMax } : {}),
          ...(cur.enabled ? {} : { enabled: false }),
        })
        const ok = await runSave(setLex((entries) => [entry, ...entries]))
        if (ok) {
          if (
            (filter() === "capped" && !isCapped(entry)) ||
            (filter() === "ban" && isCapped(entry)) ||
            filter() === "semantic"
          )
            setFilter("all")
          if (query().trim()) setQuery("")
        }
        return ok
      }
      // Field-level diff merge onto latest committed row so rapid sequential saves never clobber earlier edits.
      const init = cur.initial
      const ok = await runSave(
        setLex((entries) =>
          entries.map((e) => {
            if (e.id !== cur.id) return e
            const nextLabel = !init || cur.label.trim() !== init.label.trim() ? cur.label.trim() || undefined : e.label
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
        ),
      )
      if (ok) {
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
      return ok
    } else {
      const label = cur.label.trim()
      const judge = cur.judge.trim()
      if (!label) {
        setFormError(words(() => t("polish.judgeLabelRequired")))
        judgeLabelInput?.focus()
        return false
      }
      if (!judge) {
        setFormError(words(() => t("polish.judgeCriteriaRequired")))
        judgeCriteriaInput?.focus()
        return false
      }
      if (cur.isNew) {
        const item = cleanJudge({
          id: cur.id,
          label,
          judge,
          scope: cur.scope,
          ...(cur.enabled ? {} : { enabled: false }),
        })
        const ok = await runSave(setPolish((p) => ({ ...p, judges: [...(p?.judges ?? []), item] })))
        if (ok) {
          if (filter() === "ban" || filter() === "capped") setFilter("all")
          if (query().trim()) setQuery("")
        }
        return ok
      }
      const init = cur.initial
      const ok = await runSave(
        setPolish((p) => ({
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
        })),
      )
      if (ok) {
        const snap: JudgeSnapshot = {
          label: cur.label,
          judge: cur.judge,
          scope: cur.scope,
          enabled: cur.enabled,
        }
        setEditing((prev) => (prev && prev.kind === "judge" && prev.id === cur.id ? { ...prev, initial: snap } : prev))
      }
      return ok
    }
  }

  const saveEditor = async () => (await persistEditor()) && dlg.close()

  const removeEditing = async (cur: EditorState) => {
    const work =
      cur.kind === "lexicon"
        ? setLex((entries) => entries.filter((e) => e.id !== cur.id))
        : setPolish((p) => ({ ...p, judges: (p?.judges ?? []).filter((j) => j.id !== cur.id) }))
    if (await runSave(work, "common.deleteFailed")) dlg.close()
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
    return !cur
      ? ""
      : cur.isNew
        ? t("polish.newRule")
        : cur.kind === "lexicon"
          ? t("polish.editLexicon")
          : t("polish.editJudge")
  }

  return (
    <>
      <PackDirectory
        label={t("packs.lexicon")}
        filters={FILTERS}
        filter={filter()}
        onFilter={setFilter}
        filterLabel={filterLabel}
        counts={counts()}
        query={query()}
        onQuery={setQuery}
        searchLabel={t("writing.searchLexicon")}
        addLabel={t("polish.add")}
        onAdd={openNew}
        transfer={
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
                  const saveEcho = () =>
                    void setPolish((p) => ({ ...p, echo: checked })).catch(() =>
                      notify.error(t("common.saveFailed"), {
                        action: { label: t("common.retry"), onAction: saveEcho },
                      }),
                    )
                  saveEcho()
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
            onNotice={ed.setNotice}
          />
        }
        notice={ed.notice()}
        hasAny={hasAny()}
        totalShown={totalShown()}
        emptyText={t("writing.lexiconEmpty")}
        noMatchText={t("writing.noLexiconMatch")}
      >
        <PackSection
          count={shownJudges().length}
          head={filter() === "all" && shownLex().length > 0 ? t("polish.judges") : undefined}
        >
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
                  <span class={ROW_CLS.primary}>{j().label || t("polish.judgeLabel")}</span>
                  <span class={ROW_CLS.note}>{j().judge}</span>
                  <span class={ROW_CLS.meta}>
                    <span class={ROW_CLS.tag}>{scope()}</span>
                  </span>
                </Button>
              )
            }}
          </For>
        </PackSection>

        <PackSection
          count={shownLex().length}
          head={filter() === "all" && shownJudges().length > 0 ? t("polish.kindLexicon") : undefined}
          listClass="polish-lex-grid"
        >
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
                  <span class={ROW_CLS.primary}>{title()}</span>
                  <span class={ROW_CLS.meta}>
                    <span class={ROW_CLS.note}>{tagLabel(defaultTag(x()))}</span>
                    <Show when={capped()}>
                      <span class={[ROW_CLS.tag, "tabular-nums"]}>
                        {formatMax(x().max)}
                        {t("polish.maxUnit")}
                      </span>
                    </Show>
                  </span>
                </Button>
              )
            }}
          </For>
        </PackSection>
      </PackDirectory>

      <Modal
        title={modalTitle()}
        narrow
        controller={dlg}
        onClose={ed.onClose}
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
                        ed.onMoved()
                        props.onTransferred?.(props.pack.id, renamed)
                      }}
                      onError={setFormError}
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
              class="polish-modal-form contents"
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
                      full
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
                            class="field"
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
                          <Segment<PolishTag>
                            full
                            label={t("polish.tagLabel")}
                            value={lexCur().tag}
                            options={POLISH_TAGS.map((value) => ({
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
                            <div class="flex items-center gap-2">
                              <Input
                                id="polish-max"
                                ref={(el) => (maxInput = el)}
                                class="field w-28 flex-none"
                                type="text"
                                inputmode="decimal"
                                enterkeyhint="done"
                                placeholder="2"
                                value={lexCur().max}
                                onValueChange={(v) => patch({ max: v })}
                              />
                              <span class="text-footnote text-ink-3">{t("polish.maxUnit")}</span>
                            </div>
                          </div>
                        </Show>

                        <Collapsible open={testOpen()} onOpenChange={setTestOpen} class="flex flex-col gap-2">
                          <CollapsibleTrigger class="polish-test-trigger inline-flex items-center self-start gap-1 py-0.5 text-caption">
                            <Caret class="polish-test-caret w-3 h-3" aria-hidden="true" />
                            <span>{t("polish.testMatch")}</span>
                          </CollapsibleTrigger>
                          <CollapsiblePanel class="polish-test-panel">
                            <div class="polish-test-editor relative h-[84px] rounded-base bg-surface-2 overflow-hidden">
                              <div class="polish-test-backdrop" aria-hidden="true" ref={(el) => (testBackdrop = el)}>
                                <For each={testSegments()}>
                                  {(s) => (s.hit ? <mark class={TEST_MARK_CLS}>{s.text}</mark> : s.text)}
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
                            full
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
                    <p class="tag warn self-start" role="alert">
                      {msg().text()}
                    </p>
                  )}
                </Show>
              </div>

              <div class="modal-foot">
                <Show when={!cur().isNew}>
                  <Button
                    class="btn sm ghost danger"
                    disabled={saving()}
                    onClick={() => {
                      const c = cur()
                      const name =
                        c.kind === "lexicon" ? c.label.trim() || c.pattern : c.label.trim() || t("polish.judgeLabel")
                      const run = () => void removeEditing(c)
                      ask(t("common.confirmDeleteItem", { name }), run)
                    }}
                  >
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
    </>
  )
}
