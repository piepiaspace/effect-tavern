import { checkProtocolCompatibility } from "@effect-tavern/provider/src/protocol.ts"
import type { ModelId } from "@effect-tavern/runtime/src/ids.ts"
// A provider's models (the settings page's 模型服务 section, providers.tsx): the writes to its list, and the dialogs
// about one model, which take only the provider's id and an opener: one model's settings (a draft of its entry,
// written when the dialog closes) and a model added by id. Every write goes through wire.ts and comes back as the list.
import { DEFAULTS, type Capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { ModelEntry, Provider } from "@effect-tavern/provider/src/providers.ts"
import { createSignal, For, Show, onSettled } from "solid-js"
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { ModelTasks } from "./agent-models.tsx"
import { builtinRoles } from "./agents.ts"
import { read } from "./bridge.ts"
import { DialogFoot, FORMAT, Menu, Modal, type Opener, Switch, TextInput, dialogHandle } from "./controls.tsx"
import {
  capOf,
  FORMATS,
  formatOf,
  hasCompatOverrides,
  withCapability,
  without,
  withModels,
  withoutModels,
} from "./connections.ts"
import { Next } from "./icons.tsx"
import { EffortSlider } from "./effort-slider.tsx"
import { formatTokens, ModelFactsBar } from "./model-badges.tsx"
import { agents, nameTable, providers } from "./library.ts"
import { registry } from "./atom.ts"
import { patchProvider, putProvider, type Listed } from "./wire.ts"
import { notify } from "./toast.tsx"
import { t } from "./i18n.ts"

const OUTPUT_PRESETS: readonly [string, number][] = [
  ["8K", 8192],
  ["16K", 16384],
  ["32K", 32768],
  ["64K", 65536],
]

/** Added as listed, one already there with no format of its own taking the listing's too (添加全部 fixes what 更正
 *  would; connections.ts `withModels`). */
export const addModels = (p: Provider, models: readonly Listed[]) =>
  void putProvider(withModels(p, models)).catch(() => notify.error(t("common.saveFailed")))
export const removeModels = (p: Provider, ids: readonly string[]) =>
  void putProvider(withoutModels(p, ids)).catch(() => notify.error(t("common.saveFailed")))

// ───────── The model dialog: a draft of one entry, written when the dialog closes ─────────

export const ModelDialog = (props: { id: string; opener: Opener<ModelEntry> }) => {
  const list = read(providers)
  const p = () => list().find((x) => x.id === props.id)
  const el = dialogHandle()
  const [entry, setEntry] = createSignal<ModelEntry | null>(null)
  /** Opened again while it is still leaving, the dialog never closes (`onClose`): the model it leaves is written now, and
   *  its own row pressed again takes it up as it stands, an edit kept and a removal called off. */
  const openOn = (m: ModelEntry) => {
    const held = entry()
    if (held?.id !== m.id) {
      if (held) commit()
      setEntry(m)
    }
    removing = false
    void el.open()
  }
  onSettled(() => {
    props.opener(openOn)
  })
  const change = (f: (m: ModelEntry) => ModelEntry) => setEntry((m) => (m ? f(m) : m))
  /** An override set only where it differs from the format's default. */
  const setCap = <K extends keyof Capabilities>(k: K, v: Capabilities[K]) => {
    const x = p()
    if (x) change((m) => withCapability(x, m, k, v))
  }
  const sample = (key: "temperature" | "topP", value: number | null) =>
    change((m) => {
      const knobs = { ...m.chatSampling }
      if (value === null) delete knobs[key]
      else knobs[key] = value
      return without(m, "chatSampling", Object.keys(knobs).length ? knobs : undefined)
    })
  let removing = false
  /** As the dialog has closed: the one write it makes, the entry's or its removal. */
  const commit = () => {
    const m = entry()
    const x = p()
    const gone = removing
    removing = false
    setEntry(null)
    if (gone) {
      if (m && x) removeModels(x, [m.id])
      return
    }
    const stored = x?.models.find((y) => y.id === m?.id)
    if (m && x && JSON.stringify(m) !== JSON.stringify(stored))
      void putProvider({ ...x, models: x.models.map((y) => (y.id === m.id ? m : y)) }).catch(() =>
        notify.error(t("common.saveFailed")),
      )
  }
  const remove = () => {
    removing = true
    el.close()
  }
  const enableProvider = async () => {
    const x = p()
    if (!x || x.enabled) return
    try {
      await patchProvider(x.id, (cur) => ({ ...cur, enabled: true }))
    } catch {
      notify.error(t("common.saveFailed"))
    }
  }
  return (
    <Modal title={entry()?.id ?? ""} controller={el} onClose={commit}>
      <Show when={entry() && p() ? { m: entry()!, x: p()! } : undefined}>
        {(c) => {
          const known = () => identify(read(nameTable)().names, c().m.id).known
          const fmt = () => formatOf(c().x, c().m)
          const def = () => DEFAULTS[fmt()]
          const outputPresets = () => {
            const cap = known()?.output
            return cap ? OUTPUT_PRESETS.filter(([, n]) => n <= cap) : OUTPUT_PRESETS
          }
          const structLabel = (v: Capabilities["structured"], label: string) =>
            def().structured === v ? t("models.compatDefaultOption", { label }) : label
          return (
            <>
              <div class="modal-body scroller gap-3 py-2">
                <ModelFactsBar id={c().m.id} known={known()} />

                <ModelTasks
                  roles={builtinRoles(read(agents)())}
                  pair={{ provider: c().x.id, model: c().m.id }}
                  off={!c().x.enabled}
                  onEnable={enableProvider}
                />

                <div class="field-group">
                  <span class="label">{t("models.endpointFormat")}</span>
                  <Menu
                    label={t("models.endpointFormat")}
                    value={c().m.format ?? ""}
                    options={[
                      { value: "", label: t("models.defaultFormat", { format: FORMAT[c().x.defaultFormat] }) },
                      ...FORMATS.map((f) => ({ value: f, label: FORMAT[f] })),
                    ]}
                    onPick={(v) => change((m) => without(m, "format", v || undefined))}
                  />
                </div>

                <EffortSlider
                  value={c().m.effort}
                  unsetLabel={
                    known()?.reasoning === false ? t("models.effortNonReasoning") : t("models.effortUpstream")
                  }
                  onPick={(v) => void change((m) => without(m, "effort", v))}
                />

                <TokenField
                  label={t("models.maxOutput")}
                  cap={known()?.output ? t("models.metaOutput", { n: formatTokens(known()!.output!) }) : undefined}
                  placeholder={t("models.unset")}
                  presets={outputPresets()}
                  min={256}
                  value={c().m.maxOutputTokens}
                  onChange={(v) => change((m) => without(m, "maxOutputTokens", v))}
                />

                <details class="model-compat">
                  <summary>
                    <Next class="compat-chevron size-3 text-ink-3" aria-hidden="true" />
                    <span>{t("models.chatSampling")}</span>
                    <Show when={c().m.chatSampling}>
                      <span class="compat-dot size-1.5 rounded-pill bg-warn" aria-hidden="true" />
                    </Show>
                  </summary>
                  <div class="grid grid-cols-2 gap-3 pt-2">
                    <For each={["temperature", "topP"] as const}>
                      {(key) => (
                        <div class="field-group">
                          <span class="label">{t(`chat.set.${key}`)}</span>
                          <NumberInput
                            min={0}
                            max={key === "topP" ? 1 : 2}
                            step={0.01}
                            format={{ maximumFractionDigits: 10 }}
                            value={c().m.chatSampling?.[key] ?? null}
                            onValueChange={(v) => sample(key, v)}
                          >
                            <NumberInputGroup class="input-box sm">
                              <NumberInputControl
                                aria-label={t(`chat.set.${key}`)}
                                placeholder={t("models.unset")}
                                class="tabular-nums"
                              />
                            </NumberInputGroup>
                          </NumberInput>
                        </div>
                      )}
                    </For>
                  </div>
                  <Show
                    when={checkProtocolCompatibility({ format: fmt(), prefill: false }, undefined, [], {
                      sampling: c().m.chatSampling,
                    }).some((issue) => issue.code === "temperature-with-top-p")}
                  >
                    <span class="text-caption text-danger">{t("chat.conflict.temperature-with-top-p")}</span>
                  </Show>
                </details>

                <details class="model-compat">
                  <summary>
                    <Next class="compat-chevron size-3 text-ink-3" aria-hidden="true" />
                    <span>{t("models.compat")}</span>
                    <Show when={hasCompatOverrides(c().x, c().m)}>
                      <span class="compat-dot size-1.5 rounded-pill bg-warn" aria-hidden="true" />
                    </Show>
                  </summary>
                  <div class="flex flex-col gap-2 pt-2 text-footnote text-ink-2">
                    <div class="flex items-center justify-between gap-3 min-h-[var(--control)]">
                      <div class="flex flex-col">
                        <span>{t("models.prefill")}</span>
                        <span class="text-caption text-ink-3">
                          {def().prefill ? t("models.compatDefaultOn") : t("models.compatDefaultOff")}
                        </span>
                      </div>
                      <Switch
                        on={capOf(c().x, c().m, "prefill")}
                        label={t("models.prefill")}
                        onFlip={() => setCap("prefill", !capOf(c().x, c().m, "prefill"))}
                      />
                    </div>
                    <div class="flex items-center justify-between gap-3 min-h-[var(--control)]">
                      <div class="flex flex-col">
                        <span>{t("models.thinkingHistory")}</span>
                        <span class="text-caption text-ink-3">
                          {def().reasoningBack ? t("models.compatDefaultOn") : t("models.compatDefaultOff")}
                        </span>
                      </div>
                      <Switch
                        on={capOf(c().x, c().m, "reasoningBack")}
                        label={t("models.thinkingHistory")}
                        onFlip={() => setCap("reasoningBack", !capOf(c().x, c().m, "reasoningBack"))}
                      />
                    </div>
                    <div class="inline-row flex items-center justify-between gap-3 min-h-[var(--control)]">
                      <span>{t("models.structured")}</span>
                      <Menu
                        small
                        label={t("models.structured")}
                        value={capOf(c().x, c().m, "structured")}
                        options={[
                          { value: "schema", label: structLabel("schema", t("models.structuredSchema")) },
                          { value: "tool", label: structLabel("tool", t("models.structuredTool")) },
                          // `json` only differs from `schema` where the compat driver gates response_format on it
                          ...(fmt() === "openai-compatible"
                            ? [{ value: "json" as const, label: structLabel("json", t("models.structuredJson")) }]
                            : []),
                        ]}
                        onPick={(v) => setCap("structured", v)}
                      />
                    </div>
                  </div>
                </details>
              </div>
              <div class="modal-foot">
                <div class="modal-foot-start">
                  <button type="button" class="btn ghost danger" onClick={remove}>
                    {t("providers.removeModel")}
                  </button>
                </div>
                <button type="button" class="btn primary" onClick={() => el.close()}>
                  {t("common.done")}
                </button>
              </div>
            </>
          )
        }}
      </Show>
    </Modal>
  )
}

/** Token ceiling field with inline preset chips (pressing an active preset clears back to default).
 *  Keeps a local draft while typing so partial/below-min numbers never commit to the model entry. */
const TokenField = (props: {
  label: string
  cap?: string
  placeholder: string
  presets: readonly [string, number][]
  min: number
  value: number | undefined
  onChange: (v: number | undefined) => void
}) => {
  const [draft, setDraft] = createSignal<string | null>(null)
  const shown = () => draft() ?? (props.value === undefined ? "" : String(props.value))
  return (
    <div class="field-group">
      <div class="flex flex-wrap items-center justify-between gap-2 min-h-6">
        <div class="flex items-baseline gap-2">
          <span class="text-footnote font-semibold">{props.label}</span>
          <Show when={props.cap}>{(cap) => <span class="text-caption text-ink-3 tabular-nums">{cap()}</span>}</Show>
        </div>
        <div class="flex flex-wrap gap-1">
          <For each={props.presets} keyed={false}>
            {(p) => (
              <button
                type="button"
                class="preset-chip h-[var(--control-sm)] px-2 rounded-sm text-caption tabular-nums"
                aria-pressed={props.value === p()[1] ? "true" : "false"}
                onClick={() => {
                  setDraft(null)
                  props.onChange(props.value === p()[1] ? undefined : p()[1])
                }}
              >
                {p()[0]}
              </button>
            )}
          </For>
        </div>
      </div>
      <TextInput
        class="tabular-nums"
        type="number"
        inputmode="numeric"
        min={props.min}
        placeholder={props.placeholder}
        aria-label={props.label}
        value={shown()}
        onInput={(e) => {
          const text = e.currentTarget.value
          const trimmed = text.trim()
          if (!trimmed) {
            setDraft(null)
            props.onChange(undefined)
            return
          }
          setDraft(text)
          const n = Number(trimmed)
          if (Number.isInteger(n) && n >= props.min) props.onChange(n)
        }}
        onBlur={() => setDraft(null)}
      />
    </div>
  )
}

// ───────── Add a model by id ─────────
export const AddModelDialog = (props: { id: string; opener: Opener<undefined> }) => {
  const el = dialogHandle()
  const [id, setId] = createSignal("")
  onSettled(() => {
    props.opener(() => (setId(""), void el.open()))
  })
  return (
    <Modal title={t("models.addModel")} narrow controller={el}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const p = registry.get(providers).find((x) => x.id === props.id)
          if (p && id().trim())
            // oxlint-disable-next-line tavern/no-id-assertion -- upstream model names accept every string.
            addModels(p, [{ id: id().trim() as ModelId }])
          el.close()
        }}
      >
        <div class="modal-body scroller">
          <label class="field-group">
            <span class="label">
              {t("models.modelId")} <span class="text-danger">*</span>
            </span>
            <TextInput
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              required
              placeholder={t("models.modelIdExample")}
              value={id()}
              onInput={(e) => setId(e.currentTarget.value)}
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
