// The stages of a card's turn as its author sets them (workshop.tsx): which run, which wait on another.
import {
  resolvePolicy,
  standingPlan,
  type FrozenStageState,
  type PipelinePolicy,
  type PipelineStage,
} from "@effect-tavern/runtime/src/plan.ts"
import { Button } from "@ui-sdk/solid/button"
import { createMemo, For, Show } from "solid-js"
import { Switch } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"

const POLICY_GROUPS: readonly { readonly label: Key; readonly stages: readonly PipelineStage[] }[] = [
  { label: "policy.prose", stages: ["narrate", "lookup", "polish"] },
  { label: "policy.afterTurn", stages: ["record", "theater"] },
  { label: "policy.background", stages: ["offstage", "dream"] },
]

/** Whether a stage as resolved runs. */
const runs = (state: boolean | FrozenStageState): boolean => state !== false && state !== "off"
/** Whether a card narrates: the narrator's template has nothing to say while it does not. */
export const narrates = (policy?: PipelinePolicy): boolean => runs(resolvePolicy({ card: policy }).stages.narrate)

/** The flow heading's way back, there only while the card declares a stage of its own. */
export const PolicyReset = (props: { policy: PipelinePolicy | undefined; onReset: () => void }) => (
  <Show when={Object.keys(props.policy ?? {}).length}>
    <Button
      class="btn sm ghost"
      aria-label={`${t("policy.title")} · ${t("policy.reset")}`}
      onClick={() => props.onReset()}
    >
      {t("policy.reset")}
    </Button>
  </Show>
)

export const PolicyRows = (props: {
  label: string
  policy: PipelinePolicy | undefined
  onPick: (next: PipelinePolicy) => void
}) => {
  const policy = createMemo(() => resolvePolicy({ card: props.policy }))
  const prediction = createMemo(() => standingPlan({ card: props.policy }))
  const renderStage = (stage: PipelineStage) => {
    const from = () => {
      const turn = prediction()
      return "stages" in turn ? turn.from[stage] : undefined
    }
    // idling by default reads as off, so one press asks for it; wanted without what it works on, a stage stays on
    const on = () => runs(policy().stages[stage]) && from() !== "unasked"
    // dream is one of the offstage calls: with those closed it keeps what it is set to, and waits
    const held = () => stage === "dream" && !policy().stages.offstage
    const quiet = () => held() || from() === "unmet" || from() === "unasked"
    return (
      <li class="policy-stage" data-from={from()} data-quiet={quiet() ? "" : undefined}>
        <span class={["policy-stage-label", quiet() ? "text-ink-3" : on() ? "text-ink" : "text-ink-2"]}>
          {t(`policy.${stage}`)}
        </span>
        <Switch
          label={`${props.label} · ${t(`policy.${stage}`)}`}
          on={on()}
          disabled={held()}
          onFlip={() => props.onPick({ ...props.policy, [stage]: !on() })}
        />
      </li>
    )
  }
  return (
    <div class="policy-scope" role="group" aria-label={props.label}>
      <div class="policy-groups">
        <For each={POLICY_GROUPS}>
          {(group) => (
            <div class="policy-group">
              <span class="policy-group-label">{t(group.label)}</span>
              <ul aria-label={t(group.label)}>
                <For each={group.stages}>{renderStage}</For>
              </ul>
            </div>
          )}
        </For>
      </div>
    </div>
  )
}
