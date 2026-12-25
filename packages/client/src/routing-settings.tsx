// The settings page's 默认模型 section: the main and secondary models with their templates and the recent transcript's
// ceiling, then the stages in their two groups once by stage is on. What it offers and writes is connections.ts's.
import type { HatId } from "@effect-tavern/runtime/src/ids.ts"
import type { Pair } from "@effect-tavern/runtime/src/session.ts"
import { inBackground, stagePair } from "@effect-tavern/runtime/src/stage-route.ts"
import { type JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { InstallBudget } from "./budget-fields.tsx"
import {
  conflictText,
  flipByStage,
  HAT_NONE,
  hatOf,
  hatOptions,
  hatValue,
  type HatConflict,
  type HatMenuValue,
  type HatNote,
  type HatStage,
  isHatStage,
  mainConflicts,
  mainNotes,
  modelOptions,
  noteText,
  pairKey,
  pairOf,
  secondaryConflicts,
  STAGE_GROUPS,
  STAGE_KEYS,
  stageConflicts,
  stageHatValue,
  stageNotes,
  staleHatOption,
  staleModelOption,
  withDefaultPair,
  withMainHat,
  withSecondaryHat,
  withSecondaryPair,
  withStageHat,
  withStagePair,
} from "./connections.ts"
import { Menu, Switch } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Jump, Template } from "./icons.tsx"
import { decision, hats, nameTable, providers, routing } from "./library.ts"
import { notify } from "./toast.tsx"
import { putDecision, putRouting } from "./wire.ts"

const saveFail = () => notify.error(t("common.saveFailed"))
/** The notes a write brought about, each said once. */
export const toastNewNotes = (before: readonly HatNote[], after: readonly HatNote[]) => {
  for (const n of after) if (!before.includes(n)) notify.hint(`hat-note:${n}`, noteText(n))
}

const DecisionSettings = (props: { onDecision: () => void }) => {
  const dec = read(decision)
  return (
    <div class="row">
      {/* the word is the way to its model: one target, not a bare arrow */}
      <button type="button" class="btn sm" aria-label={t("settings.setUpDecision")} onClick={() => props.onDecision()}>
        {t("decision.title")}
        <Jump aria-hidden="true" />
      </button>
      <Switch
        on={!!dec()?.enabled}
        disabled={!dec()}
        label={t("decision.title")}
        onFlip={() => void putDecision((c) => c && { ...c, enabled: !c.enabled }).catch(saveFail)}
      />
    </div>
  )
}

type MenuProps = Parameters<typeof Menu<string>>[0]
type HatMenuProps = Parameters<typeof Menu<HatMenuValue>>[0]
const RoutingCard = (props: {
  title: string
  modelLabel: string
  modelValue: string | undefined
  modelPlaceholder: string
  modelOptions: MenuProps["options"]
  modelStale: MenuProps["stale"]
  modelHome: MenuProps["home"]
  onPickModel: (k: string) => void
  hat?: {
    active: boolean
    label: string
    value: HatMenuValue
    options: HatMenuProps["options"]
    stale: HatMenuProps["stale"]
    onPick: (v: HatMenuValue) => void
  }
  conflicts: readonly HatConflict[]
  extra?: JSX.Element
}) => (
  <div class="setting-card">
    <div class="stage-head">
      <span>{props.title}</span>
    </div>
    <div class="stage-model">
      <Menu
        label={props.modelLabel}
        placeholder={props.modelPlaceholder}
        value={props.modelValue}
        options={props.modelOptions}
        stale={props.modelStale}
        home={props.modelHome}
        onPick={props.onPickModel}
      />
    </div>
    {props.extra}
    <Show when={props.hat}>
      {(h) => (
        <div class="stage-hat" data-active={h().active ? "" : undefined}>
          <Template class="hat-icon" aria-hidden="true" />
          <Menu small label={h().label} value={h().value} options={h().options} stale={h().stale} onPick={h().onPick} />
        </div>
      )}
    </Show>
    <For each={props.conflicts}>{(c) => <div class="warn">{conflictText(c)}</div>}</For>
  </div>
)

