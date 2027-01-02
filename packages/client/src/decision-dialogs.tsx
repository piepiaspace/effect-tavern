// Decision provider request drawer and add provider/model modals.
import {
  DECISION_FORMATS,
  decisionUrl,
  type DecisionFormat,
  type DecisionProvider,
} from "@effect-tavern/provider/src/decision.ts"
import { validProxyAddress } from "@effect-tavern/provider/src/proxy.ts"
import type { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { createSignal, For, omit, onSettled, Show, untrack } from "solid-js"
import { registry } from "./atom.ts"
import { proxyMode } from "./connections.ts"
import {
  DialogFoot,
  dialogHandle,
  Menu,
  Modal,
  newId,
  type Opener,
  SecretInput,
  Switch,
  TextInput,
} from "./controls.tsx"
import { patchDecisionProvider, putDecisionProvider, setDecisionActive } from "./decision-wire.ts"
import { t, type Words, words } from "./i18n.ts"
import { Close, Plus } from "./icons.tsx"
import { decision } from "./library.ts"
import { errorText } from "./response.ts"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { addSecret, deleteSecret } from "./wire.ts"

const saveFail = () => notify.error(t("common.saveFailed"))
const FORMAT_OPTIONS = (Object.keys(DECISION_FORMATS) as DecisionFormat[]).map((f) => ({
  value: f,
  label: DECISION_FORMATS[f].name,
}))
const decisionOf = (id: string) => registry.get(decision).providers.find((p) => p.id === id)
export const withoutKey = <T extends object, K extends keyof T>(obj: T, k: K): Omit<T, K> => {
  const { [k]: _, ...rest } = obj
  return rest
}

type InputProps = Parameters<typeof TextInput>[0]
const CodeInput = (props: InputProps) => {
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
const ERR_CLS = "pl-0.5 font-mono text-caption text-danger wrap-anywhere overflow-hidden"
const ErrLine = (p: { text?: string }) => (
  <Show when={p.text}>
    {(m) => (
      <div class={ERR_CLS} role="alert">
        {m()}
      </div>
    )}
  </Show>
)

interface DecisionRequestDraft {
  format: DecisionFormat
  url: string
  exact: boolean
  proxy: "inherit" | "system" | "direct" | "custom"
  proxyUrl: string
  headers: [string, string][]
}
const draftOf = (p: DecisionProvider): DecisionRequestDraft => {
  const proxy = proxyMode(p.proxy)
  return {
    format: p.format,
    url: p.url ?? "",
    exact: !!p.exact,
    proxy,
    proxyUrl: typeof p.proxy === "string" && proxy === "custom" ? p.proxy : "",
    headers: Object.entries(p.headers ?? {}),
  }
}

export const DecisionRequestDrawer = (props: { id: ProviderId; ready: () => Promise<void>; onClose: () => void }) => {
  const start = untrack(() => decisionOf(props.id))
  const [r, setR] = createSignal<DecisionRequestDraft | undefined>(start && draftOf(start))
  const edit = (f: (d: DecisionRequestDraft) => DecisionRequestDraft) => setR((x) => (x ? f(x) : x))
  const [error, setError] = createSignal<Words | null>(null)
  const invalid = () => {
    const d = r()
    return d?.proxy === "custom" && !!d.proxyUrl.trim() && !validProxyAddress(d.proxyUrl.trim())
  }
  const save = async () => {
    if (invalid()) return
    const d = r()
    if (!d) return
    try {
      await props.ready()
      const headers = Object.fromEntries(d.headers.map(([k, v]) => [k.trim(), v.trim()]).filter(([k]) => k))
      const proxy =
        d.proxy === "inherit"
          ? undefined
          : d.proxy === "direct"
            ? false
            : d.proxy === "system"
              ? "system"
              : d.proxyUrl.trim() || undefined
      const url = d.url.trim()
      await patchDecisionProvider(props.id, (cur) => ({
        ...withoutKey(withoutKey(withoutKey(withoutKey(cur, "url"), "exact"), "proxy"), "headers"),
        format: d.format,
        ...(url && { url }),
        ...(d.exact && { exact: true }),
        ...(proxy !== undefined && { proxy }),
        ...(Object.keys(headers).length && { headers }),
      }))
      props.onClose()
    } catch (e) {
      setError(words(() => errorText(e)))
    }
  }
  return (
    <Show when={r()}>
      {(d) => (
        <>
          <div class="drawer-head">
            <h3>{t("providers.requestConfig")}</h3>
            <span class="spacer" />
            <Tip class="icon sm" label={t("common.close")} onClick={() => props.onClose()}>
              <Close />
            </Tip>
          </div>
          <div class="drawer-body scroller">
            <div class="field-group">
              <span class="label">{t("decision.service")}</span>
              <Menu
                label={t("decision.service")}
                value={d().format}
                options={FORMAT_OPTIONS}
                onPick={(format) => edit((x) => ({ ...x, format }))}
              />
            </div>
            <div class="field-group">
              <div class="flex items-center justify-between gap-2 min-h-6">
                <span class="label">{t("providers.apiUrl")}</span>
                <span class="inline-flex items-center gap-1 text-caption text-ink-3">
                  <span>{t("decision.exact")}</span>
                  <Switch
                    on={d().exact}
                    label={t("decision.exact")}
                    onFlip={() => edit((x) => ({ ...x, exact: !x.exact }))}
                  />
                </span>
              </div>
              <UrlInput
                value={d().url}
                placeholder={DECISION_FORMATS[d().format].url}
                aria-label={t("providers.apiUrl")}
                onInput={(e) => edit((x) => ({ ...x, url: e.currentTarget.value }))}
              />
              <div class="resolved pl-0.5 font-mono text-caption text-ink-3 truncate">
                {decisionUrl({ format: d().format, url: d().url, exact: d().exact })}
              </div>
            </div>
            <div class="drawer-more">
              <div class="field-group">
                <span class="label">{t("providers.proxy")}</span>
                <Menu
                  small
                  label={t("providers.proxy")}
                  value={d().proxy}
                  options={[
                    { value: "inherit", label: t("providers.proxyInherit") },
                    { value: "system", label: t("providers.proxySystem") },
                    { value: "direct", label: t("providers.proxyDirect") },
                    { value: "custom", label: t("providers.proxyCustom") },
                  ]}
                  onPick={(proxy) => edit((x) => ({ ...x, proxy }))}
                />
              </div>
              <Show when={d().proxy === "custom"}>
                <div class="input-box sm">
                  <UrlInput
                    bare
                    placeholder="http://127.0.0.1:7890"
                    aria-label={t("providers.proxyUrl")}
                    value={d().proxyUrl}
                    onInput={(e) => edit((x) => ({ ...x, proxyUrl: e.currentTarget.value }))}
                  />
                </div>
                <ErrLine text={invalid() ? t("providers.proxyInvalid") : undefined} />
              </Show>
              <div class="field-group">
                <span class="label">{t("providers.headers")}</span>
                <For each={d().headers} keyed={false}>
                  {(h, i) => (
                    <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-2 items-center">
                      <div class="input-box sm">
                        <CodeInput
                          bare
                          placeholder={t("providers.headerName")}
                          aria-label={t("providers.headerNameLabel")}
                          value={h()[0]}
                          onInput={(e) => {
                            const k = e.currentTarget.value
                            edit((x) => ({ ...x, headers: x.headers.map((y, j) => (j === i ? [k, y[1]] : y)) }))
                          }}
                        />
                      </div>
                      <div class="input-box sm">
                        <CodeInput
                          bare
                          placeholder={t("providers.headerValue")}
                          aria-label={t("providers.headerValueLabel")}
                          value={h()[1]}
                          onInput={(e) => {
                            const v = e.currentTarget.value
                            edit((x) => ({ ...x, headers: x.headers.map((y, j) => (j === i ? [y[0], v] : y)) }))
                          }}
                        />
                      </div>
                      <Tip
                        class="icon sm"
                        label={t("providers.removeHeader")}
                        onClick={() => edit((x) => ({ ...x, headers: x.headers.filter((_, j) => j !== i) }))}
                      >
                        <Close />
                      </Tip>
                    </div>
                  )}
                </For>
                <button
                  type="button"
                  class="btn sm ghost self-start"
                  onClick={() => edit((x) => ({ ...x, headers: [...x.headers, ["", ""]] }))}
                >
                  <Plus aria-hidden="true" /> <span>{t("providers.addHeader")}</span>
                </button>
              </div>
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
      )}
    </Show>
  )
}

export const AddDecisionModelDialog = (props: { id: ProviderId; opener: Opener<undefined> }) => {
  const el = dialogHandle()
  const [model, setModel] = createSignal("")
  onSettled(() => {
    props.opener(() => (setModel(""), void el.open()))
  })
  const placeholder = () => {
    const p = decisionOf(props.id)
    return p ? DECISION_FORMATS[p.format].model : DECISION_FORMATS.openrouter.model
  }
  return (
    <Modal title={t("models.addModel")} narrow controller={el}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const id = model().trim()
          const p = decisionOf(props.id)
          if (p && id) {
            // oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
            const modelId = id as ModelId
            const activate = !registry.get(decision).active && p.enabled
            void patchDecisionProvider(p.id, (cur) => ({
              ...cur,
              models: cur.models.includes(modelId) ? cur.models : [...cur.models, modelId],
            }))
              .then(() => (activate ? setDecisionActive({ provider: p.id, model: modelId }) : undefined))
              .catch(saveFail)
          }
          el.close()
        }}
      >
        <div class="modal-body scroller">
          <label class="field-group">
            <span class="label">
              {t("decision.model")} <span class="text-danger">*</span>
            </span>
            <CodeInput
              required
              placeholder={placeholder()}
              value={model()}
              onInput={(e) => setModel(e.currentTarget.value)}
            />
          </label>
        </div>
        <DialogFoot onCancel={() => el.close()}>
          <button type="submit" class="btn primary">
            {t("common.add")}
          </button>
        </DialogFoot>
      </form>
    </Modal>
  )
}

