import { loreLayers, type Card } from "@effect-tavern/runtime/src/card.ts"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { blurField, dialogHandle, Modal, Switch } from "./controls.tsx"
import { Back, Stack } from "./icons.tsx"
import { t } from "./i18n.ts"
import { leaveInput } from "./layer-tabs.tsx"
import { cardNameKeys, withPackName } from "./pack.ts"
import { close, openPreviewEditor } from "./pages.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, card, cardTitle, isFreeChat, packs, stories, tabs } from "./store.ts"
import {
  begun,
  forkPack,
  pendingLocalWrite,
  pickLocalPack,
  pickStoryPack,
  putLocalNames,
  refreshActiveCard,
  toggleAsset,
  wholeCard,
  type ToggleKind,
} from "./wire.ts"

const sectionText = (sections?: readonly { title?: string; text: string }[]) =>
  sections?.map((s) => [s.title, s.text].filter(Boolean).join("\n")) ?? []

type Asset = { kind: ToggleKind; id: string; title: string; body: string; enabled: boolean }
const assetsOf = (source: Card | Layer): Asset[] => {
  const prompts: Asset[] =
    "fiction" in source
      ? [
          ...source.fiction.map((f): Asset => ({
            kind: "fiction",
            id: f.id,
            title: f.label ?? "",
            body: f.text ?? "",
            enabled: f.enabled !== false,
          })),
          ...source.lore.map((e): Asset => ({
            kind: "entries",
            id: e.id,
            title: e.title ?? "",
            body: [...loreLayers(e), ...sectionText(e.sections)].join("\n\n"),
            enabled: e.enabled !== false,
          })),
        ]
      : (source.entries ?? []).map((e) => ({
          kind: "entries",
          id: e.id,
          title: e.title ?? "",
          body: [e.text, ...sectionText(e.sections)].filter(Boolean).join("\n\n"),
          enabled: e.enabled !== false,
        }))
  return [
    ...prompts,
    ...(source.products ?? [])
      .filter((p) => p.role !== "world")
      .map((p): Asset => ({
        kind: "products",
        id: p.id,
        title: p.label ?? "",
        body: p.text,
        enabled: p.on !== false,
      })),
    ...(source.lexicon ?? []).map((e): Asset => ({
      kind: "lexicon",
      id: e.id,
      title: e.pattern,
      body: [e.pattern, e.hint].filter(Boolean).join("\n"),
      enabled: e.enabled !== false,
    })),
  ]
}

