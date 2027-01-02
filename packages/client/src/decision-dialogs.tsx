// Decision provider request drawer and add provider/model modals.
import {
  DECISION_FORMATS,
  decisionUrl,
  type DecisionFormat,
  type DecisionProvider,
} from "@effect-tavern/provider/src/decision.ts"
import type { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { createSignal, Show, untrack } from "solid-js"
import { registry } from "./atom.ts"
import { proxyMode } from "./connections.ts"
import { Menu, type Opener, Switch } from "./controls.tsx"
import { patchDecisionProvider, putDecisionProvider, setDecisionActive } from "./decision-wire.ts"
import { t } from "./i18n.ts"
import { decision } from "./library.ts"
import { saveFail } from "./provider-key.ts"
import { AddModelModal, AddProviderModal } from "./provider-modals.tsx"
import { CodeInput, type ProxyMode, RequestDrawerShell, UrlInput } from "./provider-parts.tsx"

const FORMAT_OPTIONS = (Object.keys(DECISION_FORMATS) as DecisionFormat[]).map((f) => ({
  value: f,
  label: DECISION_FORMATS[f].name,
}))
const decisionOf = (id: string) => registry.get(decision).providers.find((p) => p.id === id)
export const withoutKey = <T extends object, K extends keyof T>(obj: T, k: K): Omit<T, K> => {
  const { [k]: _, ...rest } = obj
  return rest
}

const ServiceMenu = (props: { format: DecisionFormat; onPick: (format: DecisionFormat) => void }) => (
  <div class="field-group">
    <span class="label">{t("decision.service")}</span>
    <Menu label={t("decision.service")} value={props.format} options={FORMAT_OPTIONS} onPick={props.onPick} />
  </div>
)
/** The address with its exact switch, and under it where a request will go. */
const EndpointField = (props: {
  draft: { format: DecisionFormat; url: string; exact: boolean }
  onUrl: (url: string) => void
  onExact: (exact: boolean) => void
}) => (
  <div class="field-group">
    <div class="flex items-center justify-between gap-2 min-h-6">
      <span class="label">{t("providers.apiUrl")}</span>
      <span class="inline-flex items-center gap-1 text-caption text-ink-3">
        <span>{t("decision.exact")}</span>
        <Switch on={props.draft.exact} label={t("decision.exact")} onFlip={() => props.onExact(!props.draft.exact)} />
      </span>
    </div>
    <UrlInput
      value={props.draft.url}
      placeholder={DECISION_FORMATS[props.draft.format].url}
      aria-label={t("providers.apiUrl")}
      onInput={(e) => props.onUrl(e.currentTarget.value)}
    />
    <div class="resolved pl-0.5 font-mono text-caption text-ink-3 truncate">{decisionUrl(props.draft)}</div>
  </div>
)

interface DecisionRequestDraft {
  format: DecisionFormat
  url: string
  exact: boolean
  proxy: ProxyMode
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
  const save = async () => {
    const draft = r()
    if (!draft) return
    await props.ready()
    const headers = Object.fromEntries(draft.headers.map(([k, v]) => [k.trim(), v.trim()]).filter(([k]) => k))
    const proxy =
      draft.proxy === "inherit"
        ? undefined
        : draft.proxy === "direct"
          ? false
          : draft.proxy === "system"
            ? "system"
            : draft.proxyUrl.trim() || undefined
    const url = draft.url.trim()
    await patchDecisionProvider(props.id, (cur) => ({
      ...withoutKey(withoutKey(withoutKey(withoutKey(cur, "url"), "exact"), "proxy"), "headers"),
      format: draft.format,
      ...(url && { url }),
      ...(draft.exact && { exact: true }),
      ...(proxy !== undefined && { proxy }),
      ...(Object.keys(headers).length && { headers }),
    }))
  }
  return (
    <Show when={r()}>
      {(d) => (
        <RequestDrawerShell
          draft={d()}
          onProxy={(proxy) => edit((x) => ({ ...x, proxy }))}
          onProxyUrl={(proxyUrl) => edit((x) => ({ ...x, proxyUrl }))}
          onHeaders={(f) => edit((x) => ({ ...x, headers: f(x.headers) }))}
          onClose={props.onClose}
          save={save}
        >
          <ServiceMenu format={d().format} onPick={(format) => edit((x) => ({ ...x, format }))} />
          <EndpointField
            draft={d()}
            onUrl={(url) => edit((x) => ({ ...x, url }))}
            onExact={(exact) => edit((x) => ({ ...x, exact }))}
          />
        </RequestDrawerShell>
      )}
    </Show>
  )
}

export const AddDecisionModelDialog = (props: { id: ProviderId; opener: Opener<undefined> }) => {
  const placeholder = () => {
    const p = decisionOf(props.id)
    return p ? DECISION_FORMATS[p.format].model : DECISION_FORMATS.openrouter.model
  }
  return (
    <AddModelModal
      opener={props.opener}
      label={t("decision.model")}
      placeholder={placeholder()}
      onAdd={(modelId) => {
        const p = decisionOf(props.id)
        if (!p) return
        const activate = !registry.get(decision).active && p.enabled
        void patchDecisionProvider(p.id, (cur) => ({
          ...cur,
          models: cur.models.includes(modelId) ? cur.models : [...cur.models, modelId],
        }))
          .then(() => (activate ? setDecisionActive({ provider: p.id, model: modelId }) : undefined))
          .catch(saveFail)
      }}
    />
  )
}

interface NewDecision {
  name: string
  key: string
  format: DecisionFormat
  url: string
  exact: boolean
  model: string
}
const NEW_DECISION: NewDecision = { name: "", key: "", format: "openrouter", url: "", exact: false, model: "" }
const createDecision = async (id: ProviderId, d: NewDecision, secret?: SecretId): Promise<void> => {
  // oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
  const model = d.model.trim() as ModelId
  const activate = !!model && !registry.get(decision).active
  await putDecisionProvider({
    id,
    name: d.name,
    enabled: true,
    format: d.format,
    ...(d.url.trim() && { url: d.url.trim() }),
    ...(d.exact && { exact: true }),
    ...(secret && { secret }),
    models: model ? [model] : [],
  })
  // The provider is in by now: a pick refused is one to make again on its page, not a provider to add again.
  if (activate) await setDecisionActive({ provider: id, model }).catch(saveFail)
}
export const AddDecisionProviderDialog = (props: { opener: Opener<undefined>; onAdded: (id: ProviderId) => void }) => (
  <AddProviderModal
    title={t("decision.addCustom")}
    opener={props.opener}
    blank={NEW_DECISION}
    namePlaceholder={(d) => DECISION_FORMATS[d.format].name}
    onCreate={createDecision}
    onAdded={props.onAdded}
  >
    {(draft, edit) => (
      <>
        <div class="grid grid-cols-2 gap-3">
          <ServiceMenu format={draft().format} onPick={(format) => edit((d) => ({ ...d, format }))} />
          <label class="field-group">
            <span class="label">{t("decision.modelOptional")}</span>
            <CodeInput
              placeholder={DECISION_FORMATS[draft().format].model}
              value={draft().model}
              onInput={(e) => edit((d) => ({ ...d, model: e.currentTarget.value }))}
            />
          </label>
        </div>
        <EndpointField
          draft={draft()}
          onUrl={(url) => edit((d) => ({ ...d, url }))}
          onExact={(exact) => edit((d) => ({ ...d, exact }))}
        />
      </>
    )}
  </AddProviderModal>
)
