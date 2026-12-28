// The settings page's MCP 工具 section (#371): the external MCP servers whose tools the agents may call, each with its
// address, its key from the vault, its proxy, whether it is trusted, and which of its tools are offered. A write that
// moves the endpoint asks the server for its tools (external-mcp.ts): the detail says when it is, and what went wrong.
import type { ExternalMcpPayload, ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import {
  ask,
  Avatar,
  blurField,
  dialogHandle,
  Drawer,
  Menu,
  Modal,
  Name,
  type Opener,
  type Pane,
  SecretInput,
  Switch,
  ToList,
} from "./controls.tsx"
import {
  addExternalMcp,
  countText,
  editExternalMcp,
  isAsking,
  isHeaderName,
  isServerUrl,
  refreshExternalMcp,
  removeExternalMcp,
  shownServers,
  without,
  withTools,
} from "./external-mcp.ts"
import { t, type Words, words } from "./i18n.ts"
import { Caret, Key, Plus, Refresh, Settings as Gear, Trash, Warning } from "./icons.tsx"
import { secrets } from "./library.ts"
import { SavedProxy } from "./providers.tsx"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"
import { VaultDrawer } from "./vault.tsx"
import { addSecret } from "./wire.ts"

const saveFail = () => notify.error(t("common.saveFailed"))
const FieldError = (props: { text?: string }) => (
  <Show when={props.text}>
    {(text) => (
      <p class="pl-0.5 text-caption text-danger wrap-anywhere" role="alert">
        {text()}
      </p>
    )}
  </Show>
)

export const ExternalMcp = (props: Pane) => {
  const servers = read(shownServers)
  const current = () => servers().find((s) => s.id === props.picked) ?? servers()[0]
  let openAdd: () => void = () => {}
  return (
    <>
      <aside class="master-card" aria-label={t("settings.mcp")}>
        <div class="master-list scroller top">
          <For each={servers()} keyed={(s) => s.id}>
            {(s) => (
              <button
                type="button"
                class="p-row"
                aria-selected={s().id === current()?.id ? "true" : "false"}
                onClick={() => (blurField(), props.onPick(s().id))}
              >
                <Avatar name={s().name} />
                <span class="p-name">{s().name}</span>
                <Show when={countText(s())}>{(n) => <span class="tag tabular-nums">{n()}</span>}</Show>
                <Show when={s().problem}>
                  {(p) => <Warning class="p-mark text-warn" aria-label={t(`externalMcp.problem.${p().code}`)} />}
                </Show>
              </button>
            )}
          </For>
        </div>
        <div class="master-foot row">
          <button type="button" class="btn" onClick={() => openAdd()}>
            <Plus /> <span>{t("externalMcp.add")}</span>
          </button>
        </div>
      </aside>
      <section class="detail-card" aria-label={t("externalMcp.detail")}>
        {/* keyed by id: another server is a fresh detail, a save is not */}
        <Show when={current()?.id} keyed fallback={<div class="empty">{t("externalMcp.none")}</div>}>
          {(id) => (
            <Show when={servers().find((s) => s.id === id)}>
              {(s) => <Detail server={s()} backLabel={props.backLabel} onBack={props.onBack} />}
            </Show>
          )}
        </Show>
      </section>
      <AddServer opener={(f) => (openAdd = () => f(undefined))} onAdded={props.onPick} />
    </>
  )
}

const Detail = (props: { server: ExternalMcpServer; backLabel: string | undefined; onBack: () => void }) => {
  const vault = read(secrets)
  const [vaultOpen, setVaultOpen] = createSignal(false)
  const [reqOpen, setReqOpen] = createSignal(false)
  const [urlError, setUrlError] = createSignal<Words | null>(null)
  const [headerError, setHeaderError] = createSignal<Words | null>(null)
  const id = () => props.server.id
  const asking = () => isAsking(id())
  const save = async (edit: (p: ExternalMcpPayload) => ExternalMcpPayload) => {
    if (!(await editExternalMcp(id(), edit))) throw new Error("save")
  }
  const pick = (edit: (p: ExternalMcpPayload) => ExternalMcpPayload) => void save(edit).catch(saveFail)
  const refresh = () => void refreshExternalMcp(id()).then((ok) => !ok && saveFail())
  const refuse = (error: unknown) => {
    saveFail()
    throw error
  }
  // A text the server would refuse stays in its field with the reason under it, and is not sent.
  const url = createTyped({
    record: id,
    saved: () => props.server.url,
    write: async (text) => {
      const next = text.trim()
      if (!isServerUrl(next)) {
        setUrlError(words(() => t("externalMcp.urlInvalid")))
        throw new Error("url")
      }
      setUrlError(null)
      await save((p) => ({ ...p, url: next })).catch(refuse)
    },
  })
  const header = createTyped({
    record: id,
    saved: () => props.server.header ?? "",
    write: async (text) => {
      const next = text.trim()
      if (next && !isHeaderName(next)) {
        setHeaderError(words(() => t("externalMcp.headerInvalid")))
        throw new Error("header")
      }
      setHeaderError(null)
      await save((p) => (next ? { ...p, header: next } : without(p, "header"))).catch(refuse)
    },
  })
  const proxyTag = () => {
    const p = props.server.proxy
    if (p === undefined) return undefined
    if (p === false) return t("providers.proxyDirect")
    if (p === "system") return t("providers.proxySystem")
    return t("providers.proxyCustom")
  }
  const remove = () => void removeExternalMcp(id()).catch(() => notify.error(t("common.deleteFailed")))
  return (
    <>
      <header class="detail-header">
        <ToList label={props.backLabel} onBack={props.onBack} />
        <Name
          record={id()}
          value={props.server.name}
          label={t("externalMcp.name")}
          onCommit={(name) => save((p) => ({ ...p, name }))}
          onFailed={saveFail}
        />
        <span class="spacer" />
        <Tip class="icon sm" label={t("externalMcp.refresh")} disabled={asking()} onClick={refresh}>
          <Refresh />
        </Tip>
        <Tip
          class="icon sm"
          label={t("externalMcp.delete")}
          onClick={() => ask(t("externalMcp.confirmDelete", { name: props.server.name }), remove)}
        >
          <Trash />
        </Tip>
      </header>
      <div class="detail-scroll scroller">
        <div class="flex flex-col gap-2">
          <div class="block-title">
            <h3>{t("externalMcp.url")}</h3>
            <Show when={props.server.header || proxyTag()}>
              <div class="right">
                <Show when={props.server.header}>{(h) => <span class="tag clip">{h()}</span>}</Show>
                <Show when={proxyTag()}>{(p) => <span class="tag">{p()}</span>}</Show>
              </div>
            </Show>
          </div>
          <div class="row">
            <div class="input-box grow">
              <input
                type="url"
                inputmode="url"
                autocomplete="off"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                value={url.text()}
                aria-label={t("externalMcp.url")}
                aria-invalid={urlError() ? "true" : undefined}
                onInput={(e) => (setUrlError(null), url.onInput(e))}
                onChange={url.onChange}
                onBlur={url.onBlur}
              />
            </div>
            <Tip class="icon boxed" label={t("externalMcp.requestSettings")} onClick={() => setReqOpen(true)}>
              <Gear />
            </Tip>
          </div>
          <FieldError text={urlError()?.text()} />
        </div>
        <div class="flex flex-col gap-2">
          <div class="block-title">
            <h3>{t("externalMcp.key")}</h3>
          </div>
          <div class="row">
            <Menu
              label={t("externalMcp.key")}
              value={props.server.secret ?? ""}
              placeholder={t("decision.noKey")}
              options={[
                { value: "", label: t("decision.noKey") },
                ...vault().map((s) => ({ value: s.id, label: `${s.name} · ${s.hint}` })),
              ]}
              stale={props.server.secret ? { value: props.server.secret, label: t("settings.removed") } : undefined}
              onPick={(k) => {
                if (!k) setHeaderError(null)
                pick((p) => (k ? { ...p, secret: k } : without(p, "secret", "header")))
              }}
            />
            <Tip class="icon boxed" label={t("common.vault")} onClick={() => setVaultOpen(true)}>
              <Key />
            </Tip>
          </div>
        </div>
        <div class="general-group">
          <div class="general-pref-row">
            <div class="general-pref-line">
              <span class="text-body font-medium text-ink">{t("externalMcp.trusted")}</span>
              <Switch
                label={t("externalMcp.trusted")}
                on={!!props.server.trusted}
                onFlip={() => pick((p) => (p.trusted ? without(p, "trusted") : { ...p, trusted: true }))}
              />
            </div>
          </div>
        </div>
        <Tools server={props.server} onPick={pick} />
      </div>
      <Drawer open={reqOpen()} label={t("externalMcp.requestSettings")} onClose={() => setReqOpen(false)}>
        <div class="drawer-body scroller">
          <div class="flex flex-col gap-2">
            <label class="field-group">
              <span class="label">{t("externalMcp.header")}</span>
              <div class="input-box sm">
                <input
                  type="text"
                  autocomplete="off"
                  autocapitalize="none"
                  autocorrect="off"
                  spellcheck="false"
                  value={header.text()}
                  placeholder="Authorization"
                  disabled={!props.server.secret}
                  aria-invalid={headerError() ? "true" : undefined}
                  onInput={(e) => (setHeaderError(null), header.onInput(e))}
                  onChange={header.onChange}
                  onBlur={header.onBlur}
                />
              </div>
            </label>
            <FieldError text={headerError()?.text()} />
          </div>
          <SavedProxy
            value={props.server.proxy}
            save={(proxy) => save((p) => (proxy === undefined ? without(p, "proxy") : { ...p, proxy }))}
          />
        </div>
      </Drawer>
      <Drawer open={vaultOpen()} label={t("common.vault")} onClose={() => setVaultOpen(false)}>
        <VaultDrawer for={undefined} onClose={() => setVaultOpen(false)} />
      </Drawer>
    </>
  )
}

const Tools = (props: {
  server: ExternalMcpServer
  onPick: (edit: (p: ExternalMcpPayload) => ExternalMcpPayload) => void
}) => {
  const tools = () => props.server.listing?.tools ?? []
  const asking = () => isAsking(props.server.id)
  const isOn = (name: string) => !props.server.off?.includes(name)
  const allOn = () => tools().every((x) => isOn(x.name))
  return (
    <Collapsible class="flex flex-col" defaultOpen aria-busy={asking() ? "true" : undefined}>
      <div class="block-title">
        <h3>{t("externalMcp.tools")}</h3>
        <Show when={countText(props.server)}>{(n) => <span class="tag tabular-nums">{n()}</span>}</Show>
        <Show when={asking()}>
          <span class="live-text text-footnote text-ink-3" role="status">
            {t("externalMcp.connecting")}
          </span>
        </Show>
        <div class="right">
          <Show when={tools().length > 1}>
            <button
              type="button"
              class="btn xs"
              onClick={() => {
                const on = !allOn()
                const names = tools().map((x) => x.name)
                props.onPick((p) => withTools(p, names, on))
              }}
            >
              {t(allOn() ? "externalMcp.allOff" : "externalMcp.allOn")}
            </button>
          </Show>
          <Show when={tools().length}>
            <CollapsibleTrigger
              class="icon sm [&_svg]:transition-[rotate] [&_svg]:duration-2 [&[data-open]_svg]:rotate-180"
              aria-label={t("externalMcp.toolList")}
            >
              <Caret trigger="none" aria-hidden="true" />
            </CollapsibleTrigger>
          </Show>
        </div>
      </div>
      <Show when={!asking() && props.server.problem}>
        {(p) => (
          <p class="warn mt-2" role="status">
            {t(`externalMcp.problem.${p().code}`)}
          </p>
        )}
      </Show>
      <CollapsiblePanel class="mcp-tools-panel">
        <ul class="flex flex-col gap-2 m-0 pt-2 px-4 pb-5">
          <For each={tools()} keyed={(x) => x.name}>
            {(tool) => {
              const title = () => tool().title?.trim() || tool().name
              const on = () => isOn(tool().name)
              return (
                <li class="general-group general-pref-row flex items-center gap-3">
                  <div class="flex flex-col flex-1 min-w-0 gap-0.5">
                    <div class="flex items-baseline gap-2 min-w-0">
                      <span class={{ "text-body truncate": true, "text-ink-3": !on() }}>{title()}</span>
                      <Show when={title() !== tool().name}>
                        <span class="text-caption text-ink-3 truncate">{tool().name}</span>
                      </Show>
                    </div>
                    <Show when={tool().description?.trim()}>
                      {(text) => <span class="text-footnote text-ink-3 line-clamp-2 wrap-anywhere">{text()}</span>}
                    </Show>
                  </div>
                  <Switch
                    label={title() === tool().title?.trim() ? `${title()} · ${tool().name}` : title()}
                    on={on()}
                    onFlip={() => {
                      const { name } = tool()
                      const next = !isOn(name)
                      props.onPick((p) => withTools(p, [name], next))
                    }}
                  />
                </li>
              )
            }}
          </For>
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  )
}

const FRESH = { name: "", url: "", key: "" }
const AddServer = (props: { opener: Opener<undefined>; onAdded: (id: string) => void }) => {
  const el = dialogHandle()
  const [draft, setDraft] = createSignal(FRESH)
  const [error, setError] = createSignal<Words | null>(null)
  const [submitting, setSubmitting] = createSignal(false)
  // the key a refused try already put in the vault, not put there twice
  let kept: { readonly value: string; readonly secret: SecretView } | undefined
  onSettled(() => {
    props.opener(() => {
      kept = undefined
      setDraft(FRESH)
      setError(null)
      void el.open()
    })
  })
  const submit = async (e: SubmitEvent) => {
    e.preventDefault()
    if (submitting()) return
    const name = draft().name.trim()
    const url = draft().url.trim()
    const key = draft().key.trim()
    if (!isServerUrl(url)) return void setError(words(() => t("externalMcp.urlInvalid")))
    setError(null)
    setSubmitting(true)
    try {
      if (key && kept?.value !== key)
        kept = { value: key, secret: await addSecret({ name, type: "auth_token", value: key }) }
      const id = await addExternalMcp({ name, url, ...(key && kept && { secret: kept.secret.id }) })
      el.close()
      props.onAdded(id)
    } catch {
      saveFail()
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal narrow title={t("externalMcp.add")} controller={el}>
      <form onSubmit={(e) => void submit(e)}>
        <div class="modal-body scroller flex flex-col gap-3">
          <label class="field-group">
            <span class="label">{t("externalMcp.name")}</span>
            <input
              class="field"
              type="text"
              required
              pattern=".*\S.*"
              value={draft().name}
              onInput={(e) => setDraft((d) => ({ ...d, name: e.currentTarget.value }))}
            />
          </label>
          <label class="field-group">
            <span class="label">{t("externalMcp.url")}</span>
            <input
              type="url"
              inputmode="url"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              class="field"
              required
              aria-invalid={error() ? "true" : undefined}
              value={draft().url}
              onInput={(e) => (setError(null), setDraft((d) => ({ ...d, url: e.currentTarget.value })))}
            />
          </label>
          <FieldError text={error()?.text()} />
          <label class="field-group">
            <span class="label">{t("externalMcp.key")}</span>
            <SecretInput
              class="field"
              value={draft().key}
              onInput={(e) => setDraft((d) => ({ ...d, key: e.currentTarget.value }))}
            />
          </label>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" onClick={() => el.close()}>
            {t("common.cancel")}
          </button>
          <button type="submit" class="btn primary" disabled={submitting()}>
            {t(submitting() ? "externalMcp.connecting" : "common.add")}
          </button>
        </div>
      </form>
    </Modal>
  )
}
