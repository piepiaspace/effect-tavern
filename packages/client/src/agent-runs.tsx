// What a role runs on: its model, or the one it follows, against what its work asks of a model; and its thinking effort.
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { Dynamic } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { saveRole } from "./agent-wire.ts"
import { type Demand, demandsOf, type Feature, followed, followOn, withEffort, withModel } from "./agents.ts"
import { read } from "./bridge.ts"
import { modelOptions, pairKey, pairOf, staleModelOption } from "./connections.ts"
import { Menu } from "./controls.tsx"
import { EffortSlider } from "./effort-slider.tsx"
import { type Key, t } from "./i18n.ts"
import { Insert, Model, Template, Wrench } from "./icons.tsx"
import { agents, nameTable, providers } from "./library.ts"
import { moveTo } from "./settings-navigation.ts"

const FEATURES: Record<Feature, { readonly icon: typeof Wrench; readonly name: Key; readonly refused: Key }> = {
  tools: { icon: Wrench, name: "agents.feature.tools", refused: "agents.refused.tools" },
  structured: { icon: Template, name: "agents.feature.structured", refused: "agents.refused.structured" },
  prefill: { icon: Insert, name: "agents.feature.prefill", refused: "agents.refused.prefill" },
  reasoningBack: { icon: Model, name: "agents.feature.reasoningBack", refused: "agents.refused.reasoningBack" },
}

export const AgentRuns = (props: { role: ResolvedAgent }) => {
  const roles = read(agents)
  const list = read(providers)
  const names = read(nameTable)
  const id = () => props.role.definition.id
  const pairs = createMemo(() => modelOptions(list(), names().names))
  const lead = () => followed(roles(), props.role)
  const demands = () => demandsOf(list(), props.role)
  const follow = () => {
    const to = lead()
    return to ? [{ value: "", label: followOn(to, list(), names().names) }] : []
  }
  return (
    <div class="general-group" role="group" aria-label={t("agents.runs")}>
      <div class="general-pref-row agent-model">
        <div class="agent-line">
          <span class="agent-name">{t("agents.model")}</span>
          <Demands list={demands()} />
          <Menu
            label={t("agents.model")}
            placeholder={t("settings.unset")}
            value={props.role.delta.model ? pairKey(props.role.delta.model) : lead() ? "" : undefined}
            options={[...follow(), ...pairs()]}
            stale={staleModelOption(list(), props.role.delta.model, names().names)}
            home={props.role.model?.provider}
            onPick={(k) => void saveRole(id(), withModel(k ? pairOf(k) : undefined))}
          />
        </div>
        <Show when={pairs().length === 0}>
          <button type="button" class="btn sm ghost self-end" onClick={() => moveTo("providers")}>
            {t("app.goProviders")}
          </button>
        </Show>
        <For each={demands().filter((d) => d.needed && d.met === false)} keyed={(d) => d.feature}>
          {(d) => <p class="warn">{t(FEATURES[d().feature].refused)}</p>}
        </For>
      </div>
      <div class="general-pref-row">
        <EffortSlider
          value={props.role.delta.effort}
          unsetLabel={
            props.role.definition.model.cost === "economy" ? t("agents.effortEconomy") : t("agents.effortModel")
          }
          onPick={(v) => saveRole(id(), withEffort(v))}
        />
      </div>
    </div>
  )
}

/** What its work asks of a model, a mark each: faint where the model lacks it, a warning where the work then fails. */
const Demands = (props: { list: readonly Demand[] }) => (
  <Show when={props.list.length}>
    <span class="agent-demands">
      <For each={props.list} keyed={(d) => d.feature}>
        {(d) => {
          const says = () => t(FEATURES[d().feature][d().met === false ? "refused" : "name"])
          return (
            <span
              role="img"
              data-tip={says()}
              aria-label={says()}
              data-lacks={d().met === false ? "" : undefined}
              data-needed={d().needed ? "" : undefined}
            >
              <Dynamic component={FEATURES[d().feature].icon} class="size-3.5" trigger="none" aria-hidden="true" />
            </span>
          )
        }}
      </For>
    </span>
  </Show>
)
