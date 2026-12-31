// Decision model provider detail view (matching ProviderDetail's layout and interaction grammar).
import {
  DECISION_FORMATS,
  decisionUrl,
  type DecisionProbe,
  type DecisionProvider,
} from "@effect-tavern/provider/src/decision.ts"
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { type Accessor, createEffect, createSignal, Show, untrack } from "solid-js"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { ask, copyKey, Drawer, InlineSearch, Name, SecretInput, Switch, ToList } from "./controls.tsx"
import { AddDecisionModelDialog, DecisionRequestDrawer, UrlInput, withoutKey } from "./decision-dialogs.tsx"
import { deleteDecisionProvider, patchDecisionProvider, setDecisionActive, testDecisionModel } from "./decision-wire.ts"
import { t } from "./i18n.ts"
import { Check, Copy, Eye, EyeOff, Fold, Key, Minus, Play, Plus, Settings as Gear, Stop, Trash } from "./icons.tsx"
import { decision, defaultProxy, nameTable, secrets } from "./library.ts"
import { ModelFace, ModelGroups } from "./model-groups.tsx"
import { groupedModels } from "./model-name.ts"
import { clear, IDLE, land, refused, result, start, type Slot } from "./probe.ts"
import { ProbeButton, ProbeError } from "./probe-view.tsx"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"
import { addSecret, secretValue, setSecret } from "./wire.ts"

const saveFail = () => notify.error(t("common.saveFailed"))
const deleteFail = () => notify.error(t("common.deleteFailed"))
const secretOf = (p: DecisionProvider): SecretView | undefined => registry.get(secrets).find((s) => s.id === p.secret)
const hit = (id: string, q: string) =>
  `${id} ${identify(read(nameTable)().names, id).displayName}`.toLowerCase().includes(q.toLowerCase())
const quiet = (run: () => void) => (e: MouseEvent) => (e.preventDefault(), e.stopPropagation(), run())

