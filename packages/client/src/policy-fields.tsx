import {
  resolvePolicy,
  standingPlan,
  type FrozenStageState,
  type PipelinePolicy,
  type PipelineStage,
  type StandingPlan,
} from "@effect-tavern/runtime/src/plan.ts"
import { createMemo, For } from "solid-js"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { pendingTable } from "./pending.ts"
import { setStoryPolicy } from "./wire.ts"
import { Switch } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"

/** All policy controls edit the same whole declaration, including picks still in flight. */
const pendingPolicies = pendingTable<PipelinePolicy | null>()
export const storyPolicy = (id: StoryId, confirmed?: PipelinePolicy | null) =>
  pendingPolicies.shown(String(id), confirmed ?? null)
export const saveStoryPolicy = (id: StoryId, policy: PipelinePolicy | null) =>
  pendingPolicies.ask(String(id), policy, () => setStoryPolicy(id, policy))

const POLICY_GROUPS: readonly { readonly label: Key; readonly stages: readonly PipelineStage[] }[] = [
  { label: "policy.prose", stages: ["narrate", "lookup", "polish"] },
  { label: "policy.afterTurn", stages: ["record", "theater"] },
  { label: "policy.background", stages: ["offstage", "dream"] },
]

/** Whether a stage as resolved runs. */
const runs = (state: boolean | FrozenStageState): boolean => state !== false && state !== "off"
/** Whether the story narrates: the narrator's template has nothing to say while it does not. */
export const narrates = (baseline?: PipelinePolicy, policy?: PipelinePolicy | null): boolean =>
  runs(resolvePolicy({ card: baseline, story: policy }).stages.narrate)

/** Picking the underlying card and active knot value (or the default in the workshop) releases just that stage. */
const policyWith = (
  policy: PipelinePolicy | null | undefined,
  stage: PipelineStage,
  value: boolean,
  baseline?: PipelinePolicy,
): PipelinePolicy | undefined => {
  const next = { ...policy }
  delete next[stage]
  const inherited = resolvePolicy({ card: baseline, story: next })
  // An undeclared lookup idles without narration. Turning it on there explicitly requests recall.
  const explicit = stage === "lookup" && inherited.from.lookup === "default" && !runs(inherited.stages.narrate)
  if (explicit || runs(inherited.stages[stage]) !== value) return { ...next, [stage]: value }
  return Object.keys(next).length ? next : undefined
}

export const PolicyRows = (props: {
  label: string
  policy: PipelinePolicy | null | undefined
  baseline?: PipelinePolicy
  plan?: StandingPlan
  onPick: (next: PipelinePolicy | undefined) => void
}) => {
  const layers = () => ({ card: props.baseline, story: props.policy ?? undefined })
  const policy = createMemo(() => resolvePolicy(layers()))
  const prediction = createMemo(() => standingPlan(layers()))
  const conflict = () => (props.plan && "conflict" in props.plan ? props.plan.conflict : undefined)
  const renderStage = (stage: PipelineStage) => {
    const label = () => `${props.label} · ${t(`policy.${stage}`)}`
    const at = () => (conflict()?.stage === stage ? conflict() : undefined)
    const from = () => {
      const turn = prediction()
      return at() ? "conflict" : "stages" in turn ? turn.from[stage] : undefined
    }
    // idling by default reads as off, so one press asks for it; wanted without what it works on, a stage stays on
    const on = () => runs(policy().stages[stage]) && from() !== "unasked"
    return (
      <li class="policy-stage" data-from={from()} data-runs={String(on())}>
        <span class={["policy-stage-label", at() ? "text-warn" : on() ? "text-ink" : "text-ink-2"]}>
          {t(`policy.${stage}`)}
        </span>
        <Switch
          label={label()}
          on={on()}
          onFlip={() => props.onPick(policyWith(props.policy, stage, !on(), props.baseline))}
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
              <ul class="policy-row" data-count={group.stages.length}>
                <For each={group.stages}>{renderStage}</For>
              </ul>
            </div>
          )}
        </For>
      </div>
    </div>
  )
}