export const Routing = (props: { onDecision: () => void; onProviders: () => void }) => {
  const list = read(providers)
  const route = read(routing)
  const hatList = read(hats)
  const pairs = createMemo(() => modelOptions(list(), read(nameTable)().names))
  const hatChoices = createMemo(() => hatOptions(hatList()))
  /** A template menu whose first row follows another's. */
  const following = (label: string): HatMenuProps["options"] => [
    { value: "", label },
    { value: HAT_NONE, label: t("settings.noHat") },
    ...hatChoices(),
  ]
  const stale = (pair: Pair | undefined) => staleModelOption(list(), pair, read(nameTable)().names)
  const staleHat = (id: HatId | null | undefined) => staleHatOption(hatList(), id)
  const effectiveNotes = (r: ReturnType<typeof route>, stage?: Parameters<typeof stageNotes>[3]) =>
    stage
      ? stageNotes(list(), hatList(), r, stage)
      : r.stages
        ? stageNotes(list(), hatList(), r, "narrate")
        : mainNotes(list(), hatList(), r)
  const applyRoute = (edit: Parameters<typeof putRouting>[0], stage?: Parameters<typeof stageNotes>[3]) => {
    const cur = route(),
      before = effectiveNotes(cur, stage),
      after = effectiveNotes(edit(cur), stage)
    void putRouting(edit).then(() => toastNewNotes(before, after), saveFail)
  }
  return (
    <section class="detail-card" aria-label={t("settings.routing")}>
      <header class="detail-header">
        <h2>{t("settings.routing")}</h2>
        <span class="spacer" />
        <DecisionSettings onDecision={props.onDecision} />
      </header>
      <div class="detail-scroll scroller">
        {/* the main and secondary models in the stage cards' own grid and grammar; Decision sits in the page header in both by-stage states */}
        <div class="cards-grid routing-grid">
          <RoutingCard
            title={t("settings.mainModel")}
            modelLabel={t("settings.mainModel")}
            modelValue={route().default && pairKey(route().default!)}
            modelPlaceholder={t("settings.unset")}
            modelOptions={pairs()}
            modelStale={stale(route().default)}
            modelHome={route().default?.provider}
            onPickModel={(k) => applyRoute(withDefaultPair(pairOf(k)))}
            hat={{
              active: Boolean(route().hat),
              label: t("settings.mainHat"),
              value: route().hat ?? "",
              options: [{ value: "", label: t("settings.noHat") }, ...hatChoices()],
              stale: staleHat(route().hat),
              onPick: (v) => applyRoute(withMainHat(hatOf(v))),
            }}
            conflicts={mainConflicts(list(), hatList(), route())}
            extra={
              <Show when={pairs().length === 0}>
                <button type="button" class="btn sm ghost self-start" onClick={() => props.onProviders()}>
                  <span>{t("app.goProviders")}</span>
                  <Jump aria-hidden="true" />
                </button>
              </Show>
            }
          />
          <RoutingCard
            title={t("settings.secondaryModel")}
            modelLabel={t("settings.secondaryModel")}
            modelValue={route().secondary ? pairKey(route().secondary!) : ""}
            modelPlaceholder={t("settings.followMain")}
            modelOptions={[{ value: "", label: t("settings.followMain") }, ...pairs()]}
            modelStale={stale(route().secondary)}
            modelHome={(route().secondary ?? route().default)?.provider}
            onPickModel={(k) => applyRoute(withSecondaryPair(k ? pairOf(k) : undefined))}
            hat={{
              active: route().secondaryHat !== undefined,
              label: t("settings.secondaryHat"),
              value: hatValue(route().secondaryHat),
              options: following(t("settings.followMainHat")),
              stale: staleHat(route().secondaryHat),
              onPick: (v) => applyRoute(withSecondaryHat(v)),
            }}
            conflicts={secondaryConflicts(list(), hatList(), route())}
          />
          <div class="setting-card budget-card">
            <InstallBudget setting={route().budget} onFail={saveFail} />
          </div>
        </div>
        <div class="flex flex-col gap-2">
          <div class="block-title">
            <h3>{t("settings.byStage")}</h3>
            <div class="right">
              <Switch on={!!route().stages} label={t("settings.byStage")} onFlip={() => applyRoute(flipByStage)} />
            </div>
          </div>
          <Show when={!!route().stages}>
            <For each={STAGE_GROUPS} keyed={(g) => g.title}>
              {(group) => (
                <>
                  <h4 class="mt-2 text-footnote font-semibold text-ink-3">{t(group().title)}</h4>
                  <div class="cards-grid routing-grid stages-grid">
                    <For each={group().stages} keyed={(s) => s}>
                      {(stage) => {
                        const label = () => t(STAGE_KEYS[stage()])
                        const follow = () =>
                          t(inBackground(stage()) ? "settings.followSecondary" : "settings.followMain")
                        const followHat = () =>
                          t(inBackground(stage()) ? "settings.followSecondaryHat" : "settings.followMainHat")
                        return (
                          <RoutingCard
                            title={label()}
                            modelLabel={label()}
                            modelValue={route().stages?.[stage()] ? pairKey(route().stages![stage()]!) : ""}
                            modelPlaceholder={follow()}
                            modelOptions={[{ value: "", label: follow() }, ...pairs()]}
                            modelStale={stale(route().stages?.[stage()])}
                            modelHome={stagePair(route(), stage())?.provider}
                            onPickModel={(k) => applyRoute(withStagePair(stage(), k ? pairOf(k) : undefined), stage())}
                            hat={
                              isHatStage(stage())
                                ? {
                                    active: route().stageHats?.[stage() as HatStage] !== undefined,
                                    label: t("settings.stageHat", { stage: label() }),
                                    value: stageHatValue(route(), stage() as HatStage),
                                    options: following(followHat()),
                                    stale: staleHat(route().stageHats?.[stage() as HatStage]),
                                    onPick: (v) => applyRoute(withStageHat(stage() as HatStage, v), stage()),
                                  }
                                : undefined
                            }
                            conflicts={stageConflicts(list(), hatList(), route(), stage())}
                          />
                        )
                      }}
                    </For>
                  </div>
                </>
              )}
            </For>
          </Show>
        </div>
      </div>
    </section>
  )
}
