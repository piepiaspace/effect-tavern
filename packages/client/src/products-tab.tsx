import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import type { Product } from "@effect-tavern/runtime/src/product.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Textarea } from "@ui-sdk/solid/textarea"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { blurField, dialogHandle, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Close, Clue, Plus } from "./icons.tsx"
import type { Save } from "./layer-tabs.tsx"
import { editedProduct, KIND_LABEL, productKind, type ProductEditDraft, type ProductKind } from "./pack.ts"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"

type TheaterFilter = "all" | "demand" | "turn"
const FILTERS: readonly TheaterFilter[] = ["all", "demand", "turn"]

interface EditingProduct extends ProductEditDraft {
  on: boolean
}

const isBuiltIn = (p: Product) => productKind(p) !== "theater"

export const ProductsTab = (props: {
  pack: Layer
  packs?: readonly Layer[]
  onSave: Save
  onTransferred?: (id: string, renamed: readonly RenamedItem[]) => void
}) => {
  const packId = createMemo(() => props.pack.id)
  const products = (): readonly Product[] => props.pack.products ?? []

  const [filter, setFilter] = createSignal<TheaterFilter>("all")
  const [query, setQuery] = createSignal("")
  const [notice, setNotice] = createSignal<{ text: string; error?: boolean } | null>(null)
  const [editing, setEditing] = createSignal<EditingProduct | null>(null)
  const [formError, setFormError] = createSignal<string | null>(null)
  const [saving, setSaving] = createSignal(false)
  const dlg = dialogHandle()

  let editorEpoch = 0
  let editName = ""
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

  const openNew = () => {
    editorEpoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    const trigger: "demand" | "turn" = filter() === "turn" ? "turn" : "demand"
    setEditing({
      id: newId("th"),
      isNew: true,
      kind: "theater",
      label: "",
      trigger,
      text: "",
      on: true,
    })
    void dlg.open()
  }

  const openEdit = (p: Product) => {
    editorEpoch++
    blurField()
    setNotice(null)
    setFormError(null)
    setSaving(false)
    editName = p.label ?? p.id
    setEditing({
      id: p.id,
      isNew: false,
      kind: productKind(p),
      label: p.label ?? p.id,
      trigger: p.trigger ?? "turn",
      text: p.text ?? "",
      ...(p.judge && { judge: p.judge }),
      on: p.on !== false,
    })
    void dlg.open()
  }

  const persistDraft = async (): Promise<boolean> => {
    const d = editing()
    if (!d || !d.label.trim() || !d.text.trim()) return false
    await props.onSave((pack) => {
      const list = pack.products ?? []
      const base = editedProduct(
        list.find((p) => p.id === d.id),
        d,
      )
      const item: Product = { ...base, on: d.on }
      return { ...pack, products: d.isNew ? [...list, item] : list.map((p) => (p.id === d.id ? item : p)) }
    })
    return true
  }

  const saveEditor = async () => {
    const d = editing()
    if (!d || saving() || !d.label.trim() || !d.text.trim()) return
    const epoch = editorEpoch
    setFormError(null)
    setSaving(true)
    try {
      await persistDraft()
      if (epoch === editorEpoch) {
        if (filter() !== "all" && (d.kind !== "theater" || filter() !== d.trigger)) setFilter("all")
        if (query().trim()) setQuery("")
        dlg.close()
      }
    } catch {
      if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
    } finally {
      if (epoch === editorEpoch) setSaving(false)
    }
  }

  const removeEditing = async () => {
    const d = editing()
    if (!d || d.isNew || saving()) return
    const epoch = editorEpoch
    setFormError(null)
    setSaving(true)
    try {
      await props.onSave((p) => {
        const next = (p.products ?? []).filter((item) => item.id !== d.id)
        const { products: _, ...rest } = p
        return next.length ? { ...rest, products: next } : rest
      })
      if (epoch === editorEpoch) dlg.close()
    } catch {
      if (epoch === editorEpoch) setFormError(t("writing.saveFailed"))
    } finally {
      if (epoch === editorEpoch) setSaving(false)
    }
  }

  const builtIns = createMemo(() => products().filter(isBuiltIn))
  const theaters = createMemo(() => products().filter((p) => !isBuiltIn(p)))

  const counts = createMemo(() => {
    let demand = 0
    let turn = 0
    for (const p of theaters()) {
      if (p.trigger === "demand") demand++
      else turn++
    }
    return { all: products().length, demand, turn }
  })

  const matchesQuery = (p: Product, needle: string) =>
    !needle ||
    (p.label ?? "").toLowerCase().includes(needle) ||
    p.id.toLowerCase().includes(needle) ||
    (p.text ?? "").toLowerCase().includes(needle)

  const shownBuiltIns = createMemo(() => {
    if (filter() !== "all") return []
    const needle = query().trim().toLowerCase()
    return builtIns().filter((p) => matchesQuery(p, needle))
  })

  const shownTheaters = createMemo(() => {
    const f = filter()
    const needle = query().trim().toLowerCase()
    return theaters().filter((p) => {
      if (f === "demand" && p.trigger !== "demand") return false
      if (f === "turn" && p.trigger === "demand") return false
      return matchesQuery(p, needle)
    })
  })

  const totalShown = () => shownBuiltIns().length + shownTheaters().length

  const filterLabel = (f: TheaterFilter) =>
    f === "all" ? t("polish.filterAll") : f === "demand" ? t("packs.onDemand") : t("packs.everyTurn")

  const kindOptions = (): readonly Option<ProductKind>[] => [
    { value: "theater", label: t(KIND_LABEL.theater) },
    { value: "composer", label: t(KIND_LABEL.composer) },
    { value: "chronicle", label: t(KIND_LABEL.chronicle) },
  ]

  const triggerOptions = (): readonly Option<"demand" | "turn">[] => [
    { value: "demand", label: t("packs.onDemand") },
    { value: "turn", label: t("packs.everyTurn") },
  ]

  return (
    <section class="wpanel polish-panel" role="tabpanel" aria-label={t("packs.tabProducts")}>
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
              aria-label={t("writing.searchEntries")}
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
              <span>{t("packs.addTheater")}</span>
            </Button>
            <TabTransferMenu
              pack={props.pack}
              sections={["products"]}
              canExport={products().length > 0}
              fileTag="products"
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
            when={products().length > 0}
            fallback={
              <div class="polish-empty">
                <p>{t("packs.noProducts")}</p>
              </div>
            }
          >
            <Show when={totalShown() > 0} fallback={<p class="polish-no-match">{t("prompts.noMatch")}</p>}>
              <Show when={shownBuiltIns().length > 0}>
                <div class="polish-section">
                  <div class="polish-section-head">
                    <span>{t("packs.builtInProducts")}</span>
                    <span class="mono">{shownBuiltIns().length}</span>
                  </div>
                  <div class="polish-list">
                    <For each={shownBuiltIns()} keyed={(p) => p.id}>
                      {(p) => {
                        const off = () => p().on === false
                        const kindLabel = () => t(KIND_LABEL[productKind(p())])
                        return (
                          <Button
                            class="polish-row"
                            aria-label={t("packs.editTheater", { name: p().label ?? p().id })}
                            data-pack-item={p().id}
                            data-off={off() ? "true" : undefined}
                            onClick={() => openEdit(p())}
                          >
                            <span class="polish-row-primary">{p().label ?? p().id}</span>
                            <span class="polish-row-note">{p().text ?? ""}</span>
                            <span class="polish-row-meta">
                              <span class="polish-meta-tag">{kindLabel()}</span>
                            </span>
                          </Button>
                        )
                      }}
                    </For>
                  </div>
                </div>
              </Show>

              <Show when={shownTheaters().length > 0}>
                <div class="polish-section">
                  <Show when={filter() === "all" && shownBuiltIns().length > 0}>
                    <div class="polish-section-head">
                      <span>{t("writing.kindTheater")}</span>
                      <span class="mono">{shownTheaters().length}</span>
                    </div>
                  </Show>
                  <div class="polish-list">
                    <For each={shownTheaters()} keyed={(p) => p.id}>
                      {(p) => {
                        const off = () => p().on === false
                        return (
                          <Button
                            class="polish-row"
                            aria-label={t("packs.editTheater", { name: p().label ?? p().id })}
                            data-pack-item={p().id}
                            data-off={off() ? "true" : undefined}
                            onClick={() => openEdit(p())}
                          >
                            <span class="polish-row-primary">{p().label ?? p().id}</span>
                            <span class="polish-row-note">{p().text ?? ""}</span>
                            <span class="polish-row-meta">
                              <span class="polish-meta-tag">
                                {p().trigger === "demand" ? t("packs.onDemand") : t("packs.everyTurn")}
                              </span>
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
        title={editing()?.isNew ? t("packs.addTheater") : t("packs.editTheater", { name: editName })}
        controller={dlg}
        onClose={() => {
          editorEpoch++
          setEditing(null)
          setFormError(null)
          setSaving(false)
        }}
        extra={
          <Show when={editing()}>
            {(d) => (
              <>
                <Show when={!d().isNew}>
                  <ItemTransferActions
                    pack={props.pack}
                    packs={props.packs ?? []}
                    section="products"
                    itemId={d().id}
                    itemName={d().label}
                    beforeTransfer={persistDraft}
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
                  on={d().on}
                  onFlip={() => setEditing((prev) => (prev ? { ...prev, on: !prev.on } : prev))}
                />
              </>
            )}
          </Show>
        }
      >
        <Show when={editing()}>
          {(d) => (
            <form
              class="polish-modal-form"
              novalidate
              onSubmit={(e) => {
                e.preventDefault()
                void saveEditor()
              }}
            >
              <div class="modal-body">
                <Show when={d().isNew}>
                  <div class="mfield">
                    <span>{t("packs.kind")}</span>
                    <Segment
                      label={t("packs.kind")}
                      value={d().kind}
                      options={kindOptions()}
                      onPick={(kind) => setEditing({ ...d(), kind })}
                    />
                  </div>
                </Show>
                <div class="mfield">
                  <label for="product-label">{t("writing.name")}</label>
                  <Input
                    id="product-label"
                    class="field"
                    type="text"
                    required
                    enterkeyhint="next"
                    value={d().label}
                    onValueChange={(label) => setEditing({ ...d(), label })}
                  />
                </div>
                <Show when={d().kind === "theater"}>
                  <div class="mfield">
                    <span>{t("packs.trigger")}</span>
                    <Segment
                      label={t("packs.trigger")}
                      value={d().trigger}
                      options={triggerOptions()}
                      onPick={(trigger) => setEditing({ ...d(), trigger })}
                    />
                  </div>
                </Show>
                <Show when={d().kind === "composer" || (d().kind === "theater" && d().trigger === "turn")}>
                  <div class="mfield">
                    <label for="product-judge">{t("packs.judge")}</label>
                    <Input
                      id="product-judge"
                      class="field"
                      type="text"
                      enterkeyhint="done"
                      value={d().judge ?? ""}
                      onValueChange={(judge) => setEditing({ ...d(), judge })}
                    />
                  </div>
                </Show>
                <div class="mfield">
                  <label for="product-prompt">{t("packs.prompt")}</label>
                  <div class="field-well polish-judge-well">
                    <Textarea
                      id="product-prompt"
                      rows={6}
                      required
                      value={d().text}
                      ref={(el) => autosize(() => d().text)(el)}
                      onValueChange={(text) => setEditing({ ...d(), text })}
                    />
                  </div>
                </div>
                <Show when={formError()}>
                  {(msg) => (
                    <p class="tag warn polish-form-error" role="alert">
                      {msg()}
                    </p>
                  )}
                </Show>
              </div>
              <div class="modal-foot">
                <Show when={!d().isNew}>
                  <Button class="btn sm ghost danger" disabled={saving()} onClick={() => void removeEditing()}>
                    {t("common.delete")}
                  </Button>
                </Show>
                <span class="spacer" />
                <Button class="btn sm ghost" disabled={saving()} onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  class="btn sm primary"
                  disabled={saving() || !d().label.trim() || !d().text.trim()}
                >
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
