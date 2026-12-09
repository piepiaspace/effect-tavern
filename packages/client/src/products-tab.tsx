import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import type { Product } from "@effect-tavern/runtime/src/product.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Textarea } from "@ui-sdk/solid/textarea"
import { createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { ask, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { notify } from "./toast.tsx"
import type { Save } from "./layer-tabs.tsx"
import { editedProduct, KIND_LABEL, productKind, type ProductEditDraft, type ProductKind } from "./pack.ts"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"
import { PackDirectory, PackSection, ROW_CLS, usePackEditor } from "./pack-workbench.tsx"

type TheaterFilter = "all" | "demand" | "turn"
const FILTERS: readonly TheaterFilter[] = ["all", "demand", "turn"]

interface EditingProduct extends ProductEditDraft {
  on: boolean
}

const isBuiltIn = (p: Product) => productKind(p) !== "theater"
const sameItems = (a: readonly Product[], b: readonly Product[]) =>
  a.length === b.length && a.every((item, i) => item === b[i])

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
  const ed = usePackEditor<EditingProduct>(packId)
  const { editing, setEditing, formError, setFormError, saving, dlg } = ed

  let editName = ""

  const openNew = () => {
    const trigger: "demand" | "turn" = filter() === "turn" ? "turn" : "demand"
    ed.open({
      id: newId("th"),
      isNew: true,
      kind: "theater",
      label: "",
      trigger,
      text: "",
      on: true,
    })
  }

  const openEdit = (p: Product) => {
    editName = p.label ?? p.id
    ed.open({
      id: p.id,
      isNew: false,
      kind: productKind(p),
      label: p.label ?? p.id,
      trigger: p.trigger ?? "turn",
      text: p.text ?? "",
      ...(p.judge && { judge: p.judge }),
      on: p.on !== false,
    })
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
    if (!d || !d.label.trim() || !d.text.trim()) return
    const finish = ed.beginSave()
    if (!finish) return
    let failed = false
    const ok = await finish(persistDraft().catch(() => ((failed = true), notify.error(t("common.saveFailed")))))
    if (ok && !failed) {
      if (filter() !== "all" && (d.kind !== "theater" || filter() !== d.trigger)) setFilter("all")
      if (query().trim()) setQuery("")
      dlg.close()
    }
  }

  const removeEditing = async (d: EditingProduct) => {
    const finish = ed.beginSave()
    if (!finish) return
    const work = props.onSave((p) => {
      const next = (p.products ?? []).filter((item) => item.id !== d.id)
      const { products: _, ...rest } = p
      return next.length ? { ...rest, products: next } : rest
    })
    let failed = false
    const ok = await finish(work.catch(() => ((failed = true), notify.error(t("common.deleteFailed")))))
    if (ok && !failed) dlg.close()
  }

  const builtIns = createMemo(() => products().filter(isBuiltIn), { equals: sameItems })
  const theaters = createMemo(() => products().filter((p) => !isBuiltIn(p)), { equals: sameItems })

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

  const shownBuiltIns = createMemo(
    () => {
      if (filter() !== "all") return []
      const needle = query().trim().toLowerCase()
      return builtIns().filter((p) => matchesQuery(p, needle))
    },
    { equals: sameItems },
  )

  const shownTheaters = createMemo(
    () => {
      const f = filter()
      const needle = query().trim().toLowerCase()
      return theaters().filter((p) => {
        if (f === "demand" && p.trigger !== "demand") return false
        if (f === "turn" && p.trigger === "demand") return false
        return matchesQuery(p, needle)
      })
    },
    { equals: sameItems },
  )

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
    <>
      <PackDirectory
        label={t("packs.tabProducts")}
        filters={FILTERS}
        filter={filter()}
        onFilter={setFilter}
        filterLabel={filterLabel}
        counts={counts()}
        query={query()}
        onQuery={setQuery}
        addLabel={t("packs.addTheater")}
        onAdd={openNew}
        transfer={
          <TabTransferMenu
            pack={props.pack}
            sections={["products"]}
            canExport={products().length > 0}
            fileTag="products"
            onImported={(id, renamed) => props.onTransferred?.(id, renamed)}
            onNotice={ed.setNotice}
          />
        }
        notice={ed.notice()}
        hasAny={products().length > 0}
        totalShown={totalShown()}
        emptyText={t("packs.noProducts")}
      >
        <PackSection count={shownBuiltIns().length} head={t("packs.builtInProducts")}>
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
                  <span class={ROW_CLS.primary}>{p().label ?? p().id}</span>
                  <span class={ROW_CLS.note}>{p().text ?? ""}</span>
                  <span class={ROW_CLS.meta}>
                    <span class={ROW_CLS.tag}>{kindLabel()}</span>
                  </span>
                </Button>
              )
            }}
          </For>
        </PackSection>

        <PackSection
          count={shownTheaters().length}
          head={filter() === "all" && shownBuiltIns().length > 0 ? t("writing.kindTheater") : undefined}
        >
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
                  <span class={ROW_CLS.primary}>{p().label ?? p().id}</span>
                  <span class={ROW_CLS.note}>{p().text ?? ""}</span>
                  <span class={ROW_CLS.meta}>
                    <span class={ROW_CLS.tag}>
                      {p().trigger === "demand" ? t("packs.onDemand") : t("packs.everyTurn")}
                    </span>
                  </span>
                </Button>
              )
            }}
          </For>
        </PackSection>
      </PackDirectory>

      <Modal
        title={editing()?.isNew ? t("packs.addTheater") : t("packs.editTheater", { name: editName })}
        controller={dlg}
        onClose={ed.onClose}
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
                      ed.onMoved()
                      props.onTransferred?.(props.pack.id, renamed)
                    }}
                    onError={setFormError}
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
              class="polish-modal-form contents"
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
                    <p class="tag warn self-start" role="alert">
                      {msg()}
                    </p>
                  )}
                </Show>
              </div>
              <div class="modal-foot">
                <Show when={!d().isNew}>
                  <Button
                    class="btn sm ghost danger"
                    disabled={saving()}
                    onClick={() => {
                      const item = d()
                      const run = () => void removeEditing(item)
                      ask(t("common.confirmDeleteItem", { name: item.label.trim() || editName || item.id }), run)
                    }}
                  >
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
    </>
  )
}
