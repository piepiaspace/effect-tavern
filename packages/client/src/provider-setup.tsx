// Guided first-run provider setup dialog: connect a provider with common presets (OpenAI, Anthropic, Gemini, Custom),
// sync its models with search and a manual model ID fallback, and assign the primary model to unset agent tasks in one
// flow without navigating away from the current tab.
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import type { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, Show } from "solid-js"
import { saveModels } from "./agent-wire.ts"
import { builtinRoles, reachOf } from "./agents.ts"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { FORMATS, withModels } from "./connections.ts"
import {
  DialogFoot,
  dialogHandle,
  FORMAT,
  Menu,
  Modal,
  newId,
  SearchField,
  SecretInput,
  Segment,
  TextInput,
  Tick,
} from "./controls.tsx"
import { type Key, t } from "./i18n.ts"
import { Plus } from "./icons.tsx"
import { agents, nameTable, providers } from "./library.ts"
import { matchesModelQuery, SETUP_PRESETS, type SetupPresetId, setupPresetById } from "./provider-readiness.ts"
import { notify } from "./toast.tsx"
import { addSecret, type Listed, listModels, putProvider } from "./wire.ts"

// oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
const toModelId = (raw: string): ModelId => raw as ModelId

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])
const sameListed = (a: readonly Listed[], b: readonly Listed[]) =>
  a.length === b.length && a.every((x, i) => x.id === b[i].id)

const setupDialog = dialogHandle()
let onAddedCallback: ((id: string) => void) | undefined
const [session, setSession] = createSignal(0)

/** Open the guided first-run provider setup dialog over the current page without navigating away. */
export const openProviderSetup = (options?: { onAdded?: (id: string) => void }): void => {
  onAddedCallback = options?.onAdded
  setSession((n) => n + 1)
  void setupDialog.open()
}

