// One model over many tasks at once: given to those that have none, or to every one (agents.ts `withModels`). The keys say
// how many tasks they would change, and are off when that is none. Opened over the built-in roles from the overview, over
// one from its own page, and with the model already named from a provider's list (models.tsx).
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Pair } from "@effect-tavern/runtime/src/session.ts"
import { createMemo, createSignal, For, Show } from "solid-js"
import { saveModels } from "./agent-wire.ts"
import { type ModelVerb, modelsOf, reachOf } from "./agents.ts"
import { read } from "./bridge.ts"
import { modelOptions, pairKey, pairOf } from "./connections.ts"
import { type DialogHandle, Menu, Modal } from "./controls.tsx"
import { t } from "./i18n.ts"
import { nameTable, providers } from "./library.ts"
import { moveTo } from "./settings-navigation.ts"

const VERBS = ["fill", "assign"] as const satisfies readonly ModelVerb[]

/** The two keys. `pair` undefined while no model is picked. */
const ModelVerbs = (props: {
  roles: readonly ResolvedAgent[]
  pair: Pair | undefined
  small?: boolean
  onDone?: () => void
}) => {
  const [writing, setWriting] = createSignal(false)
  const write = async (verb: ModelVerb) => {
    const { pair } = props
    if (!pair) return
    setWriting(true)
    const done = await saveModels(
      props.roles.map((r) => r.definition.id),
      verb,
      pair,
    )
    setWriting(false)
    if (done) props.onDone?.()
  }
  return (
    <For each={VERBS}>
      {(verb) => {
        const n = () => reachOf(props.roles, verb, props.pair)
        return (
          <button
            type="button"
            class={{ btn: true, sm: !!props.small }}
            disabled={!props.pair || !n() || writing()}
            onClick={() => void write(verb)}
          >
            {t(`agents.${verb}`, { n: n() })}
          </button>
        )
      }}
    </For>
  )
}

/** The dialog of an overview or a role's page: the model, first the one its tasks run on already, then the keys. */
export const RoleModels = (props: { roles: readonly ResolvedAgent[]; controller: DialogHandle }) => {
  const list = read(providers)
  const names = read(nameTable)
  const options = createMemo(() => modelOptions(list(), names().names))
  const [picked, setPicked] = createSignal<string>()
  const value = () => {
    const first = props.roles.flatMap((r) => modelsOf(r).models.slice(0, 1)).map(pairKey)
    return [picked(), ...first].find((k) => k && options().some((o) => o.value === k))
  }
  const pair = () => {
    const key = value()
    return key ? pairOf(key) : undefined
  }
  const goProviders = () => {
    props.controller.close()
    moveTo("providers")
  }
  return (
    <Modal narrow title={t("agents.models")} controller={props.controller} onClose={() => setPicked(undefined)}>
      <Show
        when={options().length > 0}
        fallback={
          <>
            <div class="modal-body">
              <p class="text-footnote text-ink-2">{t("agents.noModels")}</p>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn primary" onClick={goProviders}>
                {t("app.goProviders")}
              </button>
            </div>
          </>
        }
      >
        <div class="modal-body">
          <Menu
            label={t("agents.model")}
            placeholder={t("settings.unset")}
            value={value()}
            options={options()}
            onPick={setPicked}
          />
        </div>
        <div class="modal-foot">
          <ModelVerbs roles={props.roles} pair={pair()} onDone={() => props.controller.close()} />
        </div>
      </Show>
    </Modal>
  )
}

/** The same keys for a model of a provider's list: whose tasks they set is said beside them. */
export const ModelTasks = (props: {
  roles: readonly ResolvedAgent[]
  pair: Pair
  off: boolean
  onEnable?: () => Promise<void> | void
}) => {
  const [enabling, setEnabling] = createSignal(false)
  const enable = async () => {
    if (!props.onEnable || enabling()) return
    setEnabling(true)
    try {
      await props.onEnable()
    } finally {
      setEnabling(false)
    }
  }
  return (
    <Show when={props.roles.length}>
      <div class="field-group" role="group" aria-label={t("agents.models")}>
        <span class="label">{t("agents.models")}</span>
        <Show
          when={!props.off}
          fallback={
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-base bg-surface-2 px-3 py-2">
              <span class="text-footnote text-ink-2">{t("agents.providerDisabled")}</span>
              <Show when={props.onEnable}>
                <button type="button" class="btn sm" disabled={enabling()} onClick={() => void enable()}>
                  {t("providers.enable")}
                </button>
              </Show>
            </div>
          }
        >
          <div class="flex flex-wrap gap-2">
            <ModelVerbs small roles={props.roles} pair={props.pair} />
          </div>
        </Show>
      </div>
    </Show>
  )
}
