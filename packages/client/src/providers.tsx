// Settings 模型服务 section: LLM and Decision provider lists, detail panes, request & model-sync drawers, and add modals.
import type { DecisionProvider } from "@effect-tavern/provider/src/decision.ts"
import { validProxyAddress } from "@effect-tavern/provider/src/proxy.ts"
import type { ModelEntry, Probe, Provider } from "@effect-tavern/provider/src/providers.ts"
import { normalize, plan, type Format, type UrlCode } from "@effect-tavern/provider/src/url.ts"
import type { ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js"
import { read } from "./bridge.ts"
import {
  Avatar,
  Drawer,
  FORMAT,
  Menu,
  type Opener,
  SearchField,
  Segment,
  Switch,
  ToList,
  type Pane,
} from "./controls.tsx"
import { AddDecisionProviderDialog } from "./decision-dialogs.tsx"
import { DecisionProviderDetail } from "./decision-providers.tsx"
import { patchDecisionProvider } from "./decision-wire.ts"
import { Close, Key, Lightning, Minus, Settings as Gear, Plus, Sync } from "./icons.tsx"
import { ModelFace, ModelGroups } from "./model-groups.tsx"
import { byName, groupedModels } from "./model-name.ts"
import { ProbeButton, ProbeError, verdict } from "./probe-view.tsx"
import { AddModelDialog, addModels, ModelDialog, removeModels } from "./models.tsx"
import { applied, correctedModels, FORMATS, proxyMode, requestOf, staleModels, type Request } from "./connections.ts"
import { createProbing, IDLE, result, type Slot } from "./probe.ts"
import { pendingTable } from "./pending.ts"
import { decision, defaultProxy, nameTable, providers, secrets } from "./library.ts"
import { registry } from "./atom.ts"
import {
  AddProviderModal,
  createProviderKey,
  ERR_CLS,
  ErrLine,
  hit,
  ProviderDetailHeader,
  ProviderKeyRow,
  ProviderModelsSection,
  ProxyAddress,
  ProxyField,
  quiet,
  RequestDrawerShell,
  saveFail,
  UrlInput,
} from "./provider-parts.tsx"
import { Tip } from "./tooltip.tsx"
import { VaultDrawer } from "./vault.tsx"
import { wide } from "./viewport.ts"
import { t, type Words, words } from "./i18n.ts"
import { CONNECTION_REFUSED, errorText } from "./response.ts"
import { createTyped } from "./typed.ts"
import {
  deleteProvider,
  listModels,
  patchProvider,
  providersSaved,
  putProvider,
  testProvider,
  type Listed,
} from "./wire.ts"

const isUrlError = (e: unknown): e is Error & { _tag: "tavern/UrlError"; code: UrlCode } =>
  e instanceof Error && "_tag" in e && e._tag === "tavern/UrlError" && "code" in e && typeof e.code === "string"
const preview = (format: Format, url: string, exact: boolean | undefined, model = "{model}") => {
  try {
    return { ok: true, text: plan(format, normalize(format, url, exact ? "exact-prefix" : "infer"), model).stream }
  } catch (e) {
    if (!isUrlError(e)) throw e
    return { ok: false, text: t(CONNECTION_REFUSED[e.code]) }
  }
}

const providerOf = (id: string) => registry.get(providers).find((p) => p.id === id)
const setUrl = (p: Provider, f: Format, url: string): Provider["endpoints"] => {
  const { [f]: old, ...rest } = p.endpoints
  return url.trim() ? { ...rest, [f]: { ...old, url: url.trim() } } : rest
}

const resolvedCls = (ok: boolean) =>
  ok ? "resolved pl-0.5 font-mono text-caption text-ink-3 truncate" : ["resolved", ERR_CLS]

/** Shared 3-format endpoint list used by both RequestDrawer and AddProviderDialog. */
const EndpointFormats = (props: {
  defaultFormat: Format | undefined
  onDefault: (f: Format) => void
  urlOf: (f: Format) => string
  onUrl: (f: Format, url: string) => void
  placeholderOf: (f: Format) => string
  exactPrefix?: {
    value: (f: Format) => boolean
    onFlip: (f: Format) => void
  }
  sample?: string
}) => (
  <For each={FORMATS} keyed={(f) => f}>
    {(f) => {
      const exact = () => props.exactPrefix?.value(f()) ?? false
      const defTag = () => (
        <Show
          when={props.defaultFormat === f()}
          fallback={
            <button type="button" class="btn sm" onClick={() => props.onDefault(f())}>
              {t("providers.setDefault")}
            </button>
          }
        >
          <span class="tag ok">{t("common.default")}</span>
        </Show>
      )
      return (
        <div class="field-group">
          <div class="flex items-center justify-between gap-2 min-h-6">
            <Show
              when={props.exactPrefix}
              fallback={
                <>
                  <span class="text-footnote font-semibold">{FORMAT[f()]}</span>
                  {defTag()}
                </>
              }
            >
              {(ep) => (
                <>
                  <span class="inline-flex items-center gap-2 text-footnote">
                    <strong>{FORMAT[f()]}</strong>
                    {defTag()}
                  </span>
                  <span class="exact inline-flex items-center gap-1 text-caption text-ink-3">
                    <span>{t("providers.exactPrefix")}</span>
                    <Switch
                      on={ep().value(f())}
                      label={t("providers.exactPrefixOf", { name: FORMAT[f()] })}
                      onFlip={() => ep().onFlip(f())}
                    />
                  </span>
                </>
              )}
            </Show>
          </div>
          <UrlInput
            value={props.urlOf(f())}
            placeholder={props.placeholderOf(f())}
            aria-label={t("providers.urlOf", { name: FORMAT[f()] })}
            onInput={(e) => props.onUrl(f(), e.currentTarget.value)}
          />
          <Show when={props.urlOf(f()).trim()}>
            {(url) => {
              const pv = () => preview(f(), url(), exact(), props.sample)
              return <div class={resolvedCls(pv().ok)}>{pv().text}</div>
            }}
          </Show>
        </div>
      )
    }}
  </For>
)

export const SavedProxy = (props: {
  global?: boolean
  inline?: boolean
  value?: string | false | null
  save: (v?: string | false) => Promise<void>
}) => {
  const [draft, setDraft] = createSignal<string>()
  const [error, setError] = createSignal<Words | null>(null)
  const savedMode = () => proxyMode(props.value ?? (props.global ? "system" : undefined))
  const mode = () => (draft() === undefined ? savedMode() : "custom")
  const address = () => draft() ?? (typeof props.value === "string" && savedMode() === "custom" ? props.value : "")
  // A blur can save an address just before the menu picks a different route.
  let pending = Promise.resolve()
  let revision = 0
  const save = (v?: string | false) => {
    const mine = ++revision
    setError(null)
    pending = pending
      .then(() => props.save(v))
      .then(
        () => {
          if (mine === revision) setDraft(undefined)
        },
        (e: unknown) => {
          if (mine === revision) setError(words(() => errorText(e)))
        },
      )
  }
  return (
    <div class="field-group">
      <ProxyField
        label={props.global ? t("providers.defaultProxy") : t("providers.proxy")}
        inherit={!props.global}
        inline={props.inline}
        mode={mode()}
        onMode={(v) => {
          if (v === "custom") {
            revision++
            setDraft(address())
            setError(null)
            return
          }
          save(v === "inherit" || (props.global && v === "system") ? undefined : v === "direct" ? false : v)
        }}
      />
      <Show when={mode() === "custom"}>
        <ProxyAddress
          value={address()}
          onInput={(v) => {
            revision++
            setDraft(v)
            setError(null)
          }}
          onBlur={(v) => {
            if (v && !validProxyAddress(v)) {
              setError(words(() => t("providers.proxyInvalid")))
              return
            }
            if (v !== props.value || draft() !== undefined || error()) save(v || undefined)
          }}
        />
      </Show>
      <ErrLine text={error()?.text()} />
    </div>
  )
}

/** Deep-link target for the Decision tab (no provider id generated by `newId` starts with "@"). */
export const DECISION = "@decision"
const DECISION_PREFIX = "@decision:"
export const decisionPick = (id: ProviderId): string => `${DECISION_PREFIX}${id}`
const isDecisionPick = (picked: string | undefined): boolean =>
  picked === DECISION || !!picked?.startsWith(DECISION_PREFIX)
const pickedDecisionId = (picked: string | undefined): string | undefined =>
  picked?.startsWith(DECISION_PREFIX) ? picked.slice(DECISION_PREFIX.length) : undefined

export const Providers = (props: Pane) => {
  const saved = read(providers)
  const list = createMemo(() => [...saved()].sort(byName))
  const dec = read(decision)
  const decisionList = createMemo(() => [...dec().providers].sort(byName))
  const pendingEnabled = pendingTable<boolean>()
  const isEnabled = (p: Provider) => pendingEnabled.shown(p.id, p.enabled)
  const flipEnabled = (p: Provider) => {
    const next = !isEnabled(p)
    void pendingEnabled
      .ask(p.id, next, () => patchProvider(p.id, (cur) => ({ ...cur, enabled: next })))
      .then((ok) => !ok && saveFail())
  }
  const pendingDecisionEnabled = pendingTable<boolean>()
  const isDecisionEnabled = (p: DecisionProvider) => pendingDecisionEnabled.shown(p.id, p.enabled)
  const flipDecisionEnabled = (p: DecisionProvider) => {
    const next = !isDecisionEnabled(p)
    void pendingDecisionEnabled
      .ask(p.id, next, () => patchDecisionProvider(p.id, (cur) => ({ ...cur, enabled: next })))
      .then((ok) => !ok && saveFail())
  }
  // the tab follows a pick that changes; the same record picked again (the vault key below) leaves it where it is
  const picked = createMemo(() => props.picked)
  const [tab, setTab] = createSignal<"llm" | "decision">(() => (isDecisionPick(picked()) ? "decision" : "llm"))
  const [search, setSearch] = createSignal("")
  const switchTab = (next: "llm" | "decision") => {
    setTab(next)
    setSearch("")
  }
  const shownLlm = () => list().filter((p) => p.name.toLowerCase().includes(search().toLowerCase()))
  const shownDecision = () => decisionList().filter((p) => p.name.toLowerCase().includes(search().toLowerCase()))
  const currentLlm = () => (tab() === "llm" ? (list().find((p) => p.id === props.picked) ?? list()[0]) : undefined)
  const currentDecision = () => {
    if (tab() !== "decision") return undefined
    const explicit = pickedDecisionId(props.picked)
    const activeId = dec().active?.provider
    return (
      (explicit ? decisionList().find((p) => p.id === explicit) : undefined) ??
      (activeId ? decisionList().find((p) => p.id === activeId) : undefined) ??
      decisionList()[0]
    )
  }
  let openAddLlm: () => void = () => {}
  let openAddDecision: () => void = () => {}
  const [vaultOpen, setVaultOpen] = createSignal(false)
  const [vaultTarget, setVaultTarget] = createSignal<{ kind: "llm" | "decision"; id: string | undefined }>({
    kind: "llm",
    id: undefined,
  })
  const openVault = (kind: "llm" | "decision", id: string | undefined) => (
    setVaultTarget({ kind, id }),
    setVaultOpen(true)
  )
  return (
    <>
      <aside class="master-card" aria-label={t("providers.providers")}>
        <div class="pt-4 px-3 pb-2 flex flex-col gap-2">
          <Segment<"llm" | "decision">
            full
            label={t("providers.modeSwitch")}
            value={tab()}
            options={[
              { value: "llm", label: t("providers.llmTab") },
              { value: "decision", label: t("providers.decisionTab") },
            ]}
            onPick={switchTab}
          />
          <SearchField
            value={search()}
            onInput={setSearch}
            placeholder={t("providers.searchProviders")}
            label={t("providers.searchProviders")}
          />
        </div>
        <div class="master-list scroller">
          <Show
            when={tab() === "llm"}
            fallback={
              <For each={shownDecision()} keyed={(p) => p.id}>
                {(p) => (
                  <button
                    type="button"
                    class="p-row"
                    aria-selected={p().id === currentDecision()?.id ? "true" : "false"}
                    onClick={() => props.onPick(decisionPick(p().id))}
                  >
                    <Avatar name={p().name} />
                    <span class="p-name">{p().name}</span>
                    <span class={{ dot: true, on: isDecisionEnabled(p()) && dec().active?.provider === p().id }} />
                  </button>
                )}
              </For>
            }
          >
            <For each={shownLlm()} keyed={(p) => p.id}>
              {(p) => (
                <button
                  type="button"
                  class="p-row"
                  aria-selected={p().id === currentLlm()?.id ? "true" : "false"}
                  onClick={() => props.onPick(p().id)}
                >
                  <Avatar name={p().name} />
                  <span class="p-name">{p().name}</span>
                  <span class={{ dot: true, on: isEnabled(p()) }} />
                </button>
              )}
            </For>
          </Show>
        </div>
        <div class="master-foot row">
          <button type="button" class="btn" onClick={() => (tab() === "decision" ? openAddDecision() : openAddLlm())}>
            <Plus /> <span>{t("providers.addProvider")}</span>
          </button>
          <Tip
            class="icon boxed"
            label={t("common.vault")}
            onClick={() => (props.onPick(props.picked ?? ""), openVault(tab(), undefined))}
          >
            <Key />
          </Tip>
        </div>
      </aside>
      <section class="detail-card" aria-label={t("providers.providerDetail")}>
        {/* keyed by id: another provider is a fresh detail (key, probe, search, drawer start over), a save is not */}
        <Show when={props.detailShown ?? true}>
          <Show
            when={tab() === "llm"}
            fallback={
              <Show
                when={currentDecision()?.id}
                keyed
                fallback={
                  <>
                    <Show when={!wide()}>
                      <header class="detail-header">
                        <ToList label={props.backLabel} onBack={props.onBack} />
                        <h2>{t("decision.title")}</h2>
                      </header>
                    </Show>
                    <div class="empty flex flex-col items-center gap-3">
                      <span>{t("decision.none")}</span>
                      <button type="button" class="btn sm" onClick={() => openAddDecision()}>
                        <Plus /> <span>{t("providers.addProvider")}</span>
                      </button>
                    </div>
                  </>
                }
              >
                {(id) => (
                  <DecisionProviderDetail
                    id={id}
                    backLabel={props.backLabel}
                    onBack={props.onBack}
                    onPin={() =>
                      currentDecision()?.id === id &&
                      props.picked !== decisionPick(id) &&
                      props.onPick(decisionPick(id))
                    }
                    onVault={() => openVault("decision", id)}
                    isEnabled={isDecisionEnabled}
                    onFlipEnabled={flipDecisionEnabled}
                  />
                )}
              </Show>
            }
          >
            <Show when={currentLlm()?.id} keyed fallback={<div class="empty">{t("providers.none")}</div>}>
              {(id) => (
                <ProviderDetail
                  id={id}
                  backLabel={props.backLabel}
                  onBack={props.onBack}
                  onPin={() => currentLlm()?.id === id && props.picked !== id && props.onPick(id)}
                  onVault={() => openVault("llm", id)}
                  isEnabled={isEnabled}
                  onFlipEnabled={flipEnabled}
                />
              )}
            </Show>
          </Show>
        </Show>
        <Drawer open={vaultOpen()} label={t("common.vault")} onClose={() => setVaultOpen(false)}>
          <VaultDrawer for={vaultTarget().id} kind={vaultTarget().kind} onClose={() => setVaultOpen(false)} />
        </Drawer>
      </section>
      <AddProviderDialog opener={(f) => (openAddLlm = () => f(undefined))} onAdded={props.onPick} />
      <AddDecisionProviderDialog
        opener={(f) => (openAddDecision = () => f(undefined))}
        onAdded={(id) => props.onPick(decisionPick(id))}
      />
    </>
  )
}

const ProviderDetail = (props: {
  id: string
  backLabel: string | undefined
  onBack: () => void
  /** Hold this provider as the one shown: unpicked it is the list's first, and a rename moves it in the list. */
  onPin: () => void
  onVault: () => void
  isEnabled: (p: Provider) => boolean
  onFlipEnabled: (p: Provider) => void
}) => {
  const list = read(providers)
  const vault = read(secrets)
  const p = () => list().find((x) => x.id === props.id)
  const baseUrl = createTyped({
    record: () => p()?.defaultFormat ?? "",
    saved: () => {
      const x = p()
      return x?.endpoints[x.defaultFormat]?.url ?? ""
    },
    write: async (text) => {
      const x = p()
      if (x) await patchProvider(x.id, (y) => ({ ...y, endpoints: setUrl(y, y.defaultFormat, text) }))
    },
    failed: saveFail,
  })
  const [mq, setMq] = createSignal("")
  const [drawerOpen, setDrawerOpen] = createSignal(false)
  const [shown, setShown] = createSignal<"endpoint" | "sync">("endpoint")
  const open = (d: "endpoint" | "sync") => (setShown(d), setDrawerOpen(true))
  const shut = () => setDrawerOpen(false)
  let openModel: (m: ModelEntry) => void = () => {}
  let openAddModel: () => void = () => {}

  const key = createProviderKey({
    provider: p,
    attachSecret: (x, secret) => putProvider({ ...x, secret }),
    onRekeyed: () => probing.restart(),
    settled: providersSaved,
  })
  // the probes, this detail's (it remounts per provider): the connectivity's, and one per model tested
  const probing = createProbing({ provider: p, defaultProxy: read(defaultProxy), ready: key.ready, run: testProvider })
  const reach = () => probing.probes().reach
  const test = (id: string): Slot<Probe> => probing.probes().tests[id] ?? IDLE
  const failed = (s: Slot<Probe>) => (result(s)?.ok === false ? result(s) : undefined)
  const endpoints = (x: Provider) => FORMATS.filter((f) => x.endpoints[f]?.url.trim()).length
  const models = (x: Provider) => x.models.map((m) => m.id).filter((id) => hit(id, mq()))
  /** Tested from the top of the page down. */
  const testAll = (x: Provider) =>
    probing.testAll(groupedModels(models(x), nameTable().names).flatMap(([, ids]) => ids))
  return (
    <Show when={p()}>
      {(x) => (
        <>
          <ProviderDetailHeader
            id={x().id}
            name={x().name}
            backLabel={props.backLabel}
            onBack={props.onBack}
            onRename={(name) => {
              props.onPin()
              return patchProvider(x().id, (y) => ({ ...y, name }))
            }}
            onDelete={() => deleteProvider(x().id)}
            enabled={props.isEnabled(x())}
            onFlipEnabled={() => props.onFlipEnabled(x())}
          />
          <div class="detail-scroll scroller">
            <div class="flex flex-col gap-2">
              <div class="block-title">
                <h3>{t("providers.apiKey")}</h3>
                {/* connectivity results: a tag per distinct listing URL in the title row, so the controls below never move */}
                <Show when={reach().state !== "idle"}>
                  <div class="right flex-wrap justify-end">
                    <Show when={result(reach())} fallback={<span class="tag">…</span>}>
                      {(probes) => (
                        <For each={probes()} keyed={false}>
                          {(pr) => {
                            const v = () => verdict(pr())
                            return (
                              <span class={["tag", "max-w-72", "truncate", v().tone]}>
                                <Show when={probes().length > 1}>
                                  <span class="mr-1 text-ink-3 font-normal">
                                    {pr()
                                      .formats.map((f) => FORMAT[f])
                                      .join("/")}
                                  </span>
                                </Show>
                                {v().text}
                              </span>
                            )
                          }}
                        </For>
                      )}
                    </Show>
                  </div>
                </Show>
              </div>
              <ProviderKeyRow
                provider={x()}
                vault={vault()}
                keyState={key}
                onVault={props.onVault}
                trailing={
                  <Tip
                    class="icon boxed"
                    label={t("providers.probeLabel")}
                    disabled={reach().state === "running"}
                    onClick={() => void probing.reach()}
                  >
                    <Lightning />
                  </Tip>
                }
              />
              {/* a failed probe explains itself under the row; a 404 does not: the address answered, it just lists nothing */}
              <Show when={result(reach())}>
                {(probes) => (
                  <For each={probes().filter((pr) => !pr.ok && pr.status !== 404)} keyed={false}>
                    {(pr) => <ProbeError probe={pr()} />}
                  </For>
                )}
              </Show>
            </div>

            <div class="flex flex-col gap-2">
              <div class="block-title">
                <h3>{t("providers.apiUrl")}</h3>
                <button
                  type="button"
                  class="py-half px-1 rounded-sm text-footnote text-ink-2 hover:bg-ghost-hover hover:text-ink active:bg-ghost-active active:text-ink"
                  onClick={() => open("endpoint")}
                >
                  {t("providers.addEndpoint")}
                </button>
                <div class="right">
                  <span class="text-footnote text-ink-3 tabular-nums">
                    {FORMAT[x().defaultFormat]} · {t("common.default")}
                    {endpoints(x()) > 1 ? ` (+${endpoints(x()) - 1})` : ""}
                  </span>
                </div>
              </div>
              <div class="row">
                <div class="input-box grow">
                  <UrlInput
                    bare
                    value={baseUrl.text()}
                    placeholder="https://api.example.com"
                    aria-label={t("providers.apiUrl")}
                    onInput={baseUrl.onInput}
                    onChange={baseUrl.onChange}
                    onBlur={baseUrl.onBlur}
                  />
                </div>
                <Tip class="icon boxed" label={t("providers.requestConfig")} onClick={() => open("endpoint")}>
                  <Gear />
                </Tip>
              </div>
            </div>

            <ProviderModelsSection
              total={x().models.length}
              ids={models(x())}
              showFilter
              query={mq()}
              onQuery={setMq}
              batchProbing={probing.batch()}
              onProbeAll={() => void testAll(x())}
              onStopProbe={() => probing.stop()}
              rightActions={
                <div class="btn-join">
                  <button type="button" class="btn sm" onClick={() => open("sync")}>
                    <Sync /> <span>{t("providers.sync")}</span>
                  </button>
                  <Tip class="btn sm" label={t("providers.addManually")} onClick={() => openAddModel()}>
                    <Plus />
                  </Tip>
                </div>
              }
              emptyAction={
                <button type="button" class="btn sm" onClick={() => open("sync")}>
                  <Sync /> {t("providers.syncList")}
                </button>
              }
              onRemoveGroup={(ids) => removeModels(x(), ids)}
              row={(id, twin) => {
                const probe = () => test(id())
                return (
                  <>
                    <div class="m-row">
                      {/* the whole row, under the keys beside it (settings.css) */}
                      <button
                        type="button"
                        class="m-face m-open"
                        aria-label={t("providers.modelSettings", { model: id() })}
                        onClick={() => openModel(x().models.find((m) => m.id === id())!)}
                      >
                        <ModelFace id={id()} twin={twin()} />
                      </button>
                      {/* the test's slot: one width through its states, so the row never reflows; a
                          result shows the time or 失败, and a press tests again */}
                      <ProbeButton
                        slot={probe()}
                        label={t("providers.probeOne", { model: id() })}
                        onClick={() => void probing.test(id())}
                      />
                      {/* a narrow list has no room for it: removing is in the model's settings */}
                      <Tip
                        class="icon sm m-remove"
                        label={t("providers.removeModel")}
                        onClick={() => removeModels(x(), [id()])}
                      >
                        <Minus />
                      </Tip>
                    </div>
                    <Show when={failed(probe())}>{(pr) => <ProbeError probe={pr()} />}</Show>
                  </>
                )
              }}
            />
          </div>

          <Drawer
            open={drawerOpen()}
            label={shown() === "sync" ? t("providers.sync") : t("providers.requestConfig")}
            onClose={shut}
          >
            <Show when={shown() === "endpoint"}>
              <RequestDrawer id={props.id} ready={key.keySaved} onClose={shut} />
            </Show>
            <Show when={shown() === "sync"}>
              <SyncDrawer id={props.id} ready={key.keySaved} onClose={shut} />
            </Show>
          </Drawer>
          <ModelDialog id={props.id} opener={(f) => (openModel = f)} />
          <AddModelDialog id={props.id} opener={(f) => (openAddModel = () => f(undefined))} />
        </>
      )}
    </Show>
  )
}

// ───────── The request drawer: a draft of the provider's request settings (connections.ts `requestOf`), written on Save ─────────
const RequestDrawer = (props: { id: string; ready: () => Promise<void>; onClose: () => void }) => {
  const start = untrack(() => providerOf(props.id))
  const [r, setR] = createSignal<Request | undefined>(start && requestOf(start))
  const edit = (f: (r: Request) => Request) => setR((x) => (x ? f(x) : x))
  const setEndpoint = (f: Format, patch: Partial<Request["endpoints"][Format]>) =>
    edit((x) => ({ ...x, endpoints: { ...x.endpoints, [f]: { ...x.endpoints[f], ...patch } } }))
  const sample = () => providerOf(props.id)?.models[0]?.id
  const save = async () => {
    const d = r()
    if (!d) return false
    await props.ready()
    const p = providerOf(props.id)
    if (!p) return false
    await putProvider(applied(p, d))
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
          proxyBeside={
            /* no auth menu here: how a key is sent is the key's (the vault's), not the endpoint's */
            <div class="field-group">
              <span class="label">{t("providers.cache")}</span>
              <Menu
                small
                label={t("providers.cache")}
                value={d().cache}
                options={[
                  { value: "5m", label: t("providers.fiveMinutes") },
                  { value: "1h", label: t("providers.oneHour") },
                  { value: "off", label: t("providers.cacheOff") },
                ]}
                onPick={(cache) => edit((x) => ({ ...x, cache }))}
              />
            </div>
          }
        >
          <EndpointFormats
            defaultFormat={d().defaultFormat}
            onDefault={(defaultFormat) => edit((x) => ({ ...x, defaultFormat }))}
            urlOf={(f) => d().endpoints[f].url}
            onUrl={(f, url) => setEndpoint(f, { url })}
            placeholderOf={() => t("providers.baseUrlExample")}
            exactPrefix={{
              value: (f) => d().endpoints[f].exactPrefix,
              onFlip: (f) => setEndpoint(f, { exactPrefix: !d().endpoints[f].exactPrefix }),
            }}
            sample={sample()}
          />
        </RequestDrawerShell>
      )}
    </Show>
  )
}

