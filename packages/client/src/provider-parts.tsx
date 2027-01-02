// Shared form inputs, detail chrome, request drawer shell, and modal primitives for LLM & Decision providers.
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import { validProxyAddress } from "@effect-tavern/provider/src/proxy.ts"
import type { SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { JSX } from "@solidjs/web"
import { createSignal, For, omit, Show } from "solid-js"
import { ask, copyKey, InlineSearch, Menu, Name, SecretInput, Switch, TextInput, ToList } from "./controls.tsx"
import { t, type Words, words } from "./i18n.ts"
import { Check, Close, Copy, Eye, EyeOff, Fold, Key, Play, Plus, Stop, Trash } from "./icons.tsx"
import { ModelGroups } from "./model-groups.tsx"
import {
  createProviderKey,
  deleteFail,
  hit,
  type ProviderKeyState,
  type ProxyMode,
  quiet,
  saveFail,
  withoutKey,
} from "./provider-key.ts"
import { AddModelModal, AddProviderModal } from "./provider-modals.tsx"
import { errorText } from "./response.ts"
import { Tip } from "./tooltip.tsx"

export { AddModelModal, AddProviderModal, createProviderKey, hit, type ProxyMode, quiet, saveFail, withoutKey }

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

export const ProxyAddress = (props: { value: string; onInput: (v: string) => void; onBlur?: (v: string) => void }) => (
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

type HeaderUpdater = (prev: [string, string][]) => [string, string][]
const HeaderRows = (props: { headers: readonly [string, string][]; onChange: (f: HeaderUpdater) => void }) => {
  const setCell = (i: number, col: 0 | 1, v: string) =>
    props.onChange((prev) => prev.map((y, j) => (j === i ? (col ? [y[0], v] : [v, y[1]]) : y)))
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
              onClick={() => props.onChange((prev) => prev.filter((_, j) => j !== i))}
            >
              <Close />
            </Tip>
          </div>
        )}
      </For>
      <button
        type="button"
        class="btn sm ghost self-start"
        onClick={() => props.onChange((prev) => [...prev, ["", ""]])}
      >
        <Plus aria-hidden="true" /> <span>{t("providers.addHeader")}</span>
      </button>
    </div>
  )
}

export const RequestDrawerShell = (props: {
  children: JSX.Element
  proxyBeside?: JSX.Element
  proxy: ProxyMode
  proxyUrl: string
  headers: readonly [string, string][]
  onProxy: (proxy: ProxyMode) => void
  onProxyUrl: (proxyUrl: string) => void
  onHeaders: (f: HeaderUpdater) => void
  onSave: () => Promise<boolean | void>
  onClose: () => void
}) => {
  const [error, setError] = createSignal<Words | null>(null)
  const invalid = () => props.proxy === "custom" && !!props.proxyUrl.trim() && !validProxyAddress(props.proxyUrl.trim())
  const save = async () => {
    if (invalid()) return
    try {
      if ((await props.onSave()) !== false) props.onClose()
    } catch (e) {
      setError(words(() => errorText(e)))
    }
  }
  const proxyField = () => <ProxyField label={t("providers.proxy")} inherit mode={props.proxy} onMode={props.onProxy} />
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
          <Show when={props.proxyBeside} fallback={proxyField()}>
            {(beside) => (
              <div class="grid grid-cols-2 gap-3">
                {beside()}
                {proxyField()}
              </div>
            )}
          </Show>
          <Show when={props.proxy === "custom"}>
            <ProxyAddress value={props.proxyUrl} onInput={props.onProxyUrl} />
            <ErrLine text={invalid() ? t("providers.proxyInvalid") : undefined} />
          </Show>
          <HeaderRows headers={props.headers} onChange={props.onHeaders} />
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

export const ProviderDetailHeader = (props: {
  id: string
  name: string
  backLabel: string | undefined
  onBack: () => void
  onRename: (name: string) => Promise<unknown>
  onDelete: () => Promise<unknown>
  enabled: boolean
  onFlipEnabled: () => void
}) => (
  <header class="detail-header">
    <ToList label={props.backLabel} onBack={props.onBack} />
    <Name
      record={props.id}
      value={props.name}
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
        ask(t("providers.confirmDelete", { name: props.name }), () => void del().catch(deleteFail))
      }}
    >
      <Trash />
    </Tip>
    <Switch on={props.enabled} label={t("providers.enabled")} onFlip={props.onFlipEnabled} />
  </header>
)

