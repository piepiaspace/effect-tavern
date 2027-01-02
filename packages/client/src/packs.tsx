import type { PackId } from "@effect-tavern/runtime/src/ids.ts"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
// Settings → 写作包: every pack is one row
// shape (`Layer`) in one full-height workbench (提示词, 润色禁词, 小剧场, 快捷输入). One pack may
// be the install's default (starred, as a persona is). Every edit is one `PUT /packs/<id>` and a re-read of the active
// card.
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import { createStarterPack } from "@effect-tavern/runtime/src/starter-pack.ts"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { read } from "./bridge.ts"
import { PackImport, slotNotice } from "./pack-transfer.tsx"
import { Notice, type PackNotice } from "./pack-workbench.tsx"
import type { RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import { CheckpointControl, CheckpointLockout } from "./checkpoint-control.tsx"
import { heldAsset } from "./held-assets.ts"
import { ask, blurField, DetailEmpty, Name, newId, TextInput, ToList, type Pane } from "./controls.tsx"
import { Copy, Export, Package, Plus, Star, StarFill, Trash } from "./icons.tsx"
import { packHoles, serializePack, withPackName } from "./pack.ts"
import { packs, type Pack } from "./library.ts"
import { leaveInput, type Save } from "./layer-tabs.tsx"
import { InputsTab } from "./inputs-tab.tsx"
import { PolishTab } from "./polish-tab.tsx"
import { ProductsTab } from "./products-tab.tsx"
import { PromptsTab } from "./prompts-tab.tsx"
import { type Key, t } from "./i18n.ts"
import { pendingTable } from "./pending.ts"
import { notify } from "./toast.tsx"
import { createTyped } from "./typed.ts"
import { Tip } from "./tooltip.tsx"
import { deletePack, forkPack, pendingPackWrite, putPack, saveFile } from "./wire.ts"
import { packNavigation, takePackTarget, type PackTab } from "./settings-navigation.ts"
export const PACK_TABS: [PackTab, Key][] = [
  ["prompts", "prompts.tab"],
  ["lexicon", "packs.lexicon"],
  ["products", "packs.tabProducts"],
  ["inputs", "writing.tabInputs"],
]

/** ArrowUp and ArrowDown walk the rows; Enter or a press opens the one in focus. */
const stepRows = (e: KeyboardEvent & { currentTarget: HTMLElement }) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(".p-row")]
  const at = rows.findIndex((row) => row === document.activeElement)
  if (at < 0) return
  e.preventDefault()
  rows[at + (e.key === "ArrowDown" ? 1 : -1)]?.focus()
}

