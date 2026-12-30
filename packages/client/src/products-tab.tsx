import { agentIdOf } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import type { StateSpec } from "@effect-tavern/runtime/src/state.ts"
import {
  theaterInputPhase,
  theaterStateReads,
  type Theater,
  type TheaterInputPhase,
} from "@effect-tavern/runtime/src/theater.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Textarea } from "@ui-sdk/solid/textarea"
import { createMemo, createSignal, For, Show } from "solid-js"
import { BUILTIN, SWEEP, WORLDKEEPER } from "./agents.ts"
import { autosize } from "./autosize.ts"
import { ask, DialogFoot, Field, Menu, Modal, newId, type Option, Segment, Switch } from "./controls.tsx"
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
  productWiring,
  type ProductBindings,
  type ProductEditDraft,
  type ProductKind,
  type ProductMode,
} from "./pack.ts"
import { ItemTransferActions, TabTransferMenu } from "./pack-transfer.tsx"
import { PackDirectory, PackSection, ROW_CLS, SourceField, usePackEditor } from "./pack-workbench.tsx"
import { stateFields } from "./state-fields.ts"
import { StateSection } from "./state-section.tsx"

type ProductFilter = "all" | "state" | ProductMode
const FILTERS: Record<ProductsTabProps["source"], readonly ProductFilter[]> = {
  pack: ["all", "turn", "auto", "manual"],
  card: ["all", "state", "turn", "auto", "manual"],
}

interface EditingProduct extends ProductEditDraft {
  /** A card's product its code or state relies on: what it is shows as a fact, and a bound one stays on the card. */
  wired?: { role: Key; conditional: boolean; bound: boolean }
  /** Its condition and its own shape, which no field edits, held by the kind it was read as: another kind takes another
   *  shape. */
  source?: { kind: ProductKind; held: Pick<Theater, "when" | "schema"> }
}

/** A card's output that reads the state waits for it, whatever was picked. */
const readsState = (d: EditingProduct) => theaterStateReads({ ...d.source?.held, text: d.text }).length > 0
const phaseOf = (d: EditingProduct): TheaterInputPhase => (readsState(d) ? "postState" : d.inputPhase)

type ProductCard = ProductBindings & Pick<Card, "id" | "agents">
/** Whose work an output may be, by role id: the two built-in roles that write one, and the card's own companions. */
const writers = (card: ProductCard): readonly Option<string>[] => [
  ...[WORLDKEEPER, SWEEP].map((id) => ({ value: id, label: t(BUILTIN[id].name) })),
  ...(card.agents ?? [])
    .filter((agent) => agent.works["product"])
    .map((agent) => ({ value: agentIdOf(agent.id, card.id), label: agent.name })),
]
/** A role as the card names it: its own companion by the local name, the one every output has by default by none. */
const writerRef = (card: ProductCard, id: string): string | undefined =>
  id === WORLDKEEPER ? undefined : (card.agents?.find((agent) => agentIdOf(agent.id, card.id) === id)?.id ?? id)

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
      state: StateSpec | undefined
      card: ProductCard
      reload: number
      onChange: (edit: (theaters: readonly Theater[]) => readonly Theater[]) => void
      onState: (edit: (state: StateSpec) => StateSpec) => void
    }

const canSaveProduct = (d: ProductEditDraft) =>
  Boolean(d.label.trim() && d.text.trim() && (d.mode !== "auto" || d.judge?.trim()))

const sameItems = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item, i) => item === b[i])