const SyncDrawer = (props: { id: string; ready: () => Promise<void>; onClose: () => void }) => {
  const list = read(providers)
  const p = () => list().find((x) => x.id === props.id)
  /** What the provider lists: null while it is asked, no `models` when it could not be read. */
  const [remote, setRemote] = createSignal<{ models?: Listed[] } | null>(null)
  const [q, setQ] = createSignal("")
  const shown = () => (remote()?.models ?? []).map((m) => m.id).filter((id) => hit(id, q()))
  const pick = (ids: readonly string[]) => (remote()?.models ?? []).filter((m) => ids.includes(m.id))
  const stale = (x: Provider) => staleModels(x, remote()?.models ?? [])
  const correct = (x: Provider) => void putProvider(correctedModels(x, remote()?.models ?? [])).catch(saveFail)
  let seq = 0
  const fetchRemote = () => {
    const run = ++seq
    setRemote(null)
    void props
      .ready()
      .then(() => listModels(props.id))
      .then(
        (models) => run === seq && setRemote({ models }),
        () => run === seq && setRemote({}),
      )
  }
  onSettled(fetchRemote)
  return (
    <Show when={p()}>
      {(x) => (
        <>
          <div class="drawer-head">
            <h3>{`${x().name} ${t("providers.models")}`}</h3>
            <Show when={remote()?.models}>
              {(models) => <span class="text-footnote text-ink-3 tabular-nums">{models().length}</span>}
            </Show>
            <span class="spacer" />
            <button
              type="button"
              class="btn sm ghost"
              disabled={!remote()?.models?.length}
              onClick={() => addModels(x(), remote()?.models ?? [])}
            >
              <Plus /> <span>{t("providers.addAll")}</span>
            </button>
            <Tip class="icon sm" label={t("common.close")} onClick={() => props.onClose()}>
              <Close />
            </Tip>
          </div>
          <div class="drawer-search">
            <SearchField
              code
              value={q()}
              onInput={setQ}
              placeholder={t("providers.searchModels")}
              label={t("providers.searchModelsLabel")}
            />
          </div>
          <Show when={stale(x()).length}>
            {(n) => (
              <div class="drawer-note">
                <span>{t("providers.staleModels", { n: n() })}</span>
                <button type="button" class="btn sm" onClick={() => correct(x())}>
                  {t("providers.correct")}
                </button>
              </div>
            )}
          </Show>
          <div class="drawer-body scroller">
            <Show when={remote()} fallback={<p class="none">{t("providers.fetching")}</p>}>
              {(r) => (
                <Show
                  when={r().models}
                  fallback={
                    <div class="none flex flex-col items-center gap-3">
                      <p class="err m-0">{t("common.loadFailed")}</p>
                      <button type="button" class="btn sm" onClick={fetchRemote}>
                        {t("common.retry")}
                      </button>
                    </div>
                  }
                >
                  <ModelGroups
                    ids={shown()}
                    open
                    fallback={<p class="none">{t("providers.noMatch")}</p>}
                    badge={(ids) => <span class="text-footnote text-ink-3 tabular-nums">{ids.length}</span>}
                    actions={(ids) => (
                      <>
                        <Tip
                          class="icon sm"
                          label={t("providers.addGroup")}
                          disabled={ids.every((id) => x().models.some((m) => m.id === id))}
                          onClick={(e) => (e.preventDefault(), e.stopPropagation(), addModels(x(), pick(ids)))}
                        >
                          <Plus />
                        </Tip>
                        <Tip
                          class="icon sm"
                          label={t("providers.removeGroupAll")}
                          disabled={!ids.some((id) => x().models.some((m) => m.id === id))}
                          onClick={quiet(() => removeModels(x(), ids))}
                        >
                          <Minus />
                        </Tip>
                      </>
                    )}
                    row={(id, twin) => {
                      const added = () => x().models.some((m) => m.id === id())
                      return (
                        <div class={{ "m-row": true, added: added() }}>
                          <span class="m-face">
                            <ModelFace id={id()} twin={twin()} />
                          </span>
                          <Tip
                            class="icon sm"
                            label={added() ? t("providers.removeModel") : t("models.addModel")}
                            onClick={() => (added() ? removeModels(x(), [id()]) : addModels(x(), pick([id()])))}
                          >
                            <Show when={added()} fallback={<Plus />}>
                              <Minus />
                            </Show>
                          </Tip>
                        </div>
                      )
                    }}
                  />
                </Show>
              )}
            </Show>
          </div>
        </>
      )}
    </Show>
  )
}

