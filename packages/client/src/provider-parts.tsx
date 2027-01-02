// What the LLM and Decision provider pages are both built of: the technical inputs, the proxy and header fields, the
// request drawer around them, and the detail page's head, key row and model list.
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import { validProxyAddress } from "@effect-tavern/provider/src/proxy.ts"
import type { SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { JSX } from "@solidjs/web"
import { createSignal, For, omit, Show } from "solid-js"
import { read } from "./bridge.ts"
import type { proxyMode } from "./connections.ts"
import { ask, copyKey, InlineSearch, Menu, Name, SecretInput, Switch, TextInput, ToList } from "./controls.tsx"
import { t, type Words, words } from "./i18n.ts"
import { Check, Close, Copy, Eye, EyeOff, Fold, Key, Play, Plus, Stop, Trash } from "./icons.tsx"
import { nameTable } from "./library.ts"
import { ModelGroups } from "./model-groups.tsx"
import { type ProviderKey, saveFail } from "./provider-key.ts"
import { errorText } from "./response.ts"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"

/** A model id matches a search by itself or by its resolved display name. */
export const hit = (id: string, q: string) =>
  `${id} ${identify(read(nameTable)().names, id).displayName}`.toLowerCase().includes(q.toLowerCase())
/** A button inside a group's summary: it acts, the summary does not fold. */
export const quiet = (run: () => void) => (e: MouseEvent) => (e.preventDefault(), e.stopPropagation(), run())

// ───────── Inputs ─────────
type InputProps = Parameters<typeof TextInput>[0]
export const CodeInput = (props: InputProps) => {
  const rest = omit(props, "class")
  return (
    <TextInput
      autocomplete="off"
      autocapitalize="none"
      autocorrect="off"
      spellcheck="false"
      class={["mono", props.class]}
      {...rest}
    />
  )
}
export const UrlInput = (p: InputProps) => <CodeInput type="url" inputmode="url" {...p} />

export const ERR_CLS = "pl-0.5 font-mono text-caption text-danger wrap-anywhere overflow-hidden"
export const ErrLine = (p: { text?: string }) => (
  <Show when={p.text}>
    {(m) => (
      <div class={ERR_CLS} role="alert">
        {m()}
      </div>
    )}
  </Show>
)

// ───────── The request drawer ─────────
export type ProxyMode = ReturnType<typeof proxyMode>
export const ProxyField = (props: {
  label: string
  mode: ProxyMode
  inherit?: boolean
  inline?: boolean
  onMode: (mode: ProxyMode) => void
}) => (
  <div class={props.inline ? "general-pref-line" : "field-group"}>
    <span class={props.inline ? "text-body font-medium text-ink" : "label"}>{props.label}</span>
    <Menu
      small
      label={props.label}
      value={props.mode}
      options={[
        ...(props.inherit ? [{ value: "inherit" as const, label: t("providers.proxyInherit") }] : []),
        { value: "system", label: t("providers.proxySystem") },
        { value: "direct", label: t("providers.proxyDirect") },
        { value: "custom", label: t("providers.proxyCustom") },
      ]}
      onPick={props.onMode}
    />
  </div>
)

export const ProxyAddress = (props: {
  value: string
  onInput: (value: string) => void
  onBlur?: (value: string) => void
}) => (
  <div class="input-box sm">
    <UrlInput
      bare
      placeholder="http://127.0.0.1:7890"
      aria-label={t("providers.proxyUrl")}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value)}
      onBlur={(e) => props.onBlur?.(e.currentTarget.value.trim())}
    />
  </div>
)

