import { loreLayers, type Card } from "@effect-tavern/runtime/src/card.ts"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { read } from "./bridge.ts"
import { blurField, dialogHandle, Modal, Switch } from "./controls.tsx"
import { Back, Stack } from "./icons.tsx"
import { t } from "./i18n.ts"
import { leaveInput } from "./layer-tabs.tsx"
import { cardNameKeys, withPackName, writingLine } from "./pack.ts"
import { close, openPreviewEditor } from "./pages.ts"
import { previewFromPlay } from "./prompt-tree-state.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, card, cardTitle, isFreeChat, log, packs, stories, tabs } from "./store.ts"
import {
  onCardPage,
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
  const ownStory = () => stories()?.stories.find((row) => row.id === current().story && row.card === cid())?.id
  const story = () => (onCardPage(current()) ? undefined : ownStory())
  const reuseStory = () => (onCardPage(current()) && log().nodes.size === 0 ? ownStory() : undefined)
  const canChoose = () => story() !== undefined || !isFreeChat(view())
  const selected = () => list().find((p) => p.id === view()?.pack)
  const selectedName = () => writingLine(view()?.pack, list())
  const [shelf, setShelf] = createSignal<Card | null>(null)
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  let load = 0
  const loadCard = async (id: string | undefined) => {
    const ticket = ++load
    if (!id || isFreeChat(view())) return
    const data = await wholeCard(id)
    if (ticket === load && id === cid()) setShelf(data.card)
  }
  createEffect(cid, (id) => {
    void loadCard(id).catch(() => setError(t("writing.loadFailed")))
  })
  const save = async (write: () => Promise<unknown>, failure = t("writing.saveFailed")) => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      await write()
      await refreshActiveCard()
    } catch {
      setError(failure)
    } finally {
      setBusy(false)
    }
  }
  const choose = (id: string | null | undefined) => {
    const s = story()
    return save(() => (s === undefined ? pickLocalPack(cid()!, id, reuseStory()) : pickStoryPack(s, id)))
  }
  const optionKey = (value: string | null | undefined) => JSON.stringify(value) ?? "default"
  const options = createMemo(() => [
    { value: undefined, title: story() === undefined ? t("writing.followPack") : t("writing.useDefault") },
    { value: null, title: t("writing.noPack") },
    ...list().map((p) => ({ value: p.id, title: p.name || t("prompts.untitled") })),
  ])
  const choice = () => (story() === undefined ? view()?.local.pack : view()?.pack)
  const picker = dialogHandle()
  const details = dialogHandle()
  type Row = Asset & { card: boolean; source: string; owner: string }
  const rows = createMemo(() => {
    const raw = shelf()?.id === cid() ? shelf() : null
    const p = selected()
    const cardRows = raw
      ? assetsOf(raw).map((a) => ({
          ...a,
          card: true,
          source: raw.id,
          owner: t("writing.fromCard", { name: cardTitle(view()) }),
        }))
      : []
    const cardProducts = new Set(raw?.products?.map((item) => item.id))
    const knownProducts = raw || isFreeChat(view())
    const packRows = p
      ? assetsOf(p)
          .filter((a) => a.kind !== "products" || (knownProducts && !cardProducts.has(a.id)))
          .map((a) => ({
            ...a,
            card: false,
            source: p.id,
            owner: t("writing.fromPack", { name: p.name || t("prompts.untitled") }),
          }))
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
  const preview = async () => {
    const id = cid()
    blurField()
    try {
      await pendingLocalWrite()
      if (id && id === cid()) previewFromPlay({ cardId: id })
    } catch {
      setError(t("writing.saveFailed"))
    }
  }
  const names = () => cardNameKeys(view()?.layer.holes, view()?.layer.names)
  return (
    <div class="inspect wpage">
      <article class="wsheet writing-stand" aria-label={t("writing.title")}>
        <header class="whead">
          <Button type="button" class="icon" aria-label={t("common.backToStory")} onClick={close}>
            <Back />
          </Button>
          <h1>{isFreeChat(view()) ? t("writing.freeChatTitle") : t("writing.title")}</h1>
          <span class="tag clip">{cardTitle(view())}</span>
          <Button
            type="button"
            class="icon whead-actions"
            aria-label={t("promptTree.preview")}
            onClick={() => void preview()}
          >
            <Stack />
          </Button>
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
            <Show when={canChoose()} fallback={<span>{selectedName()}</span>}>
              <Button
                type="button"
                class="btn sm"
                aria-label={t("writing.pickPack")}
                disabled={busy()}
                onClick={() => void picker.open()}
              >
                {selectedName()}
              </Button>
              <Show when={selected()}>
                {(p) => (
                  <Button
                    type="button"
                    class="btn sm ghost"
                    disabled={busy()}
                    onClick={() => {
                      blurField()
                      const s = story()
                      void save(
                        () =>
                          forkPack(p().id, s === undefined ? { card: cid()!, reuseStory: reuseStory() } : { story: s }),
                        t("writing.forkFailed"),
                      )
                    }}
                  >
                    {story() === undefined ? t("writing.forkCard") : t("writing.forkStory")}
                  </Button>
                )}
              </Show>
            </Show>
            <Button type="button" class="btn sm ghost" onClick={() => openSettings("packs", selected()?.id)}>
              {t("packs.manage")}
            </Button>
          </div>
          <Show when={names().length}>
            <div class="name-chips">
              <For each={names()} keyed={(key) => key}>
                {(key) => (
                  <label class="name-chip">
                    <span class="hole-key mono">{`{{${key()}}}`}</span>
                    <Input
                      value={view()?.local.names?.[key()] ?? view()?.layer.names[key()] ?? ""}
                      placeholder={t("packs.unfilled")}
                      aria-label={key()}
                      onKeyDown={leaveInput}
                      onChange={(e) => {
                        const name = key()
                        const value = e.currentTarget.value
                        void putLocalNames(cid()!, (row) => withPackName(row, name, value))
                          .then(refreshActiveCard)
                          .catch(() => setError(t("writing.saveFailed")))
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
              <For each={group().items} keyed={(a) => JSON.stringify([a.card, a.source, a.kind, a.id])}>
                {(row, i) => {
                  const name = () =>
                    `${row().owner} · ${group().title} ${i() + 1} · ${row().title || t("prompts.untitled")}`
                  return (
                    <div class="pack-row">
                      <Button
                        type="button"
                        class="edit-product d-name"
                        aria-label={t("writing.readAsset", { name: name() })}
                        onClick={() => {
                          setDetail(row())
                          void details.open()
                        }}
                      >
                        {row().title || t("prompts.untitled")}
                      </Button>
                      <span class="tag">{row().owner}</span>
                      <Switch
                        label={t("writing.toggleAsset", { name: name() })}
                        on={row().enabled}
                        disabled={busy()}
                        onFlip={() => void flip(row())}
                      />
                    </div>
                  )
                }}
              </For>
            </section>
          )}
        </For>
      </article>
      <Modal controller={picker} title={t("settings.packs")}>
        <div class="modal-body">
          <Listbox
            aria-label={t("writing.packChoices")}
            activation="manual"
            loop
            deselectable
            value={optionKey(choice())}
            onValueChange={(value) => {
              const option = options().find((o) => optionKey(o.value) === (value ?? optionKey(choice())))
              if (option) {
                picker.close()
                void choose(option.value)
              }
            }}
          >
            <For each={options()} keyed={(option) => optionKey(option.value)}>
              {(option) => (
                <ListboxItem class="writing-pick" value={optionKey(option().value)}>
                  {option().title}
                </ListboxItem>
              )}
            </For>
          </Listbox>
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
                  <Button type="button" class="btn sm" onClick={() => jump(row())}>
                    {t("promptTree.jumpEditor")}
                  </Button>
                </Show>
              </div>
            </>
          )}
        </Show>
      </Modal>
    </div>
  )
}
