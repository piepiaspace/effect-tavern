import type { PackId } from "@effect-tavern/runtime/src/ids.ts"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
// Settings → 写作包: every pack is one row
// shape (`Layer`) in one full-height workbench (提示词, 润色禁词, 小剧场, 快捷输入). One pack may
// be the install's default (starred, as a persona is). Every edit is one `PUT /packs/<id>` and a re-read of the active
// card.
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import { createStarterPack } from "@effect-tavern/runtime/src/starter-pack.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { PackImport, slotNotice } from "./pack-transfer.tsx"
import { CheckpointControl } from "./checkpoint-control.tsx"
import { ask, blurField, Name, newId, ToList, type Pane } from "./controls.tsx"
import { Copy, Export, Package, Plus, Star, StarFill, Trash } from "./icons.tsx"
import { packHoles, serializePack, withPackName } from "./pack.ts"
import { cards, cardTitle, isFreeChat, locals, packs, type Pack } from "./store.ts"
import { leaveInput, type Save } from "./layer-tabs.tsx"
import { InputsTab } from "./inputs-tab.tsx"
import { PolishTab } from "./polish-tab.tsx"
import { ProductsTab } from "./products-tab.tsx"
import { PromptsTab } from "./prompts-tab.tsx"
import { type Key, t } from "./i18n.ts"
import { pendingTable } from "./pending.ts"
import { notify } from "./toast.tsx"
import { deletePack, forkPack, pendingPackWrite, putPack, saveFile } from "./wire.ts"

import { packNavigation, takePackTarget, type PackTab } from "./settings-navigation.ts"
const PACK_TABS: [PackTab, Key][] = [
  ["prompts", "prompts.tab"],
  ["lexicon", "packs.lexicon"],
  ["products", "packs.tabProducts"],
  ["inputs", "writing.tabInputs"],
]