type Headers = [string, string][]
type EditHeaders = (change: (headers: Headers) => Headers) => void
const HeaderRows = (props: { headers: Headers; onEdit: EditHeaders }) => {
  const setCell = (row: number, cell: 0 | 1, text: string) =>
    props.onEdit((all) => all.map((h, i) => (i !== row ? h : cell === 0 ? [text, h[1]] : [h[0], text])))
  return (
    <div class="field-group">
      <span class="label">{t("providers.headers")}</span>
      <For each={props.headers} keyed={false}>
        {(h, i) => (
          <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-2 items-center">
            <div class="input-box sm">
              <CodeInput
                bare
                placeholder={t("providers.headerName")}
                aria-label={t("providers.headerNameLabel")}
                value={h()[0]}
                onInput={(e) => setCell(i, 0, e.currentTarget.value)}
              />
            </div>
            <div class="input-box sm">
              <CodeInput
                bare
                placeholder={t("providers.headerValue")}
                aria-label={t("providers.headerValueLabel")}
                value={h()[1]}
                onInput={(e) => setCell(i, 1, e.currentTarget.value)}
              />
            </div>
            <Tip
              class="icon sm"
              label={t("providers.removeHeader")}
              onClick={() => props.onEdit((all) => all.filter((_, j) => j !== i))}
            >
              <Close />
            </Tip>
          </div>
        )}
      </For>
      <button type="button" class="btn sm ghost self-start" onClick={() => props.onEdit((all) => [...all, ["", ""]])}>
        <Plus aria-hidden="true" /> <span>{t("providers.addHeader")}</span>
      </button>
    </div>
  )
}

/** The drawer over a draft of a provider's request settings: the endpoint is the caller's (`children`), the proxy and
 *  the headers are drawn here, and it closes once the save has landed. */
export const RequestDrawerShell = (props: {
  draft: { proxy: ProxyMode; proxyUrl: string; headers: Headers }
  onProxy: (proxy: ProxyMode) => void
  onProxyUrl: (url: string) => void
  onHeaders: EditHeaders
  /** A field that shares the proxy's line. */
  besideProxy?: JSX.Element
  save: () => Promise<void>
  onClose: () => void
  children: JSX.Element
}) => {
  const [error, setError] = createSignal<Words | null>(null)
  const invalid = () => {
    const url = props.draft.proxyUrl.trim()
    return props.draft.proxy === "custom" && !!url && !validProxyAddress(url)
  }
  const save = async () => {
    if (invalid()) return
    try {
      await props.save()
      props.onClose()
    } catch (e) {
      setError(words(() => errorText(e)))
    }
  }
  const proxyField = () => (
    <ProxyField label={t("providers.proxy")} inherit mode={props.draft.proxy} onMode={props.onProxy} />
  )
  return (
    <>
      <div class="drawer-head">
        <h3>{t("providers.requestConfig")}</h3>
        <span class="spacer" />
        <Tip class="icon sm" label={t("common.close")} onClick={() => props.onClose()}>
          <Close />
        </Tip>
      </div>
      <div class="drawer-body scroller">
        {props.children}
        <div class="drawer-more">
          <Show when={props.besideProxy} fallback={proxyField()}>
            {(beside) => (
              <div class="grid grid-cols-2 gap-3">
                {beside()}
                {proxyField()}
              </div>
            )}
          </Show>
          <Show when={props.draft.proxy === "custom"}>
            <ProxyAddress value={props.draft.proxyUrl} onInput={props.onProxyUrl} />
            <ErrLine text={invalid() ? t("providers.proxyInvalid") : undefined} />
          </Show>
          <HeaderRows headers={props.draft.headers} onEdit={props.onHeaders} />
        </div>
      </div>
      <ErrLine text={error()?.text()} />
      <div class="drawer-foot">
        <button type="button" class="btn" onClick={() => props.onClose()}>
          {t("common.cancel")}
        </button>
        <button type="button" class="btn primary" disabled={invalid()} onClick={() => void save()}>
          {t("common.save")}
        </button>
      </div>
    </>
  )
}

// ───────── The detail page ─────────
export const ProviderHeader = (props: {
  provider: { id: string; name: string }
  backLabel: string | undefined
  onBack: () => void
  onRename: (name: string) => Promise<void>
  onDelete: () => Promise<void>
  enabled: boolean
  onFlipEnabled: () => void
}) => (
  <header class="detail-header">
    <ToList label={props.backLabel} onBack={props.onBack} />
    <Name
      record={props.provider.id}
      value={props.provider.name}
      label={t("providers.name")}
      onCommit={props.onRename}
      onFailed={saveFail}
    />
    <span class="spacer" />
    <Tip
      class="icon sm"
      label={t("providers.deleteProvider")}
      onClick={() => {
        const del = props.onDelete
        ask(
          t("providers.confirmDelete", { name: props.provider.name }),
          () => void del().catch(() => notify.error(t("common.deleteFailed"))),
        )
      }}
    >
      <Trash />
    </Tip>
    <Switch on={props.enabled} label={t("providers.enabled")} onFlip={props.onFlipEnabled} />
  </header>
)

