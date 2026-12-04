import type { PackId } from "@effect-tavern/runtime/src/ids.ts"
// Settings → 写作包: every pack is one row
// shape (`Layer`) in one full-height workbench (提示词, 润色禁词, 小剧场, 快捷输入). One pack may
// be the install's default (starred, as a persona is). Every edit is one `PUT /packs/<id>` and a re-read of the active
// card.
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import type { Format, Snippet } from "@effect-tavern/runtime/src/fragment.ts"
import { type Layer } from "@effect-tavern/runtime/src/layer.ts"
import { createStarterPack } from "@effect-tavern/runtime/src/starter-pack.ts"
import type { Entry } from "@effect-tavern/runtime/src/polish.ts"
import type { Product } from "@effect-tavern/runtime/src/product.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { ItemTransferActions, PackImport, slotNotice } from "./pack-transfer.tsx"
import { CheckpointControl } from "./checkpoint-control.tsx"
import { ask, blurField, Modal, Name, newId, Switch, ToList, type Pane, dialogHandle } from "./controls.tsx"
import { Clue, Close, Export, Import, Package, Plus, Star, StarFill, Trash } from "./icons.tsx"
import { caretOf, draftOfFormat, draftOfSnippet, emptyDraft, formatOf, snippetOf, type InsertDraft } from "./inserts.ts"
import { cleanLex, FILE, mergeLexicon, parseLexicon, serializeLexicon } from "./lexicon.ts"
import {
  editedProduct,
  KIND_LABEL,
  type ProductEditDraft,
  PRODUCT_KINDS,
  productKind,
  packHoles,
  serializePack,
  withPackName,
} from "./pack.ts"
import { cards, cardTitle, isFreeChat, locals, packs, type Pack } from "./store.ts"
import { KindPick, leaveInput, TriggerPick, type Save } from "./layer-tabs.tsx"
import { PromptsTab } from "./prompts-tab.tsx"
import { type Key, t } from "./i18n.ts"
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
  const create = async () => {
    blurField()
    const id = newId("pack")
    await savePack(id, () => ({ id, name: uniqueAssetName(list(), t("packs.newPack")) }))
    props.onPick(id)
  }
  const loadStarter = async () => {
    blurField()
    const id = newId("pack")
    const starter = createStarterPack(id)
    await savePack(id, () => ({ ...starter, name: uniqueAssetName(list(), starter.name) }))
    props.onPick(id)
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
                <Show when={x().default}>
                  <StarFill class="p-mark" aria-label={t("packs.defaultPack")} />
                </Show>
              </button>
            )}
          </For>
        </div>
        <div class="master-foot pack-foot">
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
              <>
                <header class="detail-header pack-detail-header">
                  <ToList onBack={() => (blurField(), props.onBack())} />
                  <Name
                    value={p().name}
                    label={t("packs.packName")}
                    onCommit={(name) => void savePack(p().id, (x) => ({ ...x, name }))}
                  />
                  <For each={onCards(p().id)}>{(c) => <span class="tag clip">{c}</span>}</For>
                  <span class="spacer" />
                  <nav class="wtabs" role="tablist" aria-label={t("writing.sections")}>
                    <For each={PACK_TABS} keyed={(row) => row[0]}>
                      {(row) => (
                        <button
                          type="button"
                          role="tab"
                          aria-selected={tab() === row()[0] ? "true" : "false"}
                          onClick={() => (blurField(), setTab(row()[0]))}
                        >
                          {t(row()[1])}
                        </button>
                      )}
                    </For>
                  </nav>
                  <button
                    type="button"
                    class="btn sm ghost"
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
                    {t("packs.fork")}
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
                    aria-pressed={p().default ? "true" : "false"}
                    onClick={() => (blurField(), void savePack(p().id, (x) => ({ ...x, default: !x.default })))}
                  >
                    <Show when={p().default} fallback={<Star aria-hidden="true" />}>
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
                      ask(t("packs.confirmDelete", { name: p().name }), () => void deletePack(p().id))
                    )}
                  >
                    <Trash />
                  </button>
                </header>

                <Show when={notice().id === p().id && notice().text}>
                  {(message) => (
                    <p
                      class={{ tag: true, warn: notice().error, wrap: !notice().error }}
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
                                void savePack(p().id, (x) => withPackName(x, key, val))
                              }}
                              onKeyDown={leaveInput}
                            />
                          </label>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>

                <div class="pack-tab-body">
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
                  <Show when={tab() === "lexicon"}>
                    <LexiconTab pack={p()} onSave={save} />
                  </Show>
                  <Show when={tab() === "products"}>
                    <ProductsTab
                      pack={p()}
                      packs={list()}
                      onSave={save}
                      onTransferred={(packId, renamed) => setNotice({ id: packId, text: slotNotice(renamed) })}
                    />
                  </Show>
                  <Show when={tab() === "inputs"}>
                    <InputsTab
                      pack={p()}
                      packs={list()}
                      onSave={save}
                      onTransferred={(packId, renamed) => setNotice({ id: packId, text: slotNotice(renamed) })}
                    />
                  </Show>
                </div>
              </>
            )
          }}
        </Show>
      </section>
    </>
  )
}

