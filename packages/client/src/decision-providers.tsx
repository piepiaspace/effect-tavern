// Decision model provider detail view (matching ProviderDetail's layout and interaction grammar).
import {
  DECISION_FORMATS,
  decisionUrl,
  type DecisionProbe,
  type DecisionProvider,
} from "@effect-tavern/provider/src/decision.ts"
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { type Accessor, createEffect, createSignal, Show, untrack } from "solid-js"
import { read } from "./bridge.ts"
import { Drawer } from "./controls.tsx"
import { AddDecisionModelDialog, DecisionRequestDrawer } from "./decision-dialogs.tsx"
import {
  decisionSaved,
  deleteDecisionProvider,
  patchDecisionProvider,
  setDecisionActive,
  testDecisionModel,
} from "./decision-wire.ts"
import { t } from "./i18n.ts"
import { Minus, Plus, Settings as Gear } from "./icons.tsx"
import { decision, defaultProxy, nameTable, secrets } from "./library.ts"
import { ModelFace } from "./model-groups.tsx"
import { groupedModels } from "./model-name.ts"
import { createTests, IDLE, refused, result, type Slot } from "./probe.ts"
import { ProbeButton, ProbeError } from "./probe-view.tsx"
import {
  createProviderKey,
  hit,
  ProviderDetailHeader,
  ProviderKeyRow,
  ProviderModelsSection,
  saveFail,
  UrlInput,
  withoutKey,
} from "./provider-parts.tsx"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"

/** The models' tests, cleared when what they answered for changes: the connection, its key, or the default proxy it
 *  goes through. */
const createDecisionProbing = (opts: {
  id: Accessor<ProviderId>
  provider: Accessor<DecisionProvider | undefined>
  vault: Accessor<readonly SecretView[]>
  defaultProxy: Accessor<string | false | null>
  ready: () => Promise<void>
}) => {
  const probing = createTests<DecisionProbe>({
    ready: opts.ready,
    run: (model) => testDecisionModel(untrack(opts.id), model).catch((e: unknown) => ({ ...refused(e), model })),
  })
  createEffect(opts.defaultProxy, (value, prev) => {
    if (prev !== undefined && prev !== value && untrack(opts.provider)?.proxy === undefined) probing.clear()
  })
  createEffect(
    () => {
      const p = opts.provider()
      return p && JSON.stringify([p.format, p.url, p.exact, p.secret, p.proxy, p.headers])
    },
    (fp, prev) => {
      if (prev !== undefined && fp !== undefined && fp !== prev) probing.clear()
    },
  )
  createEffect(
    () => {
      const id = opts.provider()?.secret
      return id ? opts.vault().find((s) => s.id === id) : undefined
    },
    (sec, prev) => {
      if (prev !== undefined && sec !== prev) probing.clear()
    },
  )
  return probing
}

const removeDecisionModels = (p: DecisionProvider, ids: readonly string[]) =>
  void patchDecisionProvider(p.id, (cur) => ({ ...cur, models: cur.models.filter((m) => !ids.includes(m)) })).catch(
    saveFail,
  )