/** The key field with its eye and copy, and the vault's button; leaving the row saves what was typed. */
export const ProviderKeyRow = <P extends { name: string; secret?: SecretId }>(props: {
  provider: P
  vault: readonly SecretView[]
  state: ProviderKey<P>
  onVault: () => void
  /** What stands after the vault's button. */
  children?: JSX.Element
}) => (
  <div
    class="row"
    onFocusOut={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && props.state.storeTyped()}
  >
    <div class="input-box grow">
      <SecretInput
        class="mono"
        masked={!props.state.reveal()}
        enterkeyhint="done"
        value={props.state.shown(props.provider)}
        placeholder={props.vault.find((s) => s.id === props.provider.secret)?.hint ?? t("providers.keyPlaceholder")}
        aria-label={t("providers.apiKey")}
        onInput={(e) => props.state.type(e.currentTarget.value)}
        onKeyDown={(e) => e.key === "Enter" && props.state.storeTyped()}
      />
      <Tip
        class="icon sm"
        label={props.state.reveal() ? t("common.hideKey") : t("common.showKey")}
        onClick={() => void props.state.flipReveal()}
      >
        <Show when={props.state.reveal()} fallback={<Eye />}>
          <EyeOff />
        </Show>
      </Tip>
      <Tip
        class="icon sm"
        label={t("common.copyKey")}
        onClick={() => void copyKey(props.state.copy(props.provider), props.state.setCopied)}
      >
        <Show when={props.state.copied()} fallback={<Copy />}>
          <Check />
        </Show>
      </Tip>
    </div>
    <Tip class="icon boxed" label={t("common.vault")} onClick={() => (props.state.storeTyped(), props.onVault())}>
      <Key />
    </Tip>
    {props.children}
  </div>
)

export const ProviderModels = <M extends string>(props: {
  /** The models the search leaves. */
  ids: readonly M[]
  /** Whether the provider has any, whatever the search. */
  any: boolean
  /** Whether there are enough of them to fold and search. */
  filter: boolean
  query: string
  onQuery: (query: string) => void
  testing: boolean
  onTestAll: () => void
  onStop: () => void
  /** The keys that add models, at the end of the title's line. */
  add: JSX.Element
  /** The one key an empty list offers. */
  addFirst: JSX.Element
  onRemove: (ids: readonly M[]) => void
  row: (id: () => M, twin: () => boolean) => JSX.Element
}) => {
  const [folded, setFolded] = createSignal(false)
  return (
    <div class="flex flex-col gap-2">
      <div class="block-title">
        <h3>{t("providers.models")}</h3>
        <Show when={props.filter}>
          <Tip
            class="icon sm"
            label={t("providers.toggleGroup")}
            aria-pressed={folded() ? "true" : "false"}
            onClick={() => setFolded(!folded())}
          >
            <Fold />
          </Tip>
          <InlineSearch
            code
            value={props.query}
            onInput={props.onQuery}
            placeholder={t("providers.searchModels")}
            label={t("providers.searchModelsLabel")}
          />
        </Show>
        <div class="right">
          <Show when={props.any}>
            <button type="button" class="btn sm" onClick={() => (props.testing ? props.onStop() : props.onTestAll())}>
              <Show when={props.testing} fallback={<Play aria-hidden="true" />}>
                <Stop aria-hidden="true" />
              </Show>
              <span>{props.testing ? t("providers.stop") : t("providers.probeAll")}</span>
            </button>
          </Show>
          {props.add}
        </div>
      </div>
      <div class="flex flex-col gap-3">
        <ModelGroups
          ids={props.ids}
          open={!folded()}
          fallback={
            <div class="setting-card items-center text-ink-3">
              <span>{props.query ? t("providers.noMatch") : t("providers.noModels")}</span>
              <Show when={!props.query}>{props.addFirst}</Show>
            </div>
          }
          actions={(ids) => (
            <Tip class="icon sm" label={t("providers.removeGroup")} onClick={quiet(() => props.onRemove(ids))}>
              <Trash />
            </Tip>
          )}
          row={props.row}
        />
      </div>
    </div>
  )
}
