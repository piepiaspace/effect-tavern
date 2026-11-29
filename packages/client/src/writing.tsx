import {
  standaloneProducts,
  type Layer,
  type Local,
  type LocalAssembly,
  type LocalProductRef,
  type Resolved,
} from "@effect-tavern/runtime/src/layer.ts"
import { sourceKindFrom, type SourceRef } from "@effect-tavern/runtime/src/trace.ts"
import { composer, kindOf, type Product } from "@effect-tavern/runtime/src/product.ts"
import { Button } from "@ui-sdk/solid/button"
import { createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { blurField, Modal, Switch, dialogHandle } from "./controls.tsx"
import { Back, Next, Stack, Plus, StarFill } from "./icons.tsx"
import { cardNameKeys, orderedPacks, toggleMount, withPackName } from "./pack.ts"
import { leaveInput } from "./layer-tabs.tsx"
import { openSettings } from "./settings-navigation.ts"
import { close, openPreviewEditor } from "./pages.ts"
import { activeOf, tabs, registry, card, cardTitle, isFreeChat, packs } from "./store.ts"
import { moot, pressing, SWITCHES, type SwitchKey } from "./switches.ts"
import { previewFromPlay, sourceDestination } from "./prompt-tree-state.ts"
import { pendingLocalWrite, putLocalAssembly, refreshActiveCard } from "./wire.ts"
import { type Key, t } from "./i18n.ts"

type EditAssembly = (edit: (row: Local) => LocalAssembly) => Promise<void>

/** A refused row's sentence, by the lock that refused it (layer.ts `dropped`). */
const DROPPED: Record<Resolved["dropped"][number]["kind"], Key> = {
  name: "writing.droppedName",
  product: "writing.droppedProduct",
  entry: "writing.droppedEntry",
}

export const WritingPage = () => {
  const view = read(card)
  const allPacks = read(packs)
  const cardId = () => view()?.id ?? ""
  const [writeError, setWriteError] = createSignal("")
  const reportError = (error: unknown) => setWriteError(error instanceof Error ? error.message : String(error))
  const save: EditAssembly = async (edit) => {
    const id = cardId()
    if (!id) return
    setWriteError("")
    try {
      await putLocalAssembly(id, edit)
      await refreshActiveCard()
    } catch (error) {
      reportError(error)
    }
  }
  const preview = async () => {
    const origin = activeOf(registry.get(tabs))
    const id = cardId()
    blurField()
    try {
      await pendingLocalWrite()
    } catch (error) {
      reportError(error)
      return
    }
    if (id && activeOf(registry.get(tabs)) === origin) previewFromPlay({ cardId: id })
  }
  const title = () => cardTitle(view())
  const freeChat = () => isFreeChat(view())
  const loc = () => view()?.local
  const layer = () => view()?.layer

  const fromLabel = (from: string): string => {
    if (from === "card") return title() || t("side.cardDefault")
    if (from === "harness") return t("writing.builtIn")
    if (from === "local") return t("packs.local")
    return allPacks().find((p) => p.id === from)?.name ?? from
  }

  const mountedIds = () => loc()?.mounts ?? []
  const chips = () => orderedPacks(allPacks(), mountedIds())
  const nameKeys = () => cardNameKeys(layer()?.holes, layer()?.names)
  const hasAssembly = () =>
    loc()?.mounts?.length ||
    loc()?.products?.length ||
    Object.keys(loc()?.switches ?? {}).length ||
    Object.keys(loc()?.names ?? {}).length
  const dropped = () => layer()?.dropped ?? []
  return (
    <div class="inspect wpage">
      <article class="wsheet" aria-label={t("writing.title")}>
        <header class="whead">
          <button
            type="button"
            class="icon"
            aria-label={t("common.backToStory")}
            onClick={() => (blurField(), close())}
          >
            <Back />
          </button>
          <h1>{freeChat() ? t("writing.freeChatTitle") : t("writing.title")}</h1>
          <Show when={freeChat()} fallback={<Show when={title()}>{(c) => <span class="tag clip">{c()}</span>}</Show>}>
            <span class="tag">{t("writing.freeChatScope")}</span>
          </Show>
          <div class="whead-actions">
            <Show when={hasAssembly()}>
              <button class="btn sm ghost" type="button" onClick={() => void save(() => ({}))}>
                {t("writing.resetAssembly")}
              </button>
            </Show>
            <button
              type="button"
              class="icon"
              disabled={!cardId()}
              aria-label={t("promptTree.preview")}
              title={t("promptTree.preview")}
              onClick={() => void preview()}
            >
              <Stack aria-hidden="true" />
            </button>
          </div>
        </header>

        <Show when={writeError()}>
          {(message) => (
            <p class="warn" role="alert">
              {message()}
            </p>
          )}
        </Show>

        <Show when={dropped().length > 0}>
          <div class="dropped-strip">
            <For each={dropped()} keyed={false}>
              {(d) => <span class="tag warn">{t(DROPPED[d().kind], { from: fromLabel(d().from), id: d().id })}</span>}
            </For>
          </div>
        </Show>

        {/* 1. 写作包挂载 (`local.mounts`) */}
        <div class="wcard">
          <div class="block-title">
            <h3>{t("settings.packs")}</h3>
            <div class="right">
              <button type="button" class="btn sm ghost" onClick={() => (blurField(), openSettings("packs"))}>
                <span>{t("packs.manage")}</span> <Next />
              </button>
            </div>
          </div>
          <Show when={chips().length > 0} fallback={<p class="none">{t("packs.noUserPacks")}</p>}>
            <div class="pack-chips">
              <For each={chips()} keyed={(p) => p.id}>
                {(p) => {
                  const mounted = () => mountedIds().includes(p().id)
                  const isDefault = () => !!p().default
                  return (
                    <button
                      type="button"
                      class="pack-chip"
                      data-default={isDefault() ? "true" : undefined}
                      aria-pressed={mounted() ? "true" : "false"}
                      title={
                        isDefault()
                          ? mounted()
                            ? t("packs.defaultMountedHint")
                            : t("packs.defaultActiveHint")
                          : undefined
                      }
                      disabled={!cardId()}
                      onClick={() => {
                        const pid = p().id
                        void save((l) => toggleMount(l, pid))
                      }}
                    >
                      <Show when={isDefault()}>
                        <StarFill class="pack-chip-mark" aria-hidden="true" />
                      </Show>
                      <span>{p().name}</span>
                      <Show when={isDefault() && !mounted()}>
                        <span class="pack-chip-note">{t("packs.defaultChip")}</span>
                      </Show>
                    </button>
                  )
                }}
              </For>
            </div>
          </Show>
        </div>

        {/* 2. 本卡代称 (`layer.names` + `layer.holes`) */}
        <Show when={nameKeys().length > 0}>
          <div class="wcard">
            <div class="block-title">
              <h3>{t("packs.names")}</h3>
            </div>
            <div class="name-chips">
              <For each={nameKeys()} keyed={(k) => k}>
                {(k) => (
                  <label class="name-chip" data-unfilled={layer()?.holes.includes(k()) ? "true" : "false"}>
                    <span class="hole-key mono">{`{{${k()}}}`}</span>
                    <input
                      enterkeyhint="done"
                      value={loc()?.names?.[k()] ?? layer()?.names[k()] ?? ""}
                      placeholder={t("packs.unfilled")}
                      aria-label={k()}
                      disabled={!cardId()}
                      onChange={(e) => {
                        const key = k()
                        const val = e.currentTarget.value
                        void save((l) => withPackName(l, key, val))
                      }}
                      onKeyDown={leaveInput}
                    />
                  </label>
                )}
              </For>
            </div>
          </div>
        </Show>

        <SwitchesAndProducts fromLabel={fromLabel} save={save} />
      </article>
    </div>
  )
}

type Detail = {
  title: string
  text: string
  rawText?: string
  from: string
  path: string
  info?: string
  productId?: string
}

function productInfo(product: Product) {
  const kind = kindOf(product)
  if (kind === "world") return t("writing.kindWorld")
  if (kind === "context") return t("writing.kindContext")
  if (composer(product)) return t("writing.kindComposer")
  return [t("writing.kindTheater"), product.trigger === "demand" ? t("packs.onDemand") : t("packs.everyTurn")].join(
    " · ",
  )
}

function productChoices(packs: readonly Layer[]) {
  const counts = new Map<string, number>()
  const groups = packs.map((pack) => {
    const options = [...standaloneProducts(pack).values()].map((product) => {
      const name = [pack.name, product.label ?? product.id].join(" · ")
      counts.set(name, (counts.get(name) ?? 0) + 1)
      return { product, name }
    })
    return { pack, options }
  })
  return groups
    .filter((group) => group.options.length)
    .map(({ pack, options }) => ({
      pack,
      options: options.map(({ product, name }) => ({
        ...product,
        choiceName: counts.get(name) === 1 ? name : name + " (" + pack.id + "/" + product.id + ")",
      })),
    }))
}

const SwitchesAndProducts = (props: { fromLabel: (from: string) => string; save: EditAssembly }) => {
  const view = read(card)
  const allPacks = read(packs)
  const cardId = () => view()?.id ?? ""
  const layer = () => view()?.layer
  const choices = () => layer()?.switches.value
  const setSwitch = (key: SwitchKey, value: string | boolean) =>
    props.save((row) => ({
      ...row,
      switches: { ...row.switches, [key]: pressing(key, row.switches, value) },
    }))
  const products = () => layer()?.products ?? []
  const writeRef = (id: string, ref?: LocalProductRef) =>
    props.save((row) => ({
      ...row,
      products: [...(row.products ?? []).filter((p) => p.id !== id), ...(ref ? [ref] : [])],
    }))
  const lockedProduct = (id: string) => view()?.cardProducts?.includes(id)
  const effectiveProduct = (id: string) => products().find((p) => p.id === id)
  const pinned = (id: string, from: string) => {
    const product = effectiveProduct(id)
    return product?.inheritedFrom !== undefined && product.from === from
  }
  const groups = () => productChoices(allPacks())

  const [detail, setDetail] = createSignal<Detail | null>(null)
  const details = dialogHandle()
  const picker = dialogHandle()
  const inspect = (value: Detail) => {
    setDetail(value)
    void details.open()
  }
  const sourceLabel = (from: string) => {
    const name = props.fromLabel(from)
    if (from === "harness") return name
    return from === "card" ? t("writing.fromCard", { name }) : t("writing.fromPack", { name })
  }
  const destination = () => {
    const item = detail()
    if (!item) return
    const kind = sourceKindFrom(item.from)
    const source: SourceRef = {
      kind,
      from: item.from,
      path: item.path,
      ...(kind === "pack" && { packId: item.from }),
    }
    return sourceDestination(source, {
      cardId: cardId(),
      isFreeChatCard: isFreeChat(view()),
      hasPack: (id) => allPacks().some((pack) => pack.id === id),
    }).target
  }
  const jump = () => {
    const dest = destination()
    details.close()
    if (dest?.kind === "pack") openSettings("packs", dest.packId, dest.location)
    if (dest?.kind === "workshop") void openPreviewEditor(dest.cardId, "manuscript", dest.tab)
  }

  return (
    <>
      <section class="wsec">
        <h3>{t("writing.switches")}</h3>
        <div class="sw-grid">
          <For each={SWITCHES}>
            {(s) => {
              const line = () => layer()?.switches.active[s.key]
              return (
                <fieldset class="sw-card" disabled={moot(s.key, choices())}>
                  <legend>{t(s.label)}</legend>
                  <div class="sw-pills" data-count={s.values.length}>
                    <For each={s.values}>
                      {([value, label]) => (
                        <Button
                          type="button"
                          aria-label={[t(s.label), t(label)].join(" · ")}
                          disabled={moot(s.key, choices())}
                          aria-pressed={choices()?.[s.key] === value ? "true" : "false"}
                          onClick={() => setSwitch(s.key, value)}
                        >
                          {t(label)}
                        </Button>
                      )}
                    </For>
                  </div>
                  <Show when={!!line()}>
                    <button
                      type="button"
                      class="sw-sentence"
                      onClick={() => inspect({ title: t(s.label), ...line()! })}
                    >
                      <span>{line()!.text}</span>
                      <span class="tag">{props.fromLabel(line()!.from)}</span>
                    </button>
                  </Show>
                </fieldset>
              )
            }}
          </For>
        </div>
      </section>
      <section class="wsec">
        <div class="block-title">
          <h3>{t("writing.outputs")}</h3>
          <div class="right">
            <span class="tag mono">
              {products().filter((p) => p.on).length} / {products().length}
            </span>
            <Button type="button" class="btn sm" onClick={() => picker.open()}>
              <Plus />
              {t("packs.addTheater")}
            </Button>
          </div>
        </div>
        <div class="prod-grid">
          <For each={products()} keyed={(p) => p.id}>
            {(p) => (
              <div class="tile prod-item">
                <button
                  type="button"
                  class="edit-product"
                  onClick={() =>
                    inspect({
                      title: p().label ?? p().id,
                      text: p().text,
                      rawText: p().rawText,
                      info: productInfo(p()),
                      from: p().from,
                      path: "products." + p().id,
                      productId: p().id,
                    })
                  }
                >
                  <strong>{p().label ?? p().id}</strong>
                  <span class="prod-tags">
                    <span class="tag">{productInfo(p())}</span>
                    <span class="tag">{props.fromLabel(p().from)}</span>
                  </span>
                  <span class="prod-preview">{p().text}</span>
                </button>
                <Switch
                  label={p().label ?? p().id}
                  on={!!p().on}
                  onFlip={() =>
                    void writeRef(p().id, {
                      id: p().id,
                      on: !p().on,
                      ...(pinned(p().id, p().from) && { fromPack: p().from }),
                    })
                  }
                />
              </div>
            )}
          </For>
        </div>
      </section>
      <Modal title={detail()?.title ?? t("packs.prompt")} controller={details}>
        <Show when={detail()}>
          {(d) => (
            <>
              <div class="modal-body">
                <div class="prod-tags">
                  <span class="tag">{sourceLabel(d().from)}</span>
                  <Show when={d().info}>{(info) => <span class="tag">{info()}</span>}</Show>
                </div>
                <p class="writing-body">{d().text}</p>
                <Show when={d().rawText && d().text !== d().rawText}>
                  <details>
                    <summary>{t("writing.rawTemplate")}</summary>
                    <p class="writing-body">{d().rawText}</p>
                  </details>
                </Show>
              </div>
              <div class="modal-foot">
                <Show when={d().productId && pinned(d().productId!, d().from)}>
                  <button
                    type="button"
                    class="btn sm ghost"
                    onClick={() => {
                      void writeRef(d().productId!)
                      details.close()
                    }}
                  >
                    {t("writing.removeRef")}
                  </button>
                </Show>
                <Show when={destination()}>
                  {(dest) => (
                    <button type="button" class="btn sm" onClick={jump}>
                      {dest().kind === "pack" ? t("writing.editPack") : t("writing.editCard")}
                    </button>
                  )}
                </Show>
                <button type="button" class="btn sm ghost" onClick={() => details.close()}>
                  {t("common.close")}
                </button>
              </div>
            </>
          )}
        </Show>
      </Modal>
      <Modal title={t("packs.addTheater")} controller={picker}>
        <div class="modal-body">
          <For each={groups()} keyed={(group) => group.pack.id} fallback={<p>{t("writing.noProducts")}</p>}>
            {(group) => (
              <section>
                <h3>{group().pack.name}</h3>
                <For each={group().options} keyed={(p) => p.id}>
                  {(p) => {
                    const packId = () => group().pack.id
                    const locked = () => lockedProduct(p().id)
                    const effective = () => effectiveProduct(p().id)
                    const selected = () => pinned(p().id, packId())
                    const restores = () => effective()?.inheritedFrom === packId()
                    const inherited = () => !selected() && effective()?.from === packId()
                    const hint = () => {
                      if (locked()) return t("writing.cardDefines")
                      if (selected()) return t("writing.removeRef")
                      if (restores()) return t("writing.restoreInherited")
                      if (inherited()) return t("writing.alreadyActive")
                      const current = effective()
                      return current && t("writing.replaceFrom", { from: props.fromLabel(current.from) })
                    }
                    return (
                      <Button
                        class="writing-pick"
                        type="button"
                        aria-label={p().choiceName}
                        aria-description={hint()}
                        disabled={locked() || inherited()}
                        aria-pressed={selected() ? "true" : "false"}
                        onClick={() =>
                          writeRef(
                            p().id,
                            selected() || restores() ? undefined : { id: p().id, fromPack: packId(), on: true },
                          )
                        }
                      >
                        <strong>{p().label ?? p().id}</strong>
                        <span class="tag">{productInfo(p())}</span>
                        <span class="prod-preview">{p().text}</span>
                        <Show when={hint()}>{(h) => <small>{h()}</small>}</Show>
                      </Button>
                    )
                  }}
                </For>
              </section>
            )}
          </For>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn sm" onClick={() => picker.close()}>
            {t("common.close")}
          </button>
        </div>
      </Modal>
    </>
  )
}