const WORKERS = 3
const createDecisionProbing = (opts: {
  provider: Accessor<DecisionProvider | undefined>
  vault: Accessor<readonly SecretView[]>
  defaultProxy: Accessor<string | false | null>
  ready: () => Promise<void>
}) => {
  const [tests, setTests] = createSignal<Record<string, Slot<DecisionProbe>>>({})
  const [batch, setBatch] = createSignal(false)
  let batchRun = 0
  let batching = false
  const stop = () => {
    batchRun++
    batching = false
    setBatch(false)
  }
  const clearAll = () => {
    stop()
    setTests((cur) => Object.fromEntries(Object.entries(cur).map(([id, s]) => [id, clear(s)])))
  }
  const test = async (model: ModelId) => {
    const id = untrack(opts.provider)?.id
    if (id === undefined) return
    await opts.ready()
    let run = 0
    setTests((cur) => {
      const s = start(cur[model])
      run = s.run
      return { ...cur, [model]: s }
    })
    const got = await testDecisionModel(id, model).catch((e: unknown) => ({ ...refused(e), model }))
    setTests((cur) => {
      const s = land(cur[model], run, got)
      return s ? { ...cur, [model]: s } : cur
    })
  }
  const testAll = async (models: readonly ModelId[]) => {
    if (batching) return
    const mine = ++batchRun
    batching = true
    setBatch(true)
    await opts.ready()
    const queue = [...models]
    const worker = async () => {
      for (let m = queue.shift(); m !== undefined && batchRun === mine; m = queue.shift()) await test(m)
    }
    await Promise.all(Array.from({ length: WORKERS }, worker))
    if (batchRun === mine) stop()
  }
  createEffect(opts.defaultProxy, (value, prev) => {
    if (prev !== undefined && prev !== value && untrack(opts.provider)?.proxy === undefined) clearAll()
  })
  createEffect(
    () => {
      const p = opts.provider()
      return p && JSON.stringify([p.format, p.url, p.exact, p.secret, p.proxy, p.headers])
    },
    (fp, prev) => {
      if (prev !== undefined && fp !== undefined && fp !== prev) clearAll()
    },
  )
  createEffect(
    () => {
      const id = opts.provider()?.secret
      return id ? opts.vault().find((s) => s.id === id) : undefined
    },
    (sec, prev) => {
      if (prev !== undefined && sec !== prev) clearAll()
    },
  )
  return { tests, batch, test, testAll, stop, clearAll }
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
  const isActive = (provider: ProviderId, model: ModelId) => {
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
  const [typed, setTyped] = createSignal("")
  const [reveal, setReveal] = createSignal(false)
  const [plain, setPlain] = createSignal<{ id: string; value: string } | null>(null)
  const [copied, setCopied] = createSignal(false)
  const [mq, setMq] = createSignal("")
  const [folded, setFolded] = createSignal(false)
  const [drawerOpen, setDrawerOpen] = createSignal(false)
  let openAddModel: () => void = () => {}

  let savingKey: Promise<void> | undefined
  const keySaved = () => savingKey ?? Promise.resolve()
  const writeKey = async (): Promise<"rekeyed" | "added" | undefined> => {
    const x = p()
    const value = typed().trim()
    if (!x || !value) return
    const own = secretOf(x)
    setTyped("")
    setPlain(null)
    if (own && own.name === x.name) {
      await setSecret(own.id, { name: own.name, value })
      return "rekeyed"
    }
    const s = await addSecret({ name: x.name, value })
    await patchDecisionProvider(x.id, (cur) => ({ ...cur, secret: s.id }))
    return "added"
  }
  const storeKey = (): Promise<void> => {
    const run = writeKey()
      .then((how) => {
        if (how === "rekeyed") probing.clearAll()
      }, saveFail)
      .finally(() => savingKey === run && (savingKey = undefined))
    return (savingKey = run)
  }
  const shownKey = (x: DecisionProvider) => typed() || (reveal() && plain()?.id === x.secret ? plain()!.value : "")
  const flipReveal = async () => {
    const on = !reveal()
    setReveal(on)
    const x = p()
    if (!on) return setPlain(null)
    if (x && !typed() && secretOf(x)) setPlain({ id: x.secret!, value: await secretValue(x.secret!) })
  }
  const stored = (x: DecisionProvider) => (secretOf(x) ? secretValue(x.secret!) : "")
  const flushKey = () => {
    if (typed().trim()) void storeKey()
    return keySaved()
  }
  const probing = createDecisionProbing({
    provider: p,
    vault,
    defaultProxy: read(defaultProxy),
    ready: flushKey,
  })
  const slotOf = (id: string): Slot<DecisionProbe> => probing.tests()[id] ?? IDLE
  const failed = (s: Slot<DecisionProbe>) => (result(s)?.ok === false ? result(s) : undefined)
  const models = (x: DecisionProvider) => x.models.filter((id) => hit(id, mq()))
  const testAll = (x: DecisionProvider) =>
    probing.testAll(groupedModels(models(x), nameTable().names).flatMap(([, ids]) => ids))
  const pickActive = (provider: ProviderId, model: ModelId) =>
    void setDecisionActive({ provider, model }).catch(saveFail)

  return (
    <Show when={p()}>
      {(x) => (
        <>
          <header class="detail-header">
            <ToList label={props.backLabel} onBack={props.onBack} />
            <Name
              record={x().id}
              value={x().name}
              label={t("providers.name")}
              onCommit={(name) => {
                props.onPin()
                return patchDecisionProvider(x().id, (cur) => ({ ...cur, name }))
              }}
              onFailed={saveFail}
            />
            <span class="spacer" />
            <Tip
              class="icon sm"
              label={t("providers.deleteProvider")}
              onClick={() =>
                ask(
                  t("providers.confirmDelete", { name: x().name }),
                  () => void deleteDecisionProvider(x().id).catch(deleteFail),
                )
              }
            >
              <Trash />
            </Tip>
            <Switch on={props.isEnabled(x())} label={t("providers.enabled")} onFlip={() => props.onFlipEnabled(x())} />
          </header>
          <div class="detail-scroll scroller">
            <div class="flex flex-col gap-2">
              <div class="block-title">
                <h3>{t("providers.apiKey")}</h3>
              </div>
              <div
                class="row"
                onFocusOut={(e) =>
                  !e.currentTarget.contains(e.relatedTarget as Node | null) && typed().trim() && void storeKey()
                }
              >
                <div class="input-box grow">
                  <SecretInput
                    class="mono"
                    masked={!reveal()}
                    enterkeyhint="done"
                    value={shownKey(x())}
                    placeholder={vault().find((s) => s.id === x().secret)?.hint ?? t("providers.keyPlaceholder")}
                    aria-label={t("providers.apiKey")}
                    onInput={(e) => (setTyped(e.currentTarget.value), setPlain(null))}
                    onKeyDown={(e) => e.key === "Enter" && void storeKey()}
                  />
                  <Tip
                    class="icon sm"
                    label={reveal() ? t("common.hideKey") : t("common.showKey")}
                    onClick={() => void flipReveal()}
                  >
                    <Show when={reveal()} fallback={<Eye />}>
                      <EyeOff />
                    </Show>
                  </Tip>
                  <Tip
                    class="icon sm"
                    label={t("common.copyKey")}
                    onClick={() => void copyKey(typed().trim() || stored(x()), setCopied)}
                  >
                    <Show when={copied()} fallback={<Copy />}>
                      <Check />
                    </Show>
                  </Tip>
                </div>
                <Tip
                  class="icon boxed"
                  label={t("common.vault")}
                  onClick={() => (typed().trim() && void storeKey(), props.onVault())}
                >
                  <Key />
                </Tip>
              </div>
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
              <div class="resolved pl-0.5 font-mono text-caption text-ink-3 truncate">{decisionUrl(x())}</div>
            </div>

            <div class="flex flex-col gap-2">
              <div class="block-title">
                <h3>{t("providers.models")}</h3>
                <Show when={x().models.length > 1}>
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
                    value={mq()}
                    onInput={setMq}
                    placeholder={t("providers.searchModels")}
                    label={t("providers.searchModelsLabel")}
                  />
                </Show>
                <div class="right">
                  <Show when={x().models.length}>
                    <button
                      type="button"
                      class="btn sm"
                      onClick={() => (probing.batch() ? probing.stop() : void testAll(x()))}
                    >
                      <Show when={probing.batch()} fallback={<Play aria-hidden="true" />}>
                        <Stop aria-hidden="true" />
                      </Show>
                      <span>{probing.batch() ? t("providers.stop") : t("providers.probeAll")}</span>
                    </button>
                  </Show>
                  <button type="button" class="btn sm" onClick={() => openAddModel()}>
                    <Plus /> <span>{t("models.addModel")}</span>
                  </button>
                </div>
              </div>
              <div class="flex flex-col gap-3">
                <ModelGroups
                  ids={models(x())}
                  open={!folded()}
                  fallback={
                    <div class="setting-card items-center text-ink-3">
                      <span>{mq() ? t("providers.noMatch") : t("providers.noModels")}</span>
                      <Show when={!mq()}>
                        <button type="button" class="btn sm" onClick={() => openAddModel()}>
                          <Plus /> {t("models.addModel")}
                        </button>
                      </Show>
                    </div>
                  }
                  actions={(ids) => (
                    <Tip
                      class="icon sm"
                      label={t("providers.removeGroup")}
                      onClick={quiet(() => removeDecisionModels(x(), ids))}
                    >
                      <Trash />
                    </Tip>
                  )}
                  row={(id, twin) => {
                    const probe = () => slotOf(id())
                    const active = () => isActive(x().id, id())
                    return (
                      <>
                        <div class={{ "m-row": true, added: active() }}>
                          <button
                            type="button"
                            class="m-face m-open"
                            aria-pressed={active() ? "true" : "false"}
                            aria-label={t("decision.selectModel", { model: id() })}
                            onClick={() => pickActive(x().id, id())}
                          >
                            <ModelFace id={id()} twin={twin()} />
                            <Show when={active()}>
                              <span class="tag ok shrink-0">{t("decision.active")}</span>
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
            </div>
          </div>

          <Drawer open={drawerOpen()} label={t("providers.requestConfig")} onClose={() => setDrawerOpen(false)}>
            <Show when={drawerOpen()}>
              <DecisionRequestDrawer id={props.id} ready={keySaved} onClose={() => setDrawerOpen(false)} />
            </Show>
          </Drawer>
          <AddDecisionModelDialog id={props.id} opener={(f) => (openAddModel = () => f(undefined))} />
        </>
      )}
    </Show>
  )
}