const LexiconTab = (props: { pack: Layer; onSave: Save }) => {
  const lex = (): readonly Entry[] => props.pack.lexicon ?? []
  const setLex = (edit: (entries: readonly Entry[]) => readonly Entry[]) =>
    void props.onSave((p) => {
      const next = edit(p.lexicon ?? [])
      const { lexicon: _, ...rest } = p
      return next.length ? { ...rest, lexicon: [...next] } : rest
    })
  const edit = (id: string, patch: Partial<Entry>) =>
    setLex((entries) => entries.map((e) => (e.id === id ? cleanLex({ ...e, ...patch }) : e)).filter((e) => e.pattern))
  const remove = (id: string) => setLex((entries) => entries.filter((entry) => entry.id !== id))

  const [q, setQ] = createSignal("")
  const [searching, setSearching] = createSignal(false)
  const shown = () => {
    const s = q().trim()
    return lex().filter((e) => !s || e.pattern.includes(s) || (e.hint ?? "").includes(s))
  }
  const [draft, setDraft] = createSignal<{ pattern: string; hint: string } | null>(null)
  const commitDraft = () => {
    const d = draft()
    if (!d) return
    setDraft(null)
    if (d.pattern.trim()) setLex((entries) => [cleanLex({ id: newId("lex"), ...d }), ...entries])
  }
  let file!: HTMLInputElement
  const [notice, setNotice] = createSignal<string | null>(null)
  const onFile = async (f: File) => {
    const r = parseLexicon(await f.text())
    if ("error" in r) return setNotice(r.error)
    setLex((entries) => {
      const merged = mergeLexicon(entries, r.entries)
      setNotice(t("writing.importN", { n: merged.length - entries.length }))
      return merged
    })
  }
  const exportFile = () => {
    void saveFile(new Blob([serializeLexicon(lex())], { type: "application/json" }), FILE).catch((e: unknown) =>
      setNotice(e instanceof Error ? e.message : String(e)),
    )
  }
  return (
    <section class="wpanel" role="tabpanel" aria-label={t("packs.lexicon")}>
      <div class="block-title lex-title">
        <h3>{t("writing.lexicon")}</h3>
        <span class="tag mono">{t("common.entries", { n: lex().length })}</span>
        <label class="inline-search" data-open={searching() || !!q() ? "true" : "false"}>
          <Clue aria-hidden="true" />
          <input
            type="search"
            enterkeyhint="search"
            placeholder={t("writing.searchEntries")}
            aria-label={t("writing.searchLexicon")}
            value={q()}
            onFocus={() => setSearching(true)}
            onBlur={() => setSearching(false)}
            onInput={(e) => setQ(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return
              e.preventDefault()
              setQ("")
              e.currentTarget.blur()
            }}
          />
        </label>
        <div class="right">
          <Show when={notice()}>{(n) => <span class="tag">{n()}</span>}</Show>
          <button type="button" class="btn sm ghost" onClick={() => file.click()}>
            <Import /> <span>{t("writing.import")}</span>
          </button>
          <button type="button" class="btn sm ghost" disabled={!lex().length} onClick={exportFile}>
            <Export /> <span>{t("common.export")}</span>
          </button>
          <button
            type="button"
            class="btn sm"
            disabled={!!draft()}
            onClick={() => (setNotice(null), setDraft({ pattern: "", hint: "" }))}
          >
            <Plus /> <span>{t("writing.addEntry")}</span>
          </button>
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
      <Show
        when={lex().length || draft()}
        fallback={
          <div class="lex-empty">
            <div class="empty-card">
              <p>{t("writing.lexiconEmpty")}</p>
              <button type="button" class="btn" onClick={() => file.click()}>
                <Import /> <span>{t("writing.importFile")}</span>
              </button>
            </div>
          </div>
        }
      >
        <div class="lex-wrap">
          <div class="lex-head">
            <span>{t("writing.lexicon")}</span>
            <span>{t("writing.hint")}</span>
            <span />
          </div>
          <div class="lex-list scroller fade">
            <Show when={draft()}>
              {(d) => (
                <div
                  class="lex-row"
                  onFocusOut={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) commitDraft()
                  }}
                >
                  <input
                    class="field"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    enterkeyhint="done"
                    placeholder={t("writing.patternPlaceholder")}
                    aria-label={t("writing.pattern")}
                    value={d().pattern}
                    ref={(el) => requestAnimationFrame(() => el.focus())}
                    onInput={(e) => setDraft({ ...d(), pattern: e.currentTarget.value })}
                    onKeyDown={leaveInput}
                  />
                  <input
                    class="field"
                    enterkeyhint="done"
                    placeholder={t("writing.hintPlaceholder")}
                    aria-label={t("writing.hint")}
                    value={d().hint}
                    onInput={(e) => setDraft({ ...d(), hint: e.currentTarget.value })}
                    onKeyDown={leaveInput}
                  />
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("writing.discard")}
                    onClick={() => setDraft(null)}
                  >
                    <Close />
                  </button>
                </div>
              )}
            </Show>
            <For each={shown()} keyed={(x) => x.id}>
              {(x) => (
                <div class="lex-row">
                  <input
                    class="field"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    enterkeyhint="done"
                    aria-label={t("writing.pattern")}
                    data-pack-item={x().id}
                    value={x().pattern}
                    onChange={(e) => edit(x().id, { pattern: e.currentTarget.value })}
                    onKeyDown={leaveInput}
                  />
                  <input
                    class="field"
                    enterkeyhint="done"
                    placeholder={t("writing.hintPlaceholder")}
                    aria-label={t("writing.hint")}
                    value={x().hint ?? ""}
                    onChange={(e) => edit(x().id, { hint: e.currentTarget.value })}
                    onKeyDown={leaveInput}
                  />
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("writing.deleteEntry")}
                    onClick={() => remove(x().id)}
                  >
                    <Close />
                  </button>
                </div>
              )}
            </For>
            <Show when={q().trim() && !shown().length}>
              <p class="none">{t("writing.noLexiconMatch")}</p>
            </Show>
          </div>
        </div>
      </Show>
    </section>
  )
}