export const AddDecisionProviderDialog = (props: { opener: Opener<undefined>; onAdded: (id: ProviderId) => void }) => {
  const el = dialogHandle()
  const fresh = () => ({
    name: "",
    key: "",
    format: "openrouter" as DecisionFormat,
    url: "",
    exact: false,
    model: "",
  })
  const [draft, setDraft] = createSignal(fresh())
  const [submitting, setSubmitting] = createSignal(false)
  const [error, setError] = createSignal<Words | null>(null)
  const edit = (fn: (d: ReturnType<typeof fresh>) => ReturnType<typeof fresh>) => {
    setError(null)
    setDraft(fn)
  }
  onSettled(() => {
    props.opener(() => (setDraft(fresh()), setError(null), void el.open()))
  })
  const submit = async (e: SubmitEvent) => {
    e.preventDefault()
    if (submitting()) return
    setSubmitting(true)
    setError(null)
    let createdSecretId: string | undefined
    let providerSaved = false
    try {
      const d = draft()
      const id = newId("provider")
      const s = d.key.trim()
        ? await addSecret({ name: d.name.trim(), type: "api_key", value: d.key.trim() })
        : undefined
      createdSecretId = s?.id
      const modelTrimmed = d.model.trim()
      // oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
      const models = modelTrimmed ? [modelTrimmed as ModelId] : []
      const shouldActivate = models.length > 0 && !registry.get(decision).active
      await putDecisionProvider({
        id,
        name: d.name.trim(),
        enabled: true,
        format: d.format,
        ...(d.url.trim() && { url: d.url.trim() }),
        ...(d.exact && { exact: true }),
        ...(s && { secret: s.id }),
        models,
      })
      providerSaved = true
      if (shouldActivate) await setDecisionActive({ provider: id, model: models[0] })
      el.close()
      props.onAdded(id)
    } catch (err) {
      if (createdSecretId && !providerSaved) await deleteSecret(createdSecretId).catch(() => undefined)
      setError(words(() => errorText(err)))
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <Modal title={t("decision.addCustom")} controller={el}>
      <form onSubmit={(e) => void submit(e)}>
        <div class="modal-body scroller gap-3">
          <div class="grid grid-cols-2 gap-3">
            <label class="field-group">
              <span class="label">
                {t("providers.name")} <span class="text-danger">*</span>
              </span>
              <TextInput
                required
                placeholder={DECISION_FORMATS[draft().format].name}
                value={draft().name}
                onInput={(e) => edit((d) => ({ ...d, name: e.currentTarget.value }))}
              />
            </label>
            <label class="field-group">
              <span class="label">{t("providers.apiKey")}</span>
              <SecretInput
                class="field mono"
                placeholder={t("providers.enterKey")}
                value={draft().key}
                onInput={(e) => edit((d) => ({ ...d, key: e.currentTarget.value }))}
              />
            </label>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div class="field-group">
              <span class="label">{t("decision.service")}</span>
              <Menu
                label={t("decision.service")}
                value={draft().format}
                options={FORMAT_OPTIONS}
                onPick={(format) => edit((d) => ({ ...d, format }))}
              />
            </div>
            <label class="field-group">
              <span class="label">{t("decision.modelOptional")}</span>
              <CodeInput
                placeholder={DECISION_FORMATS[draft().format].model}
                value={draft().model}
                onInput={(e) => edit((d) => ({ ...d, model: e.currentTarget.value }))}
              />
            </label>
          </div>
          <div class="field-group">
            <div class="flex items-center justify-between gap-2 min-h-6">
              <span class="label">{t("providers.apiUrl")}</span>
              <span class="inline-flex items-center gap-1 text-caption text-ink-3">
                <span>{t("decision.exact")}</span>
                <Switch
                  on={draft().exact}
                  label={t("decision.exact")}
                  onFlip={() => edit((d) => ({ ...d, exact: !d.exact }))}
                />
              </span>
            </div>
            <UrlInput
              value={draft().url}
              placeholder={DECISION_FORMATS[draft().format].url}
              aria-label={t("providers.apiUrl")}
              onInput={(e) => edit((d) => ({ ...d, url: e.currentTarget.value }))}
            />
            <div class="resolved pl-0.5 font-mono text-caption text-ink-3 truncate">
              {decisionUrl({ format: draft().format, url: draft().url, exact: draft().exact })}
            </div>
          </div>
          <ErrLine text={error()?.text()} />
        </div>
        <DialogFoot onCancel={() => el.close()}>
          <button type="submit" class="btn primary" disabled={submitting()}>
            {t("common.add")}
          </button>
        </DialogFoot>
      </form>
    </Modal>
  )
}
