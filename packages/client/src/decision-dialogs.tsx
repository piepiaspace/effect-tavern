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
import {
  AddModelModal,
  AddProviderModal,
  CodeInput,
  type ProxyMode,
  RequestDrawerShell,
  saveFail,
  UrlInput,
  withoutKey,
} from "./provider-parts.tsx"

const FORMAT_OPTIONS = (Object.keys(DECISION_FORMATS) as DecisionFormat[]).map((f) => ({
  value: f,
  label: DECISION_FORMATS[f].name,
}))
const decisionOf = (id: string) => registry.get(decision).providers.find((p) => p.id === id)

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
    const curDraft = r()
    if (!curDraft) return false
    await props.ready()
    const headers = Object.fromEntries(curDraft.headers.map(([k, v]) => [k.trim(), v.trim()]).filter(([k]) => k))
    const proxy =
      curDraft.proxy === "inherit"
        ? undefined
        : curDraft.proxy === "direct"
          ? false
          : curDraft.proxy === "system"
            ? "system"
            : curDraft.proxyUrl.trim() || undefined
    const url = curDraft.url.trim()
    await patchDecisionProvider(props.id, (cur) => ({
      ...withoutKey(withoutKey(withoutKey(withoutKey(cur, "url"), "exact"), "proxy"), "headers"),
      format: curDraft.format,
      ...(url && { url }),
      ...(curDraft.exact && { exact: true }),
      ...(proxy !== undefined && { proxy }),
      ...(Object.keys(headers).length && { headers }),
    }))
  }
  return (
    <Show when={r()}>
      {(d) => (
        <RequestDrawerShell
          proxy={d().proxy}
          proxyUrl={d().proxyUrl}
          headers={d().headers}
          onProxy={(proxy) => edit((x) => ({ ...x, proxy }))}
          onProxyUrl={(proxyUrl) => edit((x) => ({ ...x, proxyUrl }))}
          onHeaders={(f) => edit((x) => ({ ...x, headers: f(x.headers) }))}
          onClose={props.onClose}
          onSave={save}
        >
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
      code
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

export const AddDecisionProviderDialog = (props: { opener: Opener<undefined>; onAdded: (id: ProviderId) => void }) => {
  const fresh = () => ({
    name: "",
    key: "",
    format: "openrouter" as DecisionFormat,
    url: "",
    exact: false,
    model: "",
  })
  const [draft, setDraft] = createSignal(fresh())
  let activateModel: ModelId | undefined
  const create = async (id: ProviderId, secret: SecretId | undefined) => {
    const d = draft()
    const modelTrimmed = d.model.trim()
    // oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
    const models = modelTrimmed ? [modelTrimmed as ModelId] : []
    activateModel = models.length > 0 && !registry.get(decision).active ? models[0] : undefined
    await putDecisionProvider({
      id,
      name: d.name.trim(),
      enabled: true,
      format: d.format,
      ...(d.url.trim() && { url: d.url.trim() }),
      ...(d.exact && { exact: true }),
      ...(secret && { secret }),
      models,
    })
  }
  const afterCreate = async (id: ProviderId) => {
    if (activateModel) await setDecisionActive({ provider: id, model: activateModel })
  }
  return (
    <AddProviderModal
      title={t("decision.addCustom")}
      bodyClass="gap-3"
      opener={props.opener}
      onOpen={() => setDraft(fresh())}
      draft={draft()}
      name={draft().name}
      namePlaceholder={DECISION_FORMATS[draft().format].name}
      onName={(name) => setDraft((d) => ({ ...d, name }))}
      keyValue={draft().key}
      onKey={(key) => setDraft((d) => ({ ...d, key }))}
      onAdded={props.onAdded}
      onCreate={create}
      onAfterCreate={afterCreate}
    >
      <div class="grid grid-cols-2 gap-3">
        <div class="field-group">
          <span class="label">{t("decision.service")}</span>
          <Menu
            label={t("decision.service")}
            value={draft().format}
            options={FORMAT_OPTIONS}
            onPick={(format) => setDraft((d) => ({ ...d, format }))}
          />
        </div>
        <label class="field-group">
          <span class="label">{t("decision.modelOptional")}</span>
          <CodeInput
            placeholder={DECISION_FORMATS[draft().format].model}
            value={draft().model}
            onInput={(e) => setDraft((d) => ({ ...d, model: e.currentTarget.value }))}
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
              onFlip={() => setDraft((d) => ({ ...d, exact: !d.exact }))}
            />
          </span>
        </div>
        <UrlInput
          value={draft().url}
          placeholder={DECISION_FORMATS[draft().format].url}
          aria-label={t("providers.apiUrl")}
          onInput={(e) => setDraft((d) => ({ ...d, url: e.currentTarget.value }))}
        />
        <div class="resolved pl-0.5 font-mono text-caption text-ink-3 truncate">
          {decisionUrl({ format: draft().format, url: draft().url, exact: draft().exact })}
        </div>
      </div>
    </AddProviderModal>
  )
}