export const ProviderKeyRow = <T extends { name: string; secret?: SecretId }>(props: {
  provider: T
  vault: readonly SecretView[]
  keyState: ProviderKeyState<T>
  onVault: () => void
  trailing?: JSX.Element
}) => (
  <div
    class="row"
    onFocusOut={(e) =>
      !e.currentTarget.contains(e.relatedTarget as Node | null) &&
      props.keyState.typed().trim() &&
      void props.keyState.storeKey()
    }
  >
    <div class="input-box grow">
      <SecretInput
        class="mono"
        masked={!props.keyState.reveal()}
        enterkeyhint="done"
        value={props.keyState.shownKey(props.provider)}
        placeholder={props.vault.find((s) => s.id === props.provider.secret)?.hint ?? t("providers.keyPlaceholder")}
        aria-label={t("providers.apiKey")}
        onInput={(e) => (props.keyState.setTyped(e.currentTarget.value), props.keyState.setPlain(null))}
        onKeyDown={(e) => e.key === "Enter" && void props.keyState.storeKey()}
      />
      <Tip
        class="icon sm"
        label={props.keyState.reveal() ? t("common.hideKey") : t("common.showKey")}
        onClick={() => void props.keyState.flipReveal()}
      >
        <Show when={props.keyState.reveal()} fallback={<Eye />}>
          <EyeOff />
        </Show>
      </Tip>
      <Tip
        class="icon sm"
        label={t("common.copyKey")}
        onClick={() =>
          void copyKey(props.keyState.typed().trim() || props.keyState.stored(props.provider), props.keyState.setCopied)
        }
      >
        <Show when={props.keyState.copied()} fallback={<Copy />}>
          <Check />
        </Show>
      </Tip>
    </div>
    <Tip
      class="icon boxed"
      label={t("common.vault")}
      onClick={() => (props.keyState.typed().trim() && void props.keyState.storeKey(), props.onVault())}
    >
      <Key />
    </Tip>
    {props.trailing}
  </div>
)

export const ProviderModelsSection = <T extends string>(props: {
  total: number
  ids: readonly T[]
  showFilter: boolean
  query: string
  onQuery: (q: string) => void
  batchProbing: boolean
  onProbeAll: () => void
  onStopProbe: () => void
  rightActions: JSX.Element
  emptyAction: JSX.Element
  onRemoveGroup: (ids: readonly T[]) => void
  row: (id: () => T, twin: () => boolean) => JSX.Element
}) => {
  const [folded, setFolded] = createSignal(false)
  return (
    <div class="flex flex-col gap-2">
      <div class="block-title">
        <h3>{t("providers.models")}</h3>
        <Show when={props.showFilter}>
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
          <Show when={props.total}>
            <button
              type="button"
              class="btn sm"
              onClick={() => (props.batchProbing ? props.onStopProbe() : props.onProbeAll())}
            >
              <Show when={props.batchProbing} fallback={<Play aria-hidden="true" />}>
                <Stop aria-hidden="true" />
              </Show>
              <span>{props.batchProbing ? t("providers.stop") : t("providers.probeAll")}</span>
            </button>
          </Show>
          {props.rightActions}
        </div>
      </div>
      <div class="flex flex-col gap-3">
        <ModelGroups
          ids={props.ids}
          open={!folded()}
          fallback={
            <div class="setting-card items-center text-ink-3">
              <span>{props.query ? t("providers.noMatch") : t("providers.noModels")}</span>
              <Show when={!props.query}>{props.emptyAction}</Show>
            </div>
          }
          actions={(ids) => (
            <Tip class="icon sm" label={t("providers.removeGroup")} onClick={quiet(() => props.onRemoveGroup(ids))}>
              <Trash />
            </Tip>
          )}
          row={props.row}
        />
      </div>
    </div>
  )
}