export const WritingPage = () => {
  const view = read(card)
  const list = read(packs)
  const current = () => activeOf(tabs())
  const cid = () => view()?.id
  const story = () => {
    const tab = current()
    return !begun(tab) ? stories()?.stories.find((row) => row.id === tab.story && row.card === cid())?.id : undefined
  }
  const selected = () => list().find((p) => p.id === view()?.pack)
  const [shelf, setShelf] = createSignal<Card | null>(null)
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const report = (e: unknown) => setError(e instanceof Error ? e.message : String(e))
  let load = 0
  const loadCard = async (id: string | undefined) => {
    const ticket = ++load
    if (!id || isFreeChat(view())) return
    const data = await wholeCard(id)
    if (ticket === load && id === cid()) setShelf(data.card)
  }
  createEffect(cid, (id) => {
    void loadCard(id).catch(report)
  })
  const save = async (write: () => Promise<unknown>) => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      await write()
      await refreshActiveCard()
    } catch (e) {
      report(e)
    } finally {
      setBusy(false)
    }
  }
  const choose = (id: string | null | undefined) => {
    const s = story()
    return save(() =>
      s === undefined
        ? pickLocalPack(cid()!, id)
        : pickStoryPack(s, id === undefined ? (list().find((p) => p.default)?.id ?? null) : id),
    )
  }
  const options = createMemo(() => [
    { value: undefined, title: story() === undefined ? t("writing.followPack") : t("writing.useDefault") },
    { value: null, title: t("writing.noPack") },
    ...list().map((p) => ({ value: p.id, title: p.name })),
  ])
  const choice = () => (story() === undefined ? view()?.local.pack : view()?.pack)
  const picker = dialogHandle()
  const details = dialogHandle()
  type Row = Asset & { card: boolean; source: string; owner: string }
  const rows = createMemo(() => {
    const raw = shelf()?.id === cid() ? shelf() : null
    const p = selected()
    const cardRows = raw
      ? assetsOf(raw).map((a) => ({ ...a, card: true, source: raw.id, owner: cardTitle(view()) }))
      : []
    const cardProducts = new Set(raw?.products?.map((item) => item.id))
    const knownProducts = raw || isFreeChat(view())
    const packRows = p
      ? assetsOf(p)
          .filter((a) => a.kind !== "products" || (knownProducts && !cardProducts.has(a.id)))
          .map((a) => ({ ...a, card: false, source: p.id, owner: p.name }))
      : []
    return [...cardRows, ...packRows]
  })
  const groups = () =>
    [
      { title: t("prompts.tab"), items: rows().filter((a) => a.kind === "entries" || a.kind === "fiction") },
      { title: t("packs.tabProducts"), items: rows().filter((a) => a.kind === "products") },
      { title: t("packs.lexicon"), items: rows().filter((a) => a.kind === "lexicon") },
    ].filter((group) => group.items.length)
  const [detail, setDetail] = createSignal<Row | null>(null)
  const jump = (row: Row) => {
    details.close()
    if (row.card) void openPreviewEditor(row.source, "manuscript", "prompts")
    else
      openSettings("packs", row.source, {
        tab: row.kind === "products" || row.kind === "lexicon" ? row.kind : "prompts",
        itemId: row.id,
      })
  }
  const flip = (row: Row) =>
    save(async () => {
      await toggleAsset(row.card ? "cards" : "packs", row.source, row.kind, row.id, !row.enabled)
      if (row.card) await loadCard(row.source)
    })
  const names = () => cardNameKeys(view()?.layer.holes, view()?.layer.names)
  return (
    <div class="inspect wpage">
      <article class="wsheet writing-stand" aria-label={t("writing.title")}>
        <header class="whead">
          <button type="button" class="icon" aria-label={t("common.backToStory")} onClick={close}>
            <Back />
          </button>
          <h1>{isFreeChat(view()) ? t("writing.freeChatTitle") : t("writing.title")}</h1>
          <span class="tag clip">{cardTitle(view())}</span>
          <button
            type="button"
            class="icon whead-actions"
            aria-label={t("promptTree.preview")}
            onClick={async () => {
              const id = cid()
              blurField()
              try {
                await pendingLocalWrite()
                if (id && id === cid()) previewFromPlay({ cardId: id })
              } catch (e) {
                report(e)
              }
            }}
          >
            <Stack />
          </button>
        </header>
        <Show when={error()}>
          {(message) => (
            <p class="warn" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <div class="wstrip">
          <div class="wstrip-items">
            <span class="wstrip-label">{t("settings.packs")}</span>
            <button type="button" class="btn sm" disabled={busy()} onClick={() => void picker.open()}>
              {selected()?.name ?? t("writing.noPack")}
            </button>
            <Show when={selected()}>
              {(p) => (
                <button
                  type="button"
                  class="btn sm ghost"
                  disabled={busy()}
                  onClick={() => {
                    const s = story()
                    void save(() => forkPack(p().id, s === undefined ? { card: cid()! } : { story: s }))
                  }}
                >
                  {story() === undefined ? t("writing.forkCard") : t("writing.forkStory")}
                </button>
              )}
            </Show>
            <button type="button" class="btn sm ghost" onClick={() => openSettings("packs", selected()?.id)}>
              {t("packs.manage")}
            </button>
          </div>
          <Show when={names().length}>
            <div class="name-chips">
              <For each={names()} keyed={(key) => key}>
                {(key) => (
                  <label class="name-chip">
                    <span class="hole-key mono">{`{{${key()}}}`}</span>
                    <input
                      value={view()?.local.names?.[key()] ?? view()?.layer.names[key()] ?? ""}
                      placeholder={t("packs.unfilled")}
                      aria-label={key()}
                      onKeyDown={leaveInput}
                      onChange={(e) => {
                        const value = e.currentTarget.value
                        void putLocalNames(cid()!, (row) => withPackName(row, key(), value))
                          .then(refreshActiveCard)
                          .catch(report)
                      }}
                    />
                  </label>
                )}
              </For>
            </div>
          </Show>
        </div>
        <For each={groups()} keyed={(g) => g.title}>
          {(group) => (
            <section class="wstrip" aria-label={group().title}>
              <h2>{group().title}</h2>
              <For each={group().items} keyed={(a) => JSON.stringify([a.source, a.kind, a.id])}>
                {(row) => (
                  <div class="pack-row">
                    <button
                      type="button"
                      class="edit-product d-name"
                      onClick={() => {
                        setDetail(row())
                        void details.open()
                      }}
                    >
                      {row().title || t("prompts.untitled")}
                    </button>
                    <span class="tag">{row().owner}</span>
                    <Switch
                      label={row().title || t("prompts.untitled")}
                      on={row().enabled}
                      disabled={busy()}
                      onFlip={() => void flip(row())}
                    />
                  </div>
                )}
              </For>
            </section>
          )}
        </For>
      </article>
      <Modal controller={picker} title={t("settings.packs")}>
        <div class="modal-body">
          <For each={options()} keyed={(option) => JSON.stringify([typeof option.value, option.value])}>
            {(option) => (
              <button
                type="button"
                class="writing-pick"
                aria-pressed={option().value === choice() ? "true" : "false"}
                disabled={busy()}
                onClick={() => {
                  picker.close()
                  void choose(option().value)
                }}
              >
                {option().title}
              </button>
            )}
          </For>
        </div>
      </Modal>
      <Modal controller={details} title={detail()?.title || t("prompts.untitled")}>
        <Show when={detail()}>
          {(row) => (
            <>
              <div class="modal-body">
                <span class="tag">{row().owner}</span>
                <p class="writing-body">{row().body}</p>
              </div>
              <div class="modal-foot">
                <Show when={!row().card || row().kind === "entries" || row().kind === "fiction"}>
                  <button type="button" class="btn sm" onClick={() => jump(row())}>
                    {t("promptTree.jumpEditor")}
                  </button>
                </Show>
                <button type="button" class="btn sm ghost" onClick={() => details.close()}>
                  {t("common.close")}
                </button>
              </div>
            </>
          )}
        </Show>
      </Modal>
    </div>
  )
}