export const Packs = (props: Pane) => {
  const list = read(packs)
  const allLocals = read(locals)
  const known = read(cards)
  const pack = () => list().find((p) => p.id === props.picked) ?? list()[0]
  const [tab, setTab] = createSignal<PackTab>("prompts")
  const packId = createMemo(() => pack()?.id)
  const [notice, setNotice] = createSignal<{ id: string; text: string; error?: boolean }>(() => ({
    id: packId() ?? "",
    text: "",
  }))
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

  /** Shelf cards that explicitly select this pack for new stories. */
  const cardsByPack = createMemo(() => {
    const by = new Map<string, string[]>()
    for (const [cid, loc] of Object.entries(allLocals())) {
      if (isFreeChat(cid, known())) continue
      const title = cardTitle(known().find((x) => x.id === cid) ?? cid, known())
      if (loc.pack) by.set(loc.pack, [...(by.get(loc.pack) ?? []), title])
    }
    return by
  })
  const onCards = (id: string) => cardsByPack().get(id) ?? []

  const savePack = (id: PackId, edit: (p: Pack) => Pack) => putPack(id, edit)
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
      setNotice({ id, text: t("packs.exportFailed"), error: true })
    }
  }

  return (
    <>
      <aside class="master-card" aria-label={t("settings.packs")}>
        <div class="master-list scroller top">
          <For each={list()} keyed={(x) => x.id}>
            {(x) => (
              <button
                type="button"
                class="p-row"
                aria-selected={x().id === pack()?.id ? "true" : "false"}
                onClick={() => (blurField(), props.onPick(x().id))}
              >
                <span class="p-name">{x().name}</span>
                <For each={onCards(x().id)}>{(c) => <span class="tag clip">{c}</span>}</For>
                <Show when={isDefault(x())}>
                  <StarFill class="p-mark" aria-label={t("packs.defaultPack")} />
                </Show>
              </button>
            )}
          </For>
        </div>
        <div class="master-foot pack-foot flex items-center gap-2">
          <button type="button" class="btn" onClick={() => void create()}>
            <Plus /> <span>{t("packs.newPack")}</span>
          </button>
          <button
            type="button"
            class="icon boxed"
            aria-label={t("packs.loadStarter")}
            onClick={() => void loadStarter()}
          >
            <Package />
          </button>
          <PackImport
            packs={list()}
            onImported={(id, renamed) => {
              props.onPick(id)
              setNotice({ id, text: slotNotice(renamed) })
            }}
          />
        </div>
      </aside>
      <section ref={(el) => (detail = el)} class="detail-card pack-detail-card" aria-label={t("settings.packs")}>
        <Show when={pack()} fallback={<div class="empty">{t("packs.noPacks")}</div>}>
          {(p) => {
            const holes = () => packHoles(p())
            const save: Save = (edit) => savePack(p().id, edit)
            return (
              <Tabs class="pack-tabs contents" value={tab()} onValueChange={(v) => v && (blurField(), setTab(v))}>
                <header class="detail-header pack-detail-header flex-wrap">
                  <ToList onBack={() => (blurField(), props.onBack())} />
                  <Name
                    value={p().name}
                    label={t("packs.packName")}
                    onCommit={(name) =>
                      void savePack(p().id, (x) => ({ ...x, name })).catch(() => notify.error(t("common.saveFailed")))
                    }
                  />
                  <For each={onCards(p().id)}>{(c) => <span class="tag clip">{c}</span>}</For>
                  <span class="spacer" />
                  <TabsList class="wtabs" aria-label={t("writing.sections")}>
                    <For each={PACK_TABS} keyed={(row) => row[0]}>
                      {(row) => <TabsTab value={row()[0]}>{t(row()[1])}</TabsTab>}
                    </For>
                  </TabsList>
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("packs.fork")}
                    title={t("packs.fork")}
                    onClick={async () => {
                      blurField()
                      const id = p().id
                      try {
                        const copy = await forkPack(id)
                        props.onPick(copy.id)
                      } catch {
                        setNotice({ id, text: t("writing.forkFailed"), error: true })
                      }
                    }}
                  >
                    <Copy aria-hidden="true" />
                  </button>
                  <CheckpointControl
                    kind="pack"
                    id={p().id}
                    watch={p()}
                    onReload={() => setPromptReload((n) => n + 1)}
                  />
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("packs.defaultPack")}
                    aria-pressed={isDefault(p()) ? "true" : "false"}
                    onClick={() => void toggleDefault(p())}
                  >
                    <Show when={isDefault(p())} fallback={<Star aria-hidden="true" />}>
                      <StarFill aria-hidden="true" />
                    </Show>
                  </button>
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("common.export")}
                    onClick={() => void exportPack(p().id)}
                  >
                    <Export />
                  </button>
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("packs.deletePack")}
                    onClick={() => (
                      blurField(),
                      ask(
                        t("packs.confirmDelete", { name: p().name }),
                        () => void deletePack(p().id).catch(() => notify.error(t("common.deleteFailed"))),
                      )
                    )}
                  >
                    <Trash />
                  </button>
                </header>

                <Show when={notice().id === p().id && notice().text}>
                  {(message) => (
                    <p
                      class={{ tag: true, warn: notice().error, "h-auto whitespace-normal py-1": !notice().error }}
                      role={notice().error ? "alert" : "status"}
                    >
                      {message()}
                    </p>
                  )}
                </Show>
                <Show when={holes().length > 0}>
                  <div class="wmount">
                    <div class="wmount-row">
                      <span class="wmount-label">{t("packs.names")}</span>
                      <For each={holes()} keyed={(k) => k}>
                        {(k) => (
                          <label class="name-chip">
                            <span class="hole-key mono">{`{{${k()}}}`}</span>
                            <input
                              enterkeyhint="done"
                              value={p().names?.[k()] ?? ""}
                              placeholder={t("packs.defaultValue")}
                              aria-label={k()}
                              onChange={(e) => {
                                const key = k()
                                const val = e.currentTarget.value
                                void savePack(p().id, (x) => withPackName(x, key, val)).catch(() =>
                                  notify.error(t("common.saveFailed")),
                                )
                              }}
                              onKeyDown={leaveInput}
                            />
                          </label>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>

                <TabsPanel value="prompts" class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden">
                  <Show when={tab() === "prompts" && p().id} keyed>
                    {(id) => (
                      <PromptsTab
                        source="pack"
                        pack={p()}
                        packs={list()}
                        reload={promptReload()}
                        focusItem={focusPrompt()}
                        onSave={(edit) => savePack(id, edit)}
                        onTransferred={(packId, renamed) => setNotice({ id: packId, text: slotNotice(renamed) })}
                      />
                    )}
                  </Show>
                </TabsPanel>
                <TabsPanel value="lexicon" class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden">
                  <Show when={tab() === "lexicon"}>
                    <PolishTab
                      pack={p()}
                      packs={list()}
                      onSave={save}
                      onTransferred={(packId, renamed) => setNotice({ id: packId, text: slotNotice(renamed) })}
                    />
                  </Show>
                </TabsPanel>
                <TabsPanel value="products" class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden">
                  <Show when={tab() === "products"}>
                    <ProductsTab
                      pack={p()}
                      packs={list()}
                      onSave={save}
                      onTransferred={(packId, renamed) => setNotice({ id: packId, text: slotNotice(renamed) })}
                    />
                  </Show>
                </TabsPanel>
                <TabsPanel value="inputs" class="pack-tab-body flex flex-col flex-1 min-h-0 [[hidden]]:hidden">
                  <Show when={tab() === "inputs"}>
                    <InputsTab
                      pack={p()}
                      packs={list()}
                      onSave={save}
                      onTransferred={(packId, renamed) => setNotice({ id: packId, text: slotNotice(renamed) })}
                    />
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