// ───────── 4. 记录与小剧场 (`Layer.products`) ─────────
const ProductsTab = (props: {
  pack: Layer
  packs: readonly Layer[]
  onSave: Save
  onTransferred: (
    id: string,
    renamed: readonly import("@effect-tavern/runtime/src/pack-assets.ts").RenamedItem[],
  ) => void
}) => {
  const products = () => props.pack.products ?? []
  const [editing, setEditing] = createSignal<ProductEditDraft | null>(null)
  const dlg = dialogHandle()

  const groups = () =>
    PRODUCT_KINDS.map((kind) => ({ kind, rows: products().filter((p) => productKind(p) === kind) })).filter(
      (g) => g.rows.length,
    )
  const openNew = () => {
    setEditing({
      id: newId("th"),
      isNew: true,

      kind: "theater",
      label: "",
      trigger: "demand",
      text: "",
    })
    void dlg.open()
  }
  // the stored name the edit dialog's title says, kept through its close (the draft goes null as the dialog leaves)
  let editName = ""
  const openEdit = (p: Product) => {
    editName = p.label ?? p.id
    const kind = productKind(p)
    setEditing({
      id: p.id,
      isNew: false,

      kind,
      label: p.label ?? p.id,
      trigger: p.trigger ?? "turn",
      text: p.text ?? "",
      ...(p.judge && { judge: p.judge }),
    })
    void dlg.open()
  }
  const persistDraft = () => {
    const d = editing()
    if (!d || !d.label.trim() || !d.text.trim()) return
    void props.onSave((pack) => {
      const list = pack.products ?? []
      const item = editedProduct(
        list.find((p) => p.id === d.id),
        d,
      )
      return { ...pack, products: d.isNew ? [...list, item] : list.map((p) => (p.id === d.id ? item : p)) }
    })
  }
  const save = () => {
    const d = editing()
    if (!d || !d.label.trim() || !d.text.trim()) return
    persistDraft()
    dlg.close()
  }
  const remove = () => {
    const d = editing()
    if (!d) return
    void props.onSave((p) => {
      const next = (p.products ?? []).filter((item) => item.id !== d.id)
      const { products: _, ...rest } = p
      return next.length ? { ...rest, products: next } : rest
    })
    dlg.close()
  }

  return (
    <section class="wpanel" role="tabpanel" aria-label={t("packs.tabProducts")}>
      <div class="prose-card grow">
        <div class="block-title">
          <h3>{t("packs.tabProducts")}</h3>
          <span class="tag mono">{products().length}</span>
          <div class="right">
            <button type="button" class="btn sm" onClick={openNew}>
              <Plus /> <span>{t("packs.addTheater")}</span>
            </button>
          </div>
        </div>
        <div class="frag-list scroller fade">
          <For each={groups()} keyed={(g) => g.kind}>
            {(g) => (
              <>
                <h4 class="prod-kind">{t(KIND_LABEL[g().kind])}</h4>
                <For each={g().rows} keyed={(p) => p.id}>
                  {(p) => (
                    <div class="pack-row">
                      <button
                        type="button"
                        class="edit-product d-name"
                        data-pack-item={p().id}
                        aria-label={t("packs.editTheater", { name: p().label ?? p().id })}
                        onClick={() => openEdit(p())}
                      >
                        {p().label ?? p().id}
                      </button>
                      <span class="tag mono">{p().id}</span>
                      <Show when={g().kind === "theater"}>
                        <span class="tag">{p().trigger === "demand" ? t("packs.onDemand") : t("packs.everyTurn")}</span>
                      </Show>
                      <span class="row-text">{p().text ?? ""}</span>

                      <Switch
                        on={p().on !== false}
                        label={p().label ?? p().id}
                        onFlip={() => {
                          const id = p().id
                          void props.onSave((x) => ({
                            ...x,
                            products: x.products?.map((product) =>
                              product.id === id ? { ...product, on: product.on === false } : product,
                            ),
                          }))
                        }}
                      />
                    </div>
                  )}
                </For>
              </>
            )}
          </For>
          <Show when={!products().length}>
            <p class="none">{t("packs.noProducts")}</p>
          </Show>
        </div>
      </div>

      <Modal
        title={editing()?.isNew ? t("packs.addTheater") : t("packs.editTheater", { name: editName })}
        controller={dlg}
        onClose={() => setEditing(null)}
      >
        <Show when={editing()}>
          {(d) => (
            <>
              <div class="modal-body">
                <label class="mfield">
                  <span>{t("writing.name")}</span>
                  <input
                    class="field"
                    value={d().label}
                    onInput={(e) => setEditing({ ...d(), label: e.currentTarget.value })}
                  />
                </label>
                <KindPick value={d().kind} onPick={(kind) => setEditing({ ...d(), kind })} />
                <Show when={d().kind === "theater"}>
                  <TriggerPick value={d().trigger} onPick={(trigger) => setEditing({ ...d(), trigger })} />
                </Show>
                {/* an automatic one (a composer runs every turn): what pack.ts `editedProduct` keeps a judge on */}
                <Show when={d().kind === "composer" || (d().kind === "theater" && d().trigger === "turn")}>
                  <label class="mfield">
                    <span>{t("packs.judge")}</span>
                    <input
                      class="field"
                      enterkeyhint="done"
                      value={d().judge ?? ""}
                      onInput={(e) => setEditing({ ...d(), judge: e.currentTarget.value })}
                    />
                  </label>
                </Show>
                <label class="mfield">
                  <span>{t("packs.prompt")}</span>
                  <div class="field-well">
                    <textarea
                      rows="6"
                      value={d().text}
                      onInput={(e) => setEditing({ ...d(), text: e.currentTarget.value })}
                    />
                  </div>
                </label>
              </div>
              <div class="modal-foot">
                <Show when={!d().isNew}>
                  <button type="button" class="btn sm ghost danger" onClick={remove}>
                    {t("common.delete")}
                  </button>
                  <ItemTransferActions
                    pack={props.pack}
                    packs={props.packs}
                    section="products"
                    itemId={d().id}
                    itemName={d().label}
                    beforeTransfer={persistDraft}
                    onCopied={(_, renamed) => props.onTransferred(props.pack.id, renamed)}
                    onMoved={(_, renamed) => {
                      dlg.close()
                      props.onTransferred(props.pack.id, renamed)
                    }}
                  />
                  <span class="spacer" />
                </Show>
                <button type="button" class="btn sm ghost" onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  class="btn sm primary"
                  disabled={!d().label.trim() || !d().text.trim()}
                  onClick={save}
                >
                  {t("common.save")}
                </button>
              </div>
            </>
          )}
        </Show>
      </Modal>
    </section>
  )
}

