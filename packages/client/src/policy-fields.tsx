import {
  resolvePolicy,
  standingPlan,
  type FrozenStageState,
  type PipelinePolicy,
  type PipelineStage,
  type StandingPlan,
} from "@effect-tavern/runtime/src/plan.ts"
import { Button } from "@ui-sdk/solid/button"
import { createMemo, For, Show } from "solid-js"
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

/** What stands before a stage's switch while the stage runs: a word on why nothing comes of it, or a key to what it
 *  still lacks. It never holds the switch, or the turn, back. */
type StageNotice = {
  readonly label: string
  readonly tone?: "muted" | "warn"
  readonly onAction?: () => void
}
export type StageNotices = { readonly [K in PipelineStage]?: StageNotice | undefined }

const Notice = (props: StageNotice & { stage: string }) => (
  <Show
    when={!!props.onAction}
    fallback={
      <span class="policy-notice" data-tone={props.tone}>
        {props.label}
      </span>
    }
  >
    <Button
      class="policy-notice"
      data-tone={props.tone}
      aria-label={`${props.stage} · ${props.label}`}
      onClick={() => props.onAction?.()}
    >
      {props.label}
    </Button>
  </Show>
)

/** The flow heading's way back, there only while the layer being edited declares a stage of its own. */
export const PolicyReset = (props: { policy: PipelinePolicy | null | undefined; onReset: () => void }) => (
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
  /** Whose declaration `policy` is: the card's own, or one story's, over the card and its active knots (`baseline`). */
  scope: "card" | "story"
  policy: PipelinePolicy | null | undefined
  baseline?: PipelinePolicy
  plan?: StandingPlan
  notices?: StageNotices
  onPick: (next: PipelinePolicy) => void
}) => {
  const layers = () => {
    const own = props.policy ?? undefined
    return props.scope === "card" ? { card: own } : { card: props.baseline, story: own }
  }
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
    // dream is one of the offstage calls: with those closed it keeps what it is set to, and waits
    const held = () => stage === "dream" && !policy().stages.offstage
    const notice = () => (on() && !held() && from() !== "unmet" ? props.notices?.[stage] : undefined)
    const quiet = () => held() || from() === "unmet" || from() === "unasked" || notice()?.tone === "muted"
    return (
      <li class="policy-stage" data-from={from()} data-quiet={quiet() ? "" : undefined}>
        <span
          class={["policy-stage-label", at() ? "text-warn" : quiet() ? "text-ink-3" : on() ? "text-ink" : "text-ink-2"]}
        >
          {t(`policy.${stage}`)}
        </span>
        <Show when={notice()?.label}>
          {(said) => <Notice label={said()} tone={notice()?.tone} onAction={notice()?.onAction} stage={label()} />}
        </Show>
        <Switch
          label={label()}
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
