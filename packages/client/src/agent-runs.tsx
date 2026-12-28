// What a role runs on: its model, or the one it follows, against what its work asks of a model; its thinking effort and
// template; the tools it may be given; and for the one that edits the tavern, how far it may go unasked.
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { createMemo, For, Show } from "solid-js"
import { AgentMcp } from "./agent-mcp.tsx"
import {
  type Demand,
  demandsOf,
  facesOf,
  type Feature,
  followed,
  followOn,
  NARRATOR,
  notesOn,
  optionalPacks,
  packOn,
  packSteps,
  PACKS,
  type Permission,
  roleConflicts,
  roleOf,
  withEffort,
  withHat,
  withModel,
  withPack,
  withPermission,
} from "./agents.ts"
import { read } from "./bridge.ts"
import {
  conflictText,
  hatOptions,
  modelOptions,
  noteText,
  pairKey,
  pairOf,
  staleHatOption,
  staleModelOption,
} from "./connections.ts"
import { Menu, Segment, Switch } from "./controls.tsx"
import { EffortSlider } from "./effort-slider.tsx"
import { type Key, t } from "./i18n.ts"
import { Check, Close, Jump, Template } from "./icons.tsx"
import { agents, hats, nameTable, providers } from "./library.ts"
import { registry } from "./atom.ts"
import { moveTo } from "./settings-navigation.ts"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { putAgent } from "./agent-wire.ts"

const FEATURES: Record<Feature, { readonly name: Key; readonly lost: Key; readonly refused: Key }> = {
  tools: { name: "agents.feature.tools", lost: "agents.lost.tools", refused: "agents.refused.tools" },
  structured: {
    name: "agents.feature.structured",
    lost: "agents.lost.structured",
    refused: "agents.refused.structured",
  },
  prefill: { name: "agents.feature.prefill", lost: "agents.lost.prefill", refused: "agents.refused.prefill" },
  reasoningBack: {
    name: "agents.feature.reasoningBack",
    lost: "agents.lost.reasoningBack",
    refused: "agents.refused.reasoningBack",
  },
}
/** What each permission does with what a tool would do (runtime catalog/authorize.ts `SCOPES`). */
const REACH: Record<Permission, readonly (readonly [Key, "allow" | "ask" | "deny"])[]> = {
  readonly: [
    ["agents.reach.model", "ask"],
    ["agents.reach.assets", "deny"],
    ["agents.reach.outside", "deny"],
  ],
  workspace: [
    ["agents.reach.model", "allow"],
    ["agents.reach.assets", "ask"],
    ["agents.reach.outside", "ask"],
  ],
  admin: [
    ["agents.reach.model", "allow"],
    ["agents.reach.assets", "allow"],
    ["agents.reach.outside", "ask"],
  ],
}
const TIERS = ["readonly", "workspace", "admin"] as const satisfies readonly Permission[]