// ───────── 5. 快捷输入 (`Layer.format` & `Layer.snippets`) ─────────
const placed = <T extends { id: string }>(list: readonly T[], next: T, isNew: boolean): T[] =>
  isNew ? [next, ...list] : list.map((item) => (item.id === next.id ? next : item))
interface InputEditing {
  snippet: boolean
  isNew: boolean
  draft: InsertDraft
}
const InputsTab = (props: {
  pack: Layer
  packs: readonly Layer[]
  onSave: Save
  onTransferred: (
    id: string,
    renamed: readonly import("@effect-tavern/runtime/src/pack-assets.ts").RenamedItem[],
  ) => void
}) => {
  const keys = () => props.pack.format ?? []
  const snips = () => props.pack.snippets ?? []
  const setKeys = (edit: (list: readonly Format[]) => readonly Format[]) =>
    void props.onSave((p) => {
      const next = edit(p.format ?? [])
      const { format: _, ...rest } = p
      return next.length ? { ...rest, format: [...next] } : rest
    })
  const setSnips = (edit: (list: readonly Snippet[]) => readonly Snippet[]) =>
    void props.onSave((p) => {
      const next = edit(p.snippets ?? [])
      const { snippets: _, ...rest } = p
      return next.length ? { ...rest, snippets: [...next] } : rest
    })
  const [editing, setEditing] = createSignal<InputEditing | null>(null)
  const dlg = dialogHandle()
  const open = (e: InputEditing) => (setEditing(e), void dlg.open())
  const patch = (f: Partial<InsertDraft>) => setEditing((e) => (e ? { ...e, draft: { ...e.draft, ...f } } : e))
  const made = () => {
    const e = editing()
    return e ? (e.snippet ? snippetOf(e.draft) : formatOf(e.draft)) : undefined
  }
  const persistDraft = () => {
    const e = editing()
    const v = made()
    if (!e || !v) return
    if (e.snippet) setSnips((list) => placed(list, v as Snippet, e.isNew))
    else setKeys((list) => placed(list, v as Format, e.isNew))
  }
  const save = () => {
    const e = editing()
    const v = made()
    if (!e || !v) return
    persistDraft()
    dlg.close()
  }
  const remove = () => {
    const e = editing()
    if (!e || e.isNew) return
    if (e.snippet) setSnips((list) => list.filter((item) => item.id !== e.draft.id))
    else setKeys((list) => list.filter((item) => item.id !== e.draft.id))
    dlg.close()
  }
  return (
    <section class="wpanel" role="tabpanel" aria-label={t("writing.tabInputs")}>
      <div class="input-card">
        <div class="block-title">
          <h3>{t("composer.formatKeys")}</h3>
          <span class="tag mono">{t("writing.keysN", { n: keys().length })}</span>
          <div class="right">
            <button
              type="button"
              class="btn sm"
              onClick={() => open({ snippet: false, isNew: true, draft: emptyDraft(false) })}
            >
              <Plus /> <span>{t("writing.addKey")}</span>
            </button>
          </div>
        </div>
        <div class="fmt-chips">
          <For each={keys()} keyed={(k) => k.id}>
            {(k) => (
              <button
                type="button"
                class="fmt-btn"
                title={caretOf(k())}
                onClick={() => open({ snippet: false, isNew: false, draft: draftOfFormat(k()) })}
              >
                <span class="glyph">{k().label}</span>
                <span class="mode">{k().after !== undefined ? t("writing.caretMiddle") : t("writing.caretEnd")}</span>
              </button>
            )}
          </For>
        </div>
      </div>
      <div class="input-card grow">
        <div class="block-title">
          <h3>{t("writing.snippets")}</h3>
          <span class="tag mono">{t("common.entries", { n: snips().length })}</span>
          <div class="right">
            <button
              type="button"
              class="btn sm"
              onClick={() => open({ snippet: true, isNew: true, draft: emptyDraft(true) })}
            >
              <Plus /> <span>{t("writing.addSnippet")}</span>
            </button>
          </div>
        </div>
        <div class="snip-list scroller fade">
          <For each={snips()} keyed={(s) => s.id}>
            {(s) => (
              <button
                type="button"
                class="snip-row"
                onClick={() => open({ snippet: true, isNew: false, draft: draftOfSnippet(s()) })}
              >
                <span class="snip-cell sname">{s().name}</span>
                <span class="snip-cell stext mono">{caretOf(s()) || "—"}</span>
                <span class="tag">{s().note ? t("composer.noteTag") : t("writing.inStory")}</span>
              </button>
            )}
          </For>
        </div>
      </div>
      <Modal
        title={
          editing()?.isNew
            ? editing()?.snippet
              ? t("writing.newSnippet")
              : t("writing.newKey")
            : editing()?.snippet
              ? t("writing.editSnippet")
              : t("writing.editKey")
        }
        narrow
        controller={dlg}
        onClose={() => setEditing(null)}
      >
        <Show when={editing()}>
          {(e) => (
            <>
              <div class="modal-body">
                <label class="mfield">
                  <span>{e().snippet ? t("writing.name") : t("writing.displayName")}</span>
                  <input
                    class="field"
                    placeholder={e().snippet ? t("writing.menuName") : undefined}
                    value={e().draft.label}
                    onInput={(ev) => patch({ label: ev.currentTarget.value })}
                  />
                </label>
                <Show when={e().snippet}>
                  <div class="mfield">
                    <span>{t("writing.channelLabel")}</span>
                    <div class="at-toggle" role="group" aria-label={t("writing.channelLabel")}>
                      <button
                        type="button"
                        aria-pressed={!e().draft.note ? "true" : "false"}
                        onClick={() => patch({ note: false })}
                      >
                        {t("writing.inStory")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={e().draft.note ? "true" : "false"}
                        onClick={() => patch({ note: true })}
                      >
                        {t("composer.noteTag")}
                      </button>
                    </div>
                  </div>
                </Show>
                <div class="mfield">
                  <span>{t("writing.caret")}</span>
                  <div class="at-toggle" role="group" aria-label={t("writing.caretLabel")}>
                    <button
                      type="button"
                      aria-pressed={e().draft.between ? "true" : "false"}
                      onClick={() => patch({ between: true })}
                    >
                      {t("writing.caretMiddle")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={!e().draft.between ? "true" : "false"}
                      onClick={() => patch({ between: false })}
                    >
                      {t("writing.caretEnd")}
                    </button>
                  </div>
                </div>
                <div class="mpair">
                  <label class="mfield">
                    <span>{e().draft.between ? t("writing.beforeCaret") : t("writing.insertText")}</span>
                    <input
                      class="field mono"
                      autocapitalize="none"
                      autocorrect="off"
                      spellcheck="false"
                      placeholder={e().draft.between ? t("writing.exampleOpenQuote") : t("writing.exampleEllipsis")}
                      value={e().draft.text}
                      onInput={(ev) => patch({ text: ev.currentTarget.value })}
                    />
                  </label>
                  <Show when={e().draft.between}>
                    <label class="mfield">
                      <span>{t("writing.afterCaret")}</span>
                      <input
                        class="field mono"
                        autocapitalize="none"
                        autocorrect="off"
                        spellcheck="false"
                        placeholder={t("writing.exampleCloseQuote")}
                        value={e().draft.after}
                        onInput={(ev) => patch({ after: ev.currentTarget.value })}
                      />
                    </label>
                  </Show>
                </div>
              </div>
              <div class="modal-foot">
                <Show when={!e().isNew}>
                  <button type="button" class="btn sm ghost danger" onClick={remove}>
                    {t("common.delete")}
                  </button>
                  <ItemTransferActions
                    pack={props.pack}
                    packs={props.packs}
                    section={e().snippet ? "snippets" : "format"}
                    itemId={e().draft.id}
                    itemName={e().draft.label}
                    beforeTransfer={persistDraft}
                    onCopied={(_, renamed) => props.onTransferred(props.pack.id, renamed)}
                    onMoved={(_, renamed) => {
                      dlg.close()
                      props.onTransferred(props.pack.id, renamed)
                    }}
                  />
                </Show>
                <span class="spacer" />
                <button type="button" class="btn sm ghost" onClick={() => dlg.close()}>
                  {t("common.cancel")}
                </button>
                <button type="button" class="btn sm primary" disabled={!made()} onClick={save}>
                  {t("common.save")}
                </button>
              </div>
            </>
          )}
        </Show>
      </Modal>
    </section>
  )
}
