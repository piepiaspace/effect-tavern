import {
  DEFAULT_RP_POLICY,
  type FrozenStageState,
  type PipelinePolicy,
  type PipelineStage,
  type StandingPlan,
} from "@effect-tavern/runtime/src/plan.ts"
import { For } from "solid-js"
import { Segment, Switch } from "./controls.tsx"
import { Ban, Bot, Write } from "./icons.tsx"
import { type Key, t } from "./i18n.ts"

const POLICY_GROUPS: readonly { readonly label: Key; readonly stages: readonly PipelineStage[] }[] = [
  { label: "policy.prose", stages: ["narrate", "lookup", "polish"] },
  { label: "policy.afterTurn", stages: ["record", "theater"] },
  { label: "policy.background", stages: ["offstage", "dream"] },
]

/** Picking the underlying card and active knot value (or the default in the workshop) releases just that stage. */
export const policyWith = <S extends PipelineStage>(
  policy: PipelinePolicy | null | undefined,
  stage: S,
  value: Required<PipelinePolicy>[S],
  baseline?: PipelinePolicy,
): PipelinePolicy | undefined => {
  const next = { ...policy, [stage]: value }
  if (value === (baseline?.[stage] ?? DEFAULT_RP_POLICY[stage])) delete next[stage]
  return Object.keys(next).length ? next : undefined
}

export const executionOptions = (disabled = false) =>
  [
    { value: "direct", label: t("policy.direct"), tip: t("policy.direct"), icon: Write, disabled },
    { value: "agent", label: t("policy.agent"), tip: t("policy.agent"), icon: Bot, disabled },
  ] as const

export const narrationMode = (plan: StandingPlan | undefined, policy?: PipelinePolicy | null): FrozenStageState =>
  plan && "stages" in plan ? plan.stages.narrate : policy?.narrate === false ? "off" : (policy?.narrate ?? "direct")

export const PolicyRows = (props: {
  label: string
  policy: PipelinePolicy | null | undefined
  baseline?: PipelinePolicy
  plan: StandingPlan | undefined
  onPick: (next: PipelinePolicy | undefined) => void
}) => {
  const resolved = () => (props.plan && "stages" in props.plan ? props.plan : undefined)
  const conflict = () => (props.plan && "conflict" in props.plan ? props.plan.conflict : undefined)
  const renderStage = (stage: PipelineStage) => {
    const label = () => `${props.label} · ${t(`policy.${stage}`)}`
    const at = () => (conflict()?.stage === stage ? conflict() : undefined)
    const from = () => (at() ? "conflict" : resolved()?.from[stage])
    const unmet = () => from() === "unmet"
    const state = () =>
      resolved()?.stages[stage] ?? props.policy?.[stage] ?? props.baseline?.[stage] ?? DEFAULT_RP_POLICY[stage]
    const mode = (): FrozenStageState => {
      const current = state()
      return current === false ? "off" : current === true ? "direct" : current
    }
    const tip = () => {
      const c = at()
      return c ? t("policy.conflict", { left: c.left, right: c.right }) : unmet() ? t("policy.unmet") : undefined
    }
    return (
      <li
        class={[
          "flex items-center justify-between gap-2 min-w-0 transition-opacity",
          stage === "lookup" && "policy-lead",
          unmet() && "opacity-40 hover:opacity-80 focus-within:opacity-80",
        ]}
        data-from={from()}
        data-runs={String(state())}
      >
        <span
          class={[
            "text-footnote font-medium truncate",
            at() ? "text-warn" : mode() === "off" ? "text-ink-2" : "text-ink",
          ]}
          data-tip={tip()}
        >
          {t(`policy.${stage}`)}
        </span>
        {stage === "offstage" ? (
          <Switch
            label={label()}
            on={state() === true}
            onFlip={() => props.onPick(policyWith(props.policy, stage, !state(), props.baseline))}
          />
        ) : (
          <Segment<FrozenStageState>
            small
            label={label()}
            value={mode()}
            options={[
              { value: "off", label: t("policy.off"), tip: t("policy.off"), icon: Ban, disabled: unmet() },
              ...executionOptions(unmet()),
            ]}
            onPick={(value) =>
              props.onPick(policyWith(props.policy, stage, value === "off" ? false : value, props.baseline))
            }
          />
        )}
      </li>
    )
  }
  return (
    <div class="policy-groups flex flex-col gap-2" role="group" aria-label={props.label}>
      <For each={POLICY_GROUPS}>
        {(group) => (
          <div class="flex flex-col gap-1.5 min-w-0">
            <span class="inline-flex self-start items-center px-1.5 py-0.5 rounded-sm bg-alpha-1 text-[11px] font-semibold leading-none text-ink-3">
              {t(group.label)}
            </span>
            <ul class="policy-grid grid gap-y-1.5 gap-x-5 p-0 m-0 list-none">
              <For each={group.stages}>{renderStage}</For>
            </ul>
          </div>
        )}
      </For>
    </div>
  )
}