export const ProductsTab = (props: ProductsTabProps) => {
  const record = createMemo(() => (props.source === "pack" ? props.pack.id : String(props.reload)))
  const products = (): readonly Theater[] => (props.source === "pack" ? props.pack.theaters : props.theaters) ?? []
  const bindings = () => (props.source === "card" ? props.card : undefined)
  const state = createMemo(() => (props.source === "card" ? props.state : undefined))
  const fields = createMemo(() => stateFields(state()))
  const write = async (edit: (list: readonly Theater[]) => readonly Theater[]): Promise<void> => {
    if (props.source === "card") return props.onChange(edit)
    await props.onSave((pack) => {
      const next = edit(pack.theaters ?? [])
      if (next.length) return { ...pack, theaters: next }
      const { theaters: _, ...rest } = pack
      return rest
    })
  }

  const [filter, setFilter] = createSignal<ProductFilter>("all")
  const [query, setQuery] = createSignal("")
  const ed = usePackEditor<EditingProduct>(record)
  const { editing, setEditing, formError, setFormError, saving, dlg } = ed

  let editName = ""

  const openNew = () => {
    const f = filter()
    const mode: ProductMode = f === "all" || f === "state" ? "manual" : f
    ed.open({
      id: newId("th"),
      isNew: true,
      kind: "theater",
      label: "",
      mode,
      text: "",
      inputPhase: "scene",
      on: true,
    })
  }

  const openEdit = (p: Theater) => {
    editName = p.label ?? p.id
    const card = bindings()
    const wiring = productWiring(p)
    ed.open({
      id: p.id,
      isNew: false,
      kind: productKind(p),
      label: p.label ?? p.id,
      mode: productMode(p),
      text: p.text ?? "",
      ...(p.judge && { judge: p.judge }),
      inputPhase: theaterInputPhase(p),
      ...(p.agentRef !== undefined && { agentRef: p.agentRef }),
      on: p.on !== false,
      ...(wiring && { source: { kind: productKind(p), held: wiring } }),
      ...(card &&
        isWiredProduct(p, card) && {
          wired: { role: productRole(p, card), conditional: p.when !== undefined, bound: isBoundProduct(p.id, card) },
        }),
    })
  }

  const persistDraft = async (): Promise<boolean> => {
    const d = editing()
    if (!d || !canSaveProduct(d)) return false
    const inputPhase = props.source === "card" ? phaseOf(d) : d.inputPhase
    await write((list) => {
      const was = list.find((p) => p.id === d.id)
      const next = editedProduct(was, { ...d, inputPhase })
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

  const counts = createMemo(
    () => {
      let turn = 0
      let auto = 0
      let manual = 0
      for (const p of products()) {
        const m = productMode(p)
        if (m === "manual") manual++
        else if (m === "auto") auto++
        else turn++
      }
      return { all: fields().length + products().length, state: fields().length, turn, auto, manual }
    },
    { equals: (a, b) => FILTERS.card.every((f) => a[f] === b[f]) },
  )

  const needle = createMemo(() => query().trim().toLowerCase())
  const matchesQuery = (...texts: (string | undefined)[]) =>
    !needle() || texts.some((text) => text?.toLowerCase().includes(needle()))

  const shownTheaters = createMemo(
    () => {
      const f = filter()
      return products().filter(
        (p) => (f === "all" || productMode(p) === f) && matchesQuery(p.label, p.id, p.text, p.judge),
      )
    },
    { equals: sameItems },
  )
  const shownFields = createMemo(
    () =>
      filter() === "all" || filter() === "state" ? fields().filter((f) => matchesQuery(f.name, f.path, f.prompt)) : [],
    { equals: sameItems },
  )

  const totalShown = () => shownFields().length + shownTheaters().length

  const filterLabel = (f: ProductFilter) =>
    f === "all" ? t("polish.filterAll") : f === "state" ? t("workshop.stateSection") : productModeLabel(f)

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
        label={t(props.source === "card" ? "workshop.tabProducts" : "packs.tabProducts")}
        filters={FILTERS[props.source]}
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
        hasAny={counts().all > 0}
        totalShown={totalShown()}
        emptyText={t(props.source === "card" ? "workshop.noProducts" : "packs.noProducts")}
      >
        <Show when={props.source === "card" ? props : undefined}>
          {(card) => <StateSection fields={shownFields()} record={record()} onState={(edit) => card().onState(edit)} />}
        </Show>
        <PackSection count={shownTheaters().length} head={props.source === "card" ? t("packs.tabProducts") : undefined}>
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
                    <Show when={p().when === undefined && theaterInputPhase(p()) === "postState"}>
                      <span class={ROW_CLS.tag}>{t("packs.afterState")}</span>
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
                <Field label={t("packs.kind")}>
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
                </Field>
                <Field label={t("writing.name")} for="product-label">
                  <Input
                    id="product-label"
                    class="field"
                    type="text"
                    required
                    enterkeyhint="next"
                    value={d().label}
                    onValueChange={(label) => setEditing({ ...d(), label })}
                  />
                </Field>
                <Field label={t("packs.trigger")}>
                  <Segment
                    full
                    label={t("packs.trigger")}
                    value={d().mode}
                    options={triggerOptions()}
                    onPick={(mode) => setEditing({ ...d(), mode })}
                  />
                </Field>
                <Show when={d().mode === "auto"}>
                  <Field label={t("packs.judge")} for="product-judge">
                    <Input
                      id="product-judge"
                      class="field"
                      type="text"
                      required
                      enterkeyhint="done"
                      value={d().judge ?? ""}
                      onValueChange={(judge) => setEditing({ ...d(), judge })}
                    />
                  </Field>
                </Show>
                <Show when={props.source === "card" ? props.card : undefined}>
                  {(card) => (
                    <>
                      <Field label={t("packs.timing")}>
                        <Segment
                          full
                          label={t("packs.timing")}
                          value={phaseOf(d())}
                          options={[
                            { value: "scene", label: t("packs.withProse"), disabled: readsState(d()) },
                            { value: "postState", label: t("packs.afterState") },
                          ]}
                          onPick={(inputPhase) => setEditing({ ...d(), inputPhase })}
                        />
                      </Field>
                      <Field label={t("packs.writer")}>
                        <Menu
                          label={t("packs.writer")}
                          value={agentIdOf(d().agentRef ?? WORLDKEEPER, card().id)}
                          options={writers(card())}
                          placeholder={d().agentRef}
                          onPick={(id) => setEditing({ ...d(), agentRef: writerRef(card(), id) })}
                        />
                      </Field>
                    </>
                  )}
                </Show>
                <Field label={t("packs.prompt")} for="product-prompt">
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
                </Field>
                <Show when={d().source?.kind === d().kind && d().source}>
                  {(source) => <SourceField label={t("packs.wiring")} text={JSON.stringify(source().held, null, 2)} />}
                </Show>
                <Show when={formError()}>
                  {(msg) => (
                    <p class="warn" role="alert">
                      {msg().text()}
                    </p>
                  )}
                </Show>
              </div>
              <DialogFoot
                held={saving()}
                onCancel={() => dlg.close()}
                start={
                  <Show when={!d().isNew && !d().wired?.bound}>
                    <Button
                      class="btn ghost danger"
                      disabled={saving()}
                      onClick={() => {
                        const item = d()
                        const run = () => void removeEditing(item)
                        ask(
                          t("common.confirmDeleteItem", {
                            name: item.label.trim() || editName || t("prompts.untitled"),
                          }),
                          run,
                        )
                      }}
                    >
                      {t("common.delete")}
                    </Button>
                  </Show>
                }
              >
                <Button type="submit" class="btn primary" disabled={saving() || !canSaveProduct(d())}>
                  {t("common.save")}
                </Button>
              </DialogFoot>
            </form>
          )}
        </Show>
      </Modal>
    </>
  )
}