// ───────── Add a provider ─────────
const BASE_URL: Record<Format, string> = {
  "openai-compatible": "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
}
const AddProviderDialog = (props: { opener: Opener<undefined>; onAdded: (id: string) => void }) => {
  const fresh = () => ({
    name: "",
    key: "",
    def: undefined as Format | undefined,
    urls: { "openai-compatible": "", anthropic: "", gemini: "" } as Record<Format, string>,
  })
  const [draft, setDraft] = createSignal(fresh())
  const create = async (id: ProviderId, secret: SecretId | undefined) => {
    const d = draft()
    const filled = FORMATS.filter((f) => d.urls[f]?.trim())
    await putProvider({
      id,
      name: d.name.trim(),
      enabled: true,
      defaultFormat: d.def ?? filled[0] ?? "openai-compatible",
      endpoints: Object.fromEntries(filled.map((f) => [f, { url: d.urls[f].trim() }])),
      ...(secret && { secret }),
      models: [],
    })
  }
  return (
    <AddProviderModal
      title={t("providers.addCustom")}
      opener={props.opener}
      onOpen={() => setDraft(fresh())}
      draft={draft()}
      name={draft().name}
      namePlaceholder={t("providers.nameExample")}
      onName={(name) => setDraft((d) => ({ ...d, name }))}
      keyValue={draft().key}
      onKey={(key) => setDraft((d) => ({ ...d, key }))}
      onAdded={props.onAdded}
      onCreate={create}
    >
      <div class="flex flex-col gap-3 pt-3">
        <span class="label text-ink-2">{t("providers.endpoints")}</span>
        <EndpointFormats
          defaultFormat={draft().def}
          onDefault={(def) => setDraft((d) => ({ ...d, def }))}
          urlOf={(f) => draft().urls[f] ?? ""}
          placeholderOf={(f) => t("providers.baseUrlOf", { url: BASE_URL[f] })}
          onUrl={(fmt, url) =>
            setDraft((d) => {
              const urls = { ...d.urls, [fmt]: url }
              const def = url.trim() ? (d.def ?? fmt) : d.def === fmt ? FORMATS.find((x) => urls[x]?.trim()) : d.def
              return { ...d, def, urls }
            })
          }
        />
      </div>
    </AddProviderModal>
  )
}