export const AgentRuns = (props: { role: ResolvedAgent }) => {
  const roles = read(agents)
  const list = read(providers)
  const hatList = read(hats)
  const names = read(nameTable)
  const id = () => props.role.definition.id
  const pairs = createMemo(() => modelOptions(list(), names().names))
  const faces = () => facesOf(props.role)
  const lead = () => followed(roles(), props.role)
  const follow = () => {
    const to = lead()
    return to ? [{ value: "", label: followOn(to, list(), names().names) }] : []
  }
  const notesNow = () => {
    const all = registry.get(agents)
    const worn = roleOf(all, NARRATOR)?.hat
    if (id() !== NARRATOR) return []
    return notesOn(
      registry.get(providers),
      all,
      registry.get(hats).find((h) => h.id === worn),
    )
  }
  /** Written; a note the change brought about is said once. */
  const save = (edit: Parameters<typeof putAgent>[1]) => {
    const before = notesNow()
    return putAgent(id(), edit).then(
      () => {
        for (const n of notesNow()) if (!before.includes(n)) notify.hint(`hat-note:${n}`, noteText(n))
      },
      () => notify.error(t("common.saveFailed")),
    )
  }
  const demands = () => demandsOf(list(), props.role)
  const packs = () => optionalPacks(props.role)
  return (
    <div class="agent-column" role="group" aria-label={t("agents.runs")}>
      <section class="agent-part">
        <h3>{t("agents.model")}</h3>
        <Menu
          label={t("agents.model")}
          placeholder={t("settings.unset")}
          value={props.role.delta.model ? pairKey(props.role.delta.model) : lead() ? "" : undefined}
          options={[...follow(), ...pairs()]}
          stale={staleModelOption(list(), props.role.delta.model, names().names)}
          home={props.role.model?.provider}
          onPick={(k) => void save(withModel(k ? pairOf(k) : undefined))}
        />
        <Show when={pairs().length === 0}>
          <button type="button" class="btn sm ghost self-start" onClick={() => moveTo("providers")}>
            <span>{t("app.goProviders")}</span>
            <Jump aria-hidden="true" />
          </button>
        </Show>
        <Show when={demands().length}>
          <Demands list={demands()} />
        </Show>
      </section>
      <EffortSlider
        value={props.role.delta.effort}
        unsetLabel={
          props.role.definition.model.cost === "economy" ? t("agents.effortEconomy") : t("agents.effortModel")
        }
        onPick={(v) => save(withEffort(v))}
      />
      <Show when={faces().hat}>
        <section class="agent-part">
          <h3>{t("agents.hat")}</h3>
          <div class="row">
            <Menu
              label={t("agents.hat")}
              value={props.role.hat ?? ""}
              options={[{ value: "", label: t("settings.noHat") }, ...hatOptions(hatList())]}
              stale={staleHatOption(hatList(), props.role.hat)}
              onPick={(v) => void save(withHat(v || undefined))}
            />
            <Show when={hatList().find((h) => h.id === props.role.hat)}>
              {(h) => (
                <Tip class="icon boxed" label={t("agents.openHat")} onClick={() => moveTo("templates", h().id)}>
                  <Template />
                </Tip>
              )}
            </Show>
          </div>
          <For each={roleConflicts(list(), hatList(), props.role)}>
            {(c) => <div class="warn">{conflictText(c)}</div>}
          </For>
        </section>
      </Show>
      <Show when={packs().length}>
        <section class="agent-part">
          <h3>{t("agents.tools")}</h3>
          <div class="general-group">
            <For each={packs()} keyed={(p) => p.id}>
              {(pack) => {
                const label = () => {
                  const known = PACKS[pack().id]
                  return known ? t(known) : pack().label
                }
                return (
                  <div class="general-pref-row">
                    <div class="general-pref-line">
                      <span class="text-body">{label()}</span>
                      <Show when={packSteps(props.role, pack())}>
                        {(n) => <span class="agent-steps tabular-nums">{t("agents.steps", { n: n() })}</span>}
                      </Show>
                      <Switch
                        label={label()}
                        on={packOn(props.role, pack())}
                        onFlip={() => void save(withPack(pack(), !packOn(props.role, pack())))}
                      />
                    </div>
                  </div>
                )
              }}
            </For>
          </div>
        </section>
      </Show>
      <Show when={faces().permission}>
        <section class="agent-part">
          <h3>{t("agents.permission")}</h3>
          <Segment
            full
            label={t("agents.permission")}
            value={props.role.permission}
            options={TIERS.map((value) => ({ value, label: t(`outside.scope.${value}`) }))}
            onPick={(v) => void save(withPermission(props.role, v))}
          />
          <dl class="agent-reach">
            <For each={REACH[props.role.permission]} keyed={([what]) => what}>
              {(row) => (
                <div data-verdict={row()[1]}>
                  <dt>{t(row()[0])}</dt>
                  <dd>{t(`agents.verdict.${row()[1]}`)}</dd>
                </div>
              )}
            </For>
          </dl>
        </section>
      </Show>
      <Show when={faces().external}>
        <AgentMcp role={props.role} save={(edit) => void save(edit)} />
      </Show>
    </div>
  )
}

/** Each feature with whether the model has it, and for one it lacks, what the role does without it. */
const Demands = (props: { list: readonly Demand[] }) => (
  <div class="agent-demands">
    <ul>
      <For each={props.list} keyed={(d) => d.feature}>
        {(d) => (
          <li
            class="tag"
            data-met={d().met === undefined ? "unknown" : String(d().met)}
            data-needed={d().needed ? "" : undefined}
          >
            <Show when={d().met !== undefined}>
              <Show when={d().met} fallback={<Close aria-label={t("agents.lacks")} />}>
                <Check aria-label={t("agents.has")} />
              </Show>
            </Show>
            {t(d().needed ? "agents.needs" : "agents.prefers", { feature: t(FEATURES[d().feature].name) })}
          </li>
        )}
      </For>
    </ul>
    <For each={props.list.filter((d) => d.met === false)} keyed={(d) => d.feature}>
      {(d) => (
        <p class={d().needed ? "warn" : "agent-hint"}>
          {t(d().needed ? FEATURES[d().feature].refused : FEATURES[d().feature].lost)}
        </p>
      )}
    </For>
  </div>
)