export const DecisionProviderDetail = (props: {
  id: ProviderId
  backLabel: string | undefined
  onBack: () => void
  onPin: () => void
  onVault: () => void
  isEnabled: (p: DecisionProvider) => boolean
  onFlipEnabled: (p: DecisionProvider) => void
}) => {
  const state = read(decision)
  const vault = read(secrets)
  const p = () => state().providers.find((x) => x.id === props.id)
  const isSelected = (provider: ProviderId, model: ModelId) => {
    const a = state().active
    return a?.provider === provider && a.model === model
  }
  const baseUrl = createTyped({
    record: () => p()?.id ?? "",
    saved: () => p()?.url ?? "",
    write: async (text) => {
      const x = p()
      if (!x) return
      const trimmed = text.trim()
      await patchDecisionProvider(x.id, (cur) => (trimmed ? { ...cur, url: trimmed } : withoutKey(cur, "url")))
    },
    failed: saveFail,
  })
  const [mq, setMq] = createSignal("")
  const [drawerOpen, setDrawerOpen] = createSignal(false)
  let openAddModel: () => void = () => {}

  const key = createProviderKey({
    provider: p,
    attachSecret: (x, secret) => patchDecisionProvider(x.id, (cur) => ({ ...cur, secret })),
    onRekeyed: () => probing.clear(),
    settled: decisionSaved,
  })
  const probing = createDecisionProbing({
    id: () => props.id,
    provider: p,
    vault,
    defaultProxy: read(defaultProxy),
    ready: key.ready,
  })
  const slotOf = (id: string): Slot<DecisionProbe> => probing.tests()[id] ?? IDLE
  const failed = (s: Slot<DecisionProbe>) => (result(s)?.ok === false ? result(s) : undefined)
  const models = (x: DecisionProvider) => x.models.filter((id) => hit(id, mq()))
  const testAll = (x: DecisionProvider) =>
    probing.testAll(groupedModels(models(x), nameTable().names).flatMap(([, ids]) => ids))
  const pickActive = (provider: DecisionProvider, model: ModelId) => {
    const selected = isSelected(provider.id, model)
    if (!selected && !props.isEnabled(provider)) return
    void setDecisionActive(selected ? null : { provider: provider.id, model }).catch(saveFail)
  }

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
              return patchDecisionProvider(x().id, (cur) => ({ ...cur, name }))
            }}
            onDelete={() => deleteDecisionProvider(x().id)}
            enabled={props.isEnabled(x())}
            onFlipEnabled={() => props.onFlipEnabled(x())}
          />
          <div class="detail-scroll scroller">
            <div class="flex flex-col gap-2">
              <div class="block-title">
                <h3>{t("providers.apiKey")}</h3>
              </div>
              <ProviderKeyRow provider={x()} vault={vault()} keyState={key} onVault={props.onVault} />
            </div>

            <div class="flex flex-col gap-2">
              <div class="block-title">
                <h3>{t("providers.apiUrl")}</h3>
                <div class="right">
                  <span class="text-footnote text-ink-3 truncate">
                    {DECISION_FORMATS[x().format].name}
                    {x().exact && x().url?.trim() ? ` · ${t("decision.exactShort")}` : ""}
                  </span>
                </div>
              </div>
              <div class="row">
                <div class="input-box grow">
                  <UrlInput
                    bare
                    value={baseUrl.text()}
                    placeholder={DECISION_FORMATS[x().format].url}
                    aria-label={t("providers.apiUrl")}
                    onInput={baseUrl.onInput}
                    onChange={baseUrl.onChange}
                    onBlur={baseUrl.onBlur}
                  />
                </div>
                <Tip class="icon boxed" label={t("providers.requestConfig")} onClick={() => setDrawerOpen(true)}>
                  <Gear />
                </Tip>
              </div>
              <div class="resolved pl-0.5 font-mono text-caption text-ink-3 truncate">
                {decisionUrl({ format: x().format, url: baseUrl.text(), exact: x().exact })}
              </div>
            </div>

            <ProviderModelsSection
              total={x().models.length}
              ids={models(x())}
              showFilter={x().models.length > 1}
              query={mq()}
              onQuery={setMq}
              batchProbing={probing.batch()}
              onProbeAll={() => void testAll(x())}
              onStopProbe={() => probing.stop()}
              rightActions={
                <button type="button" class="btn sm" onClick={() => openAddModel()}>
                  <Plus /> <span>{t("models.addModel")}</span>
                </button>
              }
              emptyAction={
                <button type="button" class="btn sm" onClick={() => openAddModel()}>
                  <Plus /> {t("models.addModel")}
                </button>
              }
              onRemoveGroup={(ids) => removeDecisionModels(x(), ids)}
              row={(id, twin) => {
                const probe = () => slotOf(id())
                const selected = () => isSelected(x().id, id())
                const enabled = () => props.isEnabled(x())
                const active = () => enabled() && selected()
                return (
                  <>
                    <div class={{ "m-row": true, added: active() }}>
                      <button
                        type="button"
                        class="m-face m-open"
                        disabled={!enabled() && !selected()}
                        aria-pressed={selected() ? "true" : "false"}
                        aria-label={
                          selected()
                            ? t("decision.clearModel", { model: id() })
                            : t("decision.selectModel", { model: id() })
                        }
                        onClick={() => pickActive(x(), id())}
                      >
                        <ModelFace id={id()} twin={twin()} />
                        <Show when={selected()}>
                          <span class={{ tag: true, ok: active(), "shrink-0": true }}>
                            {active() ? t("decision.active") : t("decision.paused")}
                          </span>
                        </Show>
                      </button>
                      <ProbeButton
                        slot={probe()}
                        label={t("providers.probeOne", { model: id() })}
                        onClick={() => void probing.test(id())}
                      />
                      <Tip
                        class="icon sm"
                        label={t("providers.removeModel")}
                        onClick={() => removeDecisionModels(x(), [id()])}
                      >
                        <Minus />
                      </Tip>
                    </div>
                    <Show when={result(probe())?.ok}>
                      <small class="resolved pl-3 font-mono text-caption text-ink-3 truncate">
                        {t("decision.distribution")} · {result(probe())?.model}
                      </small>
                    </Show>
                    <Show when={failed(probe())}>{(pr) => <ProbeError probe={pr()} />}</Show>
                  </>
                )
              }}
            />
          </div>

          <Drawer open={drawerOpen()} label={t("providers.requestConfig")} onClose={() => setDrawerOpen(false)}>
            <Show when={drawerOpen()}>
              <DecisionRequestDrawer id={props.id} ready={key.keySaved} onClose={() => setDrawerOpen(false)} />
            </Show>
          </Drawer>
          <AddDecisionModelDialog id={props.id} opener={(f) => (openAddModel = () => f(undefined))} />
        </>
      )}
    </Show>
  )
}
