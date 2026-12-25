import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import type { Theater } from "@effect-tavern/runtime/src/theater.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Textarea } from "@ui-sdk/solid/textarea"
import { createMemo, createSignal, For, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { ask, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"
import type { Save } from "./layer-tabs.tsx"
import {
  editedProduct,
  isBoundProduct,
  isWiredProduct,
  KIND_LABEL,
  productKind,
  productMode,
  productModeLabel,
  productRole,
  productSlot,
  type ProductBindings,
  type ProductEditDraft,
  type ProductKind,
  type ProductMode,
} from "./pack.ts"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"
import { PackDirectory, PackSection, ROW_CLS, usePackEditor } from "./pack-workbench.tsx"

type TheaterFilter = "all" | ProductMode
const FILTERS: readonly TheaterFilter[] = ["all", "turn", "auto", "manual"]

interface EditingProduct extends ProductEditDraft {
  /** A card's product its code or state relies on: what it is shows as a fact, and a bound one stays on the card. */
  wired?: { role: Key; conditional: boolean; bound: boolean }
}

export type ProductsTabProps =
  | {
      source: "pack"
      pack: Layer
      packs?: readonly Layer[]
      onSave: Save
      onTransferred?: (id: string, renamed: readonly RenamedItem[]) => void
    }
  | {
      source: "card"
      theaters: readonly Theater[]
      card: ProductBindings
      reload: number
      onChange: (edit: (theaters: readonly Theater[]) => readonly Theater[]) => void
    }

const canSaveProduct = (d: ProductEditDraft) =>
  Boolean(d.label.trim() && d.text.trim() && (d.mode !== "auto" || d.judge?.trim()))

const sameItems = (a: readonly Theater[], b: readonly Theater[]) =>
  a.length === b.length && a.every((item, i) => item === b[i])

export const ProductsTab = (props: ProductsTabProps) => {
  const record = createMemo(() => (props.source === "pack" ? props.pack.id : String(props.reload)))
  const products = (): readonly Theater[] => (props.source === "pack" ? props.pack.theaters : props.theaters) ?? []
  const bindings = () => (props.source === "card" ? props.card : undefined)
  const write = async (edit: (list: readonly Theater[]) => readonly Theater[]): Promise<void> => {
    if (props.source === "card") return props.onChange(edit)
    await props.onSave((pack) => {
      const next = edit(pack.theaters ?? [])
      if (next.length) return { ...pack, theaters: next }
      const { theaters: _, ...rest } = pack
      return rest
    })
  }

  const [filter, setFilter] = createSignal<TheaterFilter>("all")
  const [query, setQuery] = createSignal("")
  const ed = usePackEditor<EditingProduct>(record)
  const { editing, setEditing, formError, setFormError, saving, dlg } = ed

  let editName = ""

  const openNew = () => {
    const f = filter()
    const mode: ProductMode = f === "all" ? "manual" : f
    ed.open({
      id: newId("th"),
      isNew: true,
      kind: "theater",
      label: "",
      mode,
      text: "",
      on: true,
    })
  }

  const openEdit = (p: Theater) => {
    editName = p.label ?? p.id
    const card = bindings()
    ed.open({
      id: p.id,
      isNew: false,
      kind: productKind(p),
      label: p.label ?? p.id,
      mode: productMode(p),
      text: p.text ?? "",
      ...(p.judge && { judge: p.judge }),
      on: p.on !== false,
      ...(card &&
        isWiredProduct(p, card) && {
          wired: { role: productRole(p, card), conditional: p.when !== undefined, bound: isBoundProduct(p.id, card) },
        }),
    })
  }

  const persistDraft = async (): Promise<boolean> => {
    const d = editing()
    if (!d || !canSaveProduct(d)) return false
    const { source } = props
    await write((list) => {
      const was = list.find((p) => p.id === d.id)
      const takesKind = !was || productKind(was) !== d.kind
      const next = editedProduct(was, source === "card" && takesKind ? { ...d, id: productSlot(d, list) } : d)
      return d.isNew ? [...list, next] : list.map((p) => (p === was ? next : p))
    })
    return true
  }

  const saveEditor = async () => {
    const d = editing()
    if (!d || !canSaveProduct(d)) return
    const finish = ed.beginSave()
    if (!finish) return
    if (await finish(persistDraft())) {
      if (filter() !== "all" && filter() !== d.mode) setFilter("all")
      if (query().trim()) setQuery("")
      dlg.close()
    }
  }

  const removeEditing = async (d: EditingProduct) => {
    const finish = ed.beginSave("common.deleteFailed")
    if (!finish) return
    const work = write((list) => list.filter((item) => item.id !== d.id))
    if (await finish(work)) dlg.close()
  }

  const counts = createMemo(() => {
    let turn = 0
    let auto = 0
    let manual = 0
    for (const p of products()) {
      const m = productMode(p)
      if (m === "manual") manual++
      else if (m === "auto") auto++
      else turn++
    }
    return { all: products().length, turn, auto, manual }
  })

  const matchesQuery = (p: Theater, needle: string) =>
    !needle ||
    (p.label ?? "").toLowerCase().includes(needle) ||
    p.id.toLowerCase().includes(needle) ||
    (p.text ?? "").toLowerCase().includes(needle) ||
    (p.judge ?? "").toLowerCase().includes(needle)

  const shownTheaters = createMemo(
    () => {
      const f = filter()
      const needle = query().trim().toLowerCase()
      return products().filter((p) => {
        if (f !== "all" && productMode(p) !== f) return false
        return matchesQuery(p, needle)
      })
    },
    { equals: sameItems },
  )

  const totalShown = () => shownTheaters().length

  const filterLabel = (f: TheaterFilter) => (f === "all" ? t("polish.filterAll") : productModeLabel(f))

  const kindOptions = (): readonly Option<ProductKind>[] => [
    { value: "theater", label: t(KIND_LABEL.theater) },
    { value: "composer", label: t(KIND_LABEL.composer) },
  ]

  const triggerOptions = (): readonly Option<ProductMode>[] => [
    { value: "turn", label: productModeLabel("turn") },
    { value: "auto", label: productModeLabel("auto") },
    { value: "manual", label: productModeLabel("manual") },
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
        onAdd={openNew}
        transfer={
          <Show when={props.source === "pack" ? props : undefined}>
            {(packProps) => (
              <TabTransferMenu
                pack={packProps().pack}
                sections={["theaters"]}
                canExport={products().length > 0}
                fileTag="theaters"
                onImported={(id, renamed) => packProps().onTransferred?.(id, renamed)}
                onNotice={ed.setNotice}
              />
            )}
          </Show>
        }
        notice={ed.notice()}
        hasAny={products().length > 0}
        totalShown={totalShown()}
        emptyText={t("packs.noProducts")}
      >
        <PackSection count={shownTheaters().length}>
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
                    <Show when={p().when !== undefined}>
                      <span class={ROW_CLS.tag}>{t("prompts.modeConditional")}</span>
                    </Show>
                    <span class={ROW_CLS.tag}>{t(productRole(p(), bindings()))}</span>
                    <span class={ROW_CLS.tag}>{productModeLabel(productMode(p()))}</span>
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
                <Show when={props.source === "pack" && !d().isNew ? props : undefined}>
                  {(packProps) => (
                    <ItemTransferActions
                      pack={packProps().pack}
                      packs={packProps().packs ?? []}
                      section="theaters"
                      itemId={d().id}
                      itemName={d().label}
                      beforeTransfer={persistDraft}
                      onCopied={(_, renamed) => packProps().onTransferred?.(packProps().pack.id, renamed)}
                      onMoved={(_, renamed) => {
                        ed.onMoved()
                        packProps().onTransferred?.(packProps().pack.id, renamed)
                      }}
                      onError={setFormError}
                    />
                  )}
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
                <div class="mfield">
                  <span>{t("packs.kind")}</span>
                  <Show
                    when={d().wired}
                    fallback={
                      <Segment
                        full
                        label={t("packs.kind")}
                        value={d().kind}
                        options={kindOptions()}
                        onPick={(kind) => setEditing({ ...d(), kind })}
                      />
                    }
                  >
                    {(wired) => (
                      <div class="flex min-w-0 gap-1">
                        <span class="tag">{t(wired().role)}</span>
                        <Show when={wired().conditional}>
                          <span class="tag">{t("prompts.modeConditional")}</span>
                        </Show>
                      </div>
                    )}
                  </Show>
                </div>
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
                <div class="mfield">
                  <span>{t("packs.trigger")}</span>
                  <Segment
                    full
                    label={t("packs.trigger")}
                    value={d().mode}
                    options={triggerOptions()}
                    onPick={(mode) => setEditing({ ...d(), mode })}
                  />
                </div>
                <Show when={d().mode === "auto"}>
                  <div class="mfield">
                    <label for="product-judge">{t("packs.judge")}</label>
                    <Input
                      id="product-judge"
                      class="field"
                      type="text"
                      required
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
                      {msg().text()}
                    </p>
                  )}
                </Show>
              </div>
              <div class="modal-foot">
                <Show when={!d().isNew && !d().wired?.bound}>
                  <Button
                    class="btn sm ghost danger"
                    disabled={saving()}
                    onClick={() => {
                      const item = d()
                      const run = () => void removeEditing(item)
                      ask(
                        t("common.confirmDeleteItem", { name: item.label.trim() || editName || t("prompts.untitled") }),
                        run,
                      )
                    }}
                  >
                    {t("common.delete")}
                  </Button>
                </Show>
                <span class="spacer" />
                <Button class="btn sm ghost" disabled={saving()} onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </Button>
                <Button type="submit" class="btn sm primary" disabled={saving() || !canSaveProduct(d())}>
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