export const ProviderSetupDialog = () => {
  const roleList = read(agents)
  const names = read(nameTable)

  const [step, setStep] = createSignal<1 | 2>(1)
  const [preset, setPreset] = createSignal<SetupPresetId>("openai")
  const [name, setName] = createSignal(SETUP_PRESETS[0].name)
  const [apiKey, setApiKey] = createSignal("")
  const [format, setFormat] = createSignal<Format>(SETUP_PRESETS[0].format)
  const [baseUrl, setBaseUrl] = createSignal(SETUP_PRESETS[0].url)
  const [savingStep1, setSavingStep1] = createSignal(false)
  const [step1Error, setStep1Error] = createSignal<Key | null>(null)

  const [providerId, setProviderId] = createSignal<ProviderId | null>(null)
  const [fetching, setFetching] = createSignal(false)
  const [fetchFailed, setFetchFailed] = createSignal(false)
  const [remoteModels, setRemoteModels] = createSignal<readonly Listed[]>([])
  const [manualModels, setManualModels] = createSignal<readonly ModelId[]>([])
  const [selectedIds, setSelectedIds] = createSignal<readonly ModelId[]>([])
  const [primaryId, setPrimaryId] = createSignal<ModelId | "">("")
  const [search, setSearch] = createSignal("")
  const [manualInput, setManualInput] = createSignal("")
  const [finishing, setFinishing] = createSignal(false)
  const [step2Error, setStep2Error] = createSignal<Key | null>(null)

  let keyInput: HTMLInputElement | undefined
  let fetchSeq = 0

  const reset = () => {
    const first = SETUP_PRESETS[0]
    fetchSeq++
    setStep(1)
    setPreset(first.id)
    setName(first.name)
    setApiKey("")
    setFormat(first.format)
    setBaseUrl(first.url)
    setSavingStep1(false)
    setStep1Error(null)
    setProviderId(null)
    setFetching(false)
    setFetchFailed(false)
    setRemoteModels([])
    setManualModels([])
    setSelectedIds([])
    setPrimaryId("")
    setSearch("")
    setManualInput("")
    setFinishing(false)
    setStep2Error(null)
  }

  const pickPreset = (id: SetupPresetId) => {
    const next = setupPresetById(id)
    setPreset(id)
    setName(next.name)
    setFormat(next.format)
    setBaseUrl(next.url)
    setStep1Error(null)
    requestAnimationFrame(() => keyInput?.focus())
  }

  const fetchProviderModels = (id: ProviderId) => {
    const seq = ++fetchSeq
    setFetching(true)
    setFetchFailed(false)
    setStep2Error(null)
    void listModels(id).then(
      (models) => {
        if (seq !== fetchSeq) return
        setFetching(false)
        setRemoteModels(models)
        if (models.length > 0 && selectedIds().length === 0) {
          setSelectedIds([models[0].id])
          setPrimaryId(models[0].id)
        }
      },
      () => {
        if (seq !== fetchSeq) return
        setFetching(false)
        setFetchFailed(true)
        setRemoteModels([])
      },
    )
  }

  const submitStep1 = async (e: SubmitEvent) => {
    e.preventDefault()
    if (savingStep1()) return
    const trimmedName = name().trim()
    const trimmedUrl = baseUrl().trim()
    if (!trimmedName || !trimmedUrl) return
    setSavingStep1(true)
    setStep1Error(null)
    try {
      const id = newId("provider")
      const trimmedKey = apiKey().trim()
      const secret = trimmedKey ? await addSecret({ name: trimmedName, type: "api_key", value: trimmedKey }) : undefined
      const defaultFormat = format()
      await putProvider({
        id,
        name: trimmedName,
        enabled: true,
        defaultFormat,
        endpoints: { [defaultFormat]: { url: trimmedUrl } },
        ...(secret && { secret: secret.id }),
        models: [],
      })
      onAddedCallback?.(id)
      setProviderId(id)
      setStep(2)
      fetchProviderModels(id)
    } catch {
      setStep1Error("common.saveFailed")
      notify.error(t("common.saveFailed"))
    } finally {
      setSavingStep1(false)
    }
  }

  const allListed = createMemo<readonly Listed[]>(
    () => {
      const seen = new Set<string>()
      const out: Listed[] = []
      for (const m of remoteModels()) {
        if (!seen.has(m.id)) {
          seen.add(m.id)
          out.push(m)
        }
      }
      for (const id of manualModels()) {
        if (!seen.has(id)) {
          seen.add(id)
          out.push({ id })
        }
      }
      return out
    },
    { equals: sameListed },
  )

  const filteredModels = createMemo(
    () => {
      const q = search()
      const table = names().names
      return allListed().filter((m) => matchesModelQuery(m.id, identify(table, m.id).displayName, q))
    },
    { equals: sameListed },
  )

  const toggleModel = (id: ModelId) => {
    const cur = selectedIds()
    if (cur.includes(id)) {
      const next = cur.filter((x) => x !== id)
      setSelectedIds(next)
      if (primaryId() === id) setPrimaryId(next[0] ?? "")
    } else {
      setSelectedIds([...cur, id])
      if (!primaryId()) setPrimaryId(id)
    }
  }

  const addManualModel = () => {
    const raw = manualInput().trim()
    if (!raw) return
    const id = toModelId(raw)
    if (!allListed().some((m) => m.id === id)) setManualModels((prev) => [...prev, id])
    if (!selectedIds().includes(id)) setSelectedIds((prev) => [...prev, id])
    if (!primaryId()) setPrimaryId(id)
    setManualInput("")
    setStep2Error(null)
  }

  const effectiveSelected = createMemo<readonly ModelId[]>(
    () => {
      const typed = manualInput().trim()
      const base = selectedIds()
      if (!typed) return base
      const id = toModelId(typed)
      return base.includes(id) ? base : [...base, id]
    },
    { equals: sameIds },
  )

  const effectivePrimary = (): ModelId | undefined => {
    const ids = effectiveSelected()
    if (!ids.length) return undefined
    const p = primaryId()
    return p && ids.includes(p) ? p : ids[0]
  }

  const builtin = createMemo(() => builtinRoles(roleList()))
  const unsetCount = createMemo(() => {
    const pid = providerId()
    const mid = effectivePrimary()
    return pid && mid ? reachOf(builtin(), "fill", { provider: pid, model: mid }) : 0
  })

  const finish = async () => {
    if (finishing()) return
    const pid = providerId()
    const ids = effectiveSelected()
    const primary = effectivePrimary()
    if (!pid || !ids.length || !primary) return
    setFinishing(true)
    setStep2Error(null)
    try {
      const current = registry.get(providers).find((p) => p.id === pid)
      if (!current) {
        setStep2Error("common.saveFailed")
        notify.error(t("common.saveFailed"))
        return
      }
      const remoteById = new Map(remoteModels().map((m) => [m.id, m]))
      const chosen: Listed[] = ids.map((id) => remoteById.get(id) ?? { id })
      await putProvider(withModels(current, chosen))
      const roleIds = builtinRoles(registry.get(agents)).map((r) => r.definition.id)
      const ok = await saveModels(roleIds, "fill", { provider: pid, model: primary })
      if (ok) setupDialog.close()
      else setStep2Error("common.saveFailed")
    } catch {
      setStep2Error("common.saveFailed")
      notify.error(t("common.saveFailed"))
    } finally {
      setFinishing(false)
    }
  }

  return (
    <Modal
      class="provider-setup"
      title={t("providers.setupTitle")}
      controller={setupDialog}
      onClose={() => {
        onAddedCallback = undefined
        reset()
      }}
    >
      <Show when={session() > 0}>
        <Show
          when={step() === 1}
          fallback={
            <div class="flex flex-col min-h-0 flex-1">
              <div class="modal-body scroller gap-3">
                <p class="m-0 text-footnote text-ink-2">{t("providers.stepModels")}</p>
                <Show when={!fetching() && allListed().length > 0}>
                  <SearchField
                    layered
                    value={search()}
                    onInput={setSearch}
                    placeholder={t("providers.searchModels")}
                    label={t("providers.searchModelsLabel")}
                  />
                </Show>
                <Show
                  when={!fetching()}
                  fallback={
                    <div class="p-4 rounded-card bg-alpha-1 text-center text-footnote text-ink-2" role="status">
                      {t("providers.fetching")}
                    </div>
                  }
                >
                  <Show when={fetchFailed()}>
                    <div class="p-4 rounded-card bg-alpha-1 flex flex-col items-start gap-2" role="alert">
                      <span class="text-footnote text-danger">{t("common.loadFailed")}</span>
                      <button
                        type="button"
                        class="btn sm"
                        onClick={() => {
                          const pid = providerId()
                          if (pid) fetchProviderModels(pid)
                        }}
                      >
                        {t("common.retry")}
                      </button>
                    </div>
                  </Show>
                  <Show when={!fetchFailed() && allListed().length === 0}>
                    <div class="p-4 rounded-card bg-alpha-1 text-footnote text-ink-2">{t("providers.noListing")}</div>
                  </Show>
                  <Show when={allListed().length > 0}>
                    <div
                      class="flex flex-col gap-1 max-h-56 overflow-y-auto overscroll-contain p-2 rounded-card bg-alpha-1"
                      role="group"
                      aria-label={t("providers.models")}
                    >
                      <Show
                        when={filteredModels().length > 0}
                        fallback={<p class="m-0 py-3 text-center text-footnote text-ink-3">{t("providers.noMatch")}</p>}
                      >
                        <For each={filteredModels()} keyed={(m) => m.id}>
                          {(m) => (
                            <Tick
                              class="flex items-center gap-2 min-h-control px-2 rounded-base text-body text-ink"
                              on={selectedIds().includes(m().id)}
                              onFlip={() => toggleModel(m().id)}
                            >
                              <span class="flex-1 min-w-0 truncate">{identify(names().names, m().id).displayName}</span>
                            </Tick>
                          )}
                        </For>
                      </Show>
                    </div>
                  </Show>
                  <div class="field-group">
                    <span class="label">{t("providers.manualModelHint")}</span>
                    <div class="flex items-center gap-2">
                      <TextInput
                        class="flex-1 min-w-0"
                        placeholder={t("models.modelIdExample")}
                        aria-label={t("models.modelId")}
                        value={manualInput()}
                        onInput={(e) => setManualInput(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
                            e.preventDefault()
                            addManualModel()
                          }
                        }}
                      />
                      <button type="button" class="btn" disabled={!manualInput().trim()} onClick={addManualModel}>
                        <Plus aria-hidden="true" />
                        <span>{t("models.addModel")}</span>
                      </button>
                    </div>
                  </div>
                  <Show when={effectiveSelected().length > 0}>
                    <div class="field-group">
                      <div class="flex items-center justify-between gap-2">
                        <span class="label">{t("providers.primaryModel")}</span>
                        <span class="text-caption text-ink-3">
                          {t("providers.selectedCount", { n: effectiveSelected().length })}
                        </span>
                      </div>
                      <Menu<ModelId>
                        label={t("providers.primaryModel")}
                        value={effectivePrimary()}
                        options={effectiveSelected().map((id) => ({
                          value: id,
                          label: identify(names().names, id).displayName,
                        }))}
                        onPick={setPrimaryId}
                      />
                    </div>
                  </Show>
                </Show>
                <Show when={step2Error()}>
                  {(key) => (
                    <div class="text-footnote text-danger" role="alert">
                      {t(key())}
                    </div>
                  )}
                </Show>
              </div>
              <DialogFoot onCancel={() => setupDialog.close()}>
                <button
                  type="button"
                  class="btn primary"
                  disabled={finishing() || fetching() || !effectivePrimary()}
                  onClick={() => void finish()}
                >
                  {unsetCount() > 0 ? t("providers.finishSetup", { n: unsetCount() }) : t("providers.finishSetupNone")}
                </button>
              </DialogFoot>
            </div>
          }
        >
          <form class="flex flex-col min-h-0 flex-1" onSubmit={(e) => void submitStep1(e)}>
            <div class="modal-body scroller gap-3">
              <div class="field-group">
                <span class="label">{t("providers.preset")}</span>
                <Segment<SetupPresetId>
                  full
                  label={t("providers.preset")}
                  value={preset()}
                  options={SETUP_PRESETS.map((p) => ({
                    value: p.id,
                    label: p.id === "custom" ? t("providers.presetCustom") : (p.label ?? p.name),
                  }))}
                  onPick={pickPreset}
                />
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label class="field-group">
                  <span class="label">{t("providers.name")}</span>
                  <TextInput
                    required
                    placeholder={t("providers.nameExample")}
                    value={name()}
                    onInput={(e) => setName(e.currentTarget.value)}
                  />
                </label>
                <label class="field-group">
                  <span class="label">{t("providers.apiKey")}</span>
                  <SecretInput
                    ref={(el) => (keyInput = el)}
                    class="field"
                    placeholder={t("providers.enterKey")}
                    value={apiKey()}
                    onInput={(e) => setApiKey(e.currentTarget.value)}
                  />
                </label>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3">
                <div class="field-group">
                  <span class="label">{t("models.endpointFormat")}</span>
                  <Menu<Format>
                    label={t("models.endpointFormat")}
                    value={format()}
                    options={FORMATS.map((f) => ({ value: f, label: FORMAT[f] }))}
                    onPick={setFormat}
                  />
                </div>
                <label class="field-group">
                  <span class="label">{t("providers.baseUrl")}</span>
                  <TextInput
                    required
                    type="url"
                    inputmode="url"
                    placeholder={t("providers.baseUrlExample")}
                    value={baseUrl()}
                    onInput={(e) => setBaseUrl(e.currentTarget.value)}
                  />
                </label>
              </div>
              <Show when={step1Error()}>
                {(key) => (
                  <div class="text-footnote text-danger" role="alert">
                    {t(key())}
                  </div>
                )}
              </Show>
            </div>
            <DialogFoot onCancel={() => setupDialog.close()}>
              <button type="submit" class="btn primary" disabled={savingStep1() || !name().trim() || !baseUrl().trim()}>
                {t("providers.continue")}
              </button>
            </DialogFoot>
          </form>
        </Show>
      </Show>
    </Modal>
  )
}