export const Packs = (props: Pane) => {
  const list = read(packs)
  const pack = () => list().find((p) => p.id === props.picked) ?? list()[0]
  const [tab, setTab] = createSignal<PackTab>("prompts")
  const packId = createMemo(() => pack()?.id)
  const [notice, setNotice] = createSignal<(PackNotice & { id: string }) | null>(() => (packId(), null))
  const showRenamedSlots = (id: string, renamed: readonly RenamedItem[]) => {
    const slots = slotNotice(renamed)
    setNotice(slots && { id, ...slots })
  }
  let detail!: HTMLElement
  const [focusPrompt, setFocusPrompt] = createSignal<{ id: string; seq: number }>()
  let focusSeq = 0
  createEffect(
    () => [packNavigation(), pack()?.id] as const,
    ([, id]) => {
      const target = takePackTarget(id)
      if (!target) return
      setTab(target.tab)
      const item = target.itemId
      if (target.tab === "prompts" && item) {
        setFocusPrompt({ id: item, seq: ++focusSeq })
      } else if (item) {
        requestAnimationFrame(() => {
          if (detail.isConnected && pack()?.id === id && tab() === target.tab) {
            detail.querySelector<HTMLElement>(`[data-pack-item="${CSS.escape(item)}"]`)?.focus()
          }
        })
      }
    },
  )
  const [promptReload, setPromptReload] = createSignal(0)
  const defaultPending = pendingTable<string | null>()
  const activeDefaultId = () => defaultPending.shown("default", list().find((x) => x.default)?.id ?? null)
  const isDefault = (p: Pack) => activeDefaultId() === p.id

  const savePack = (id: PackId, edit: (p: Pack) => Pack) => putPack(id, edit)
  /** The fields whose last save failed and which still show its words, by pack. */
  const failed = new Set<string>()
  const saveField = async (id: PackId, field: string, edit: (p: Pack) => Pack) => {
    const key = `${id}:${field}`
    failed.delete(key)
    try {
      await savePack(id, edit)
    } catch (error) {
      failed.add(key)
      throw error
    }
  }
  /** Every field shows the shelf's words again, and nothing said of a failed save stands. */
  const reloaded = () => {
    failed.clear()
    setNotice(null)
    setPromptReload((n) => n + 1)
  }
  const toggleDefault = async (p: Pack) => {
    blurField()
    const next = !isDefault(p)
    const ok = await defaultPending.ask("default", next ? p.id : null, () =>
      savePack(p.id, (x) => ({ ...x, default: next })),
    )
    if (!ok) notify.error(t("common.saveFailed"))
  }
  const create = async () => {
    blurField()
    const id = newId("pack")
    try {
      await savePack(id, () => ({ id, name: uniqueAssetName(list(), t("packs.newPack")) }))
      props.onPick(id)
    } catch {
      notify.error(t("common.saveFailed"))
    }
  }
  const loadStarter = async () => {
    blurField()
    const id = newId("pack")
    const starter = createStarterPack(id)
    try {
      await savePack(id, () => ({ ...starter, name: uniqueAssetName(list(), starter.name) }))
      props.onPick(id)
    } catch {
      notify.error(t("common.saveFailed"))
    }
  }
  const exportPack = async (id: string) => {
    blurField()
    try {
      await pendingPackWrite()
      const latest = list().find((x) => x.id === id)
      if (latest)
        await saveFile(new Blob([serializePack(latest)], { type: "application/json" }), `${latest.name}.pack.json`)
    } catch {
      setNotice({ id, text: () => t("packs.exportFailed"), error: true })
    }
  }
  const fork = async (id: PackId) => {
    blurField()
    try {
      const copy = await forkPack(id)
      props.onPick(copy.id)
    } catch {
      setNotice({ id, text: () => t("writing.forkFailed"), error: true })
    }
  }

  return (
    <>
      <aside class="master-card" aria-label={t("settings.packs")}>
        <div class="master-list scroller top" onKeyDown={stepRows}>
          <For each={list()} keyed={(x) => x.id}>
            {(x) => (
              <button
                type="button"
                class="p-row"
                aria-selected={x().id === pack()?.id ? "true" : "false"}
                onClick={() => (blurField(), props.onPick(x().id))}
              >
                <span class="p-name">{x().name}</span>
                <Show when={isDefault(x())}>
                  <StarFill class="p-mark" aria-label={t("packs.defaultPack")} />
                </Show>
              </button>
            )}
          </For>
        </div>
        <div class="master-foot pack-foot flex flex-wrap items-center gap-2">
          <button type="button" class="btn" onClick={() => void create()}>
            <Plus /> <span>{t("packs.newPack")}</span>
          </button>
          <Tip label={t("packs.loadStarter")} class="icon boxed" onClick={() => void loadStarter()}>
            <Package />
          </Tip>
          <PackImport
            packs={list()}
            onImported={(id, renamed) => {
              props.onPick(id)
              showRenamedSlots(id, renamed)
            }}
          />
        </div>
      </aside>
      <section ref={(el) => (detail = el)} class="detail-card pack-detail-card" aria-label={t("settings.packs")}>
        <Show
          when={pack()}
          fallback={
            <DetailEmpty
              title={t("settings.packs")}
              message={t("packs.noPacks")}
              action={t("packs.newPack")}
              backLabel={props.backLabel}
              onBack={props.onBack}
              onAction={() => void create()}
            />
          }
        >
          {(p) => {
            const holes = () => packHoles(p())
            const held = () => heldAsset("pack", p().id) !== undefined
            const save: Save = (edit) => savePack(p().id, edit)
            return (
              <Tabs class="pack-tabs contents" value={tab()} onValueChange={(v) => v && (blurField(), setTab(v))}>
                <header class="detail-header pack-detail-header flex-wrap">
                  <ToList onBack={() => (blurField(), props.onBack())} />
                  <Name
                    record={`${p().id}:${promptReload()}`}
                    value={p().name}
                    label={t("packs.packName")}
                    inert={held()}
                    onCommit={(name) => saveField(p().id, "name", (x) => ({ ...x, name }))}
                    onFailed={() => notify.error(t("common.saveFailed"))}
                  />
                  <span class="spacer" />
                  <TabsList class="wtabs" aria-label={t("writing.sections")}>
                    <For each={PACK_TABS} keyed={(row) => row[0]}>
                      {(row) => <TabsTab value={row()[0]}>{t(row()[1])}</TabsTab>}
                    </For>
                  </TabsList>
                  <Tip label={t("packs.fork")} class="icon sm" onClick={() => void fork(p().id)}>
                    <Copy aria-hidden="true" />
                  </Tip>
                  <CheckpointControl
                    kind="pack"
                    id={p().id}
                    watch={p()}
                    unsaved={() => [...failed].some((key) => key.startsWith(`${p().id}:`))}
                    onReload={reloaded}
                  />
                  <Tip
                    label={t("packs.defaultPack")}
                    class="icon sm"
                    aria-pressed={isDefault(p()) ? "true" : "false"}
                    onClick={() => void toggleDefault(p())}
                  >
                    <Show when={isDefault(p())} fallback={<Star aria-hidden="true" />}>
                      <StarFill aria-hidden="true" />
                    </Show>
                  </Tip>
                  <Tip label={t("common.export")} class="icon sm" onClick={() => void exportPack(p().id)}>
                    <Export />
                  </Tip>
                  <Tip
                    label={t("packs.deletePack")}
                    class="icon sm"
                    onClick={() => (
                      blurField(),
                      ask(
                        t("packs.confirmDelete", { name: p().name }),
                        () => void deletePack(p().id).catch(() => notify.error(t("common.deleteFailed"))),
                      )
                    )}
                  >
                    <Trash />
                  </Tip>
                </header>

                <CheckpointLockout kind="pack" id={p().id} class="mx-4 mt-2" />
                <Show when={notice()?.id === p().id && notice()}>
                  {(n) => (
                    <div class="workbench-notice">
                      <Notice of={n()} />
                    </div>
                  )}
                </Show>
                <Show when={holes().length > 0}>
                  <div class="wmount" inert={held()}>
                    <div class="wmount-row">
                      <span class="wmount-label">{t("packs.names")}</span>
                      <For each={holes()} keyed={(k) => k}>
                        {(k) => {
                          const value = createTyped({
                            record: () => `${p().id}:${promptReload()}`,
                            saved: () => p().names?.[k()] ?? "",
                            write: (text) => {
                              const key = k()
                              return saveField(p().id, `names.${key}`, (x) => withPackName(x, key, text))
                            },
                            failed: () => notify.error(t("common.saveFailed")),
                          })
                          return (
                            <label class="name-chip">
                              <span class="hole-key">{`{{${k()}}}`}</span>
                              <TextInput
                                bare
                                enterkeyhint="done"
                                value={value.text()}
                                placeholder={t("packs.defaultValue")}
                                aria-label={k()}
                                onInput={value.onInput}
                                onChange={value.onChange}
                                onBlur={value.onBlur}
                                onKeyDown={leaveInput}
                              />
                            </label>
                          )
                        }}
                      </For>
                    </div>
                  </div>
                </Show>

                <TabsPanel
                  value="prompts"
                  class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden"
                  inert={held()}
                >
                  <Show when={tab() === "prompts" && p().id} keyed>
                    {(id) => {
                      onCleanup(() => failed.delete(`${id}:prompts`)) // its unsaved words go with it
                      return (
                        <PromptsTab
                          source="pack"
                          pack={p()}
                          packs={list()}
                          reload={promptReload()}
                          focusItem={focusPrompt()}
                          onSave={(edit) => saveField(id, "prompts", edit)}
                          onTransferred={showRenamedSlots}
                        />
                      )
                    }}
                  </Show>
                </TabsPanel>
                <TabsPanel
                  value="lexicon"
                  class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden"
                  inert={held()}
                >
                  <Show when={tab() === "lexicon"}>
                    <PolishTab pack={p()} packs={list()} onSave={save} onTransferred={showRenamedSlots} />
                  </Show>
                </TabsPanel>
                <TabsPanel
                  value="products"
                  class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden"
                  inert={held()}
                >
                  <Show when={tab() === "products"}>
                    <ProductsTab
                      source="pack"
                      pack={p()}
                      packs={list()}
                      onSave={save}
                      onTransferred={showRenamedSlots}
                    />
                  </Show>
                </TabsPanel>
                <TabsPanel
                  value="inputs"
                  class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden"
                  inert={held()}
                >
                  <Show when={tab() === "inputs"}>
                    <InputsTab pack={p()} packs={list()} onSave={save} onTransferred={showRenamedSlots} />
                  </Show>
                </TabsPanel>
              </Tabs>
            )
          }}
        </Show>
      </section>
    </>
  )
}
