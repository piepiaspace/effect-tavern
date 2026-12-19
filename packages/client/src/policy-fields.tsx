// A stage policy (runtime plan.ts `PipelinePolicy`) as one row per stage: left to the layer below (absent), closed
// (false) or forced on (true). The story's policy in its writing page and the card's pipeline in the workshop are the
// same rows over a different layer below. Each row shows the plan its picks resolve to, as it was resolved (plan.ts
// `StandingPlan`; the client derives nothing): following, the option names what decides the stage and whether it
// runs; a pick that cannot take (a stage with nothing to work on, two knots at odds) reads muted.
import {
  PIPELINE_STAGES,
  type PipelinePolicy,
  type PipelineStage,
  type PlanSource,
  type StandingPlan,
} from "@effect-tavern/runtime/src/plan.ts"
import { For, Show } from "solid-js"
import { Segment } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"

type Mode = "follow" | "off" | "on"
const modeOf = (v: boolean | undefined): Mode => (v === undefined ? "follow" : v ? "on" : "off")
const valueOf = (m: Mode): boolean | undefined => (m === "follow" ? undefined : m === "on")
/** Who decided a stage, in the row's words; `unasked` is the default leaving it off. */
const SOURCE: Record<PlanSource, Key> = {
  default: "policy.default",
  card: "policy.card",
  knot: "policy.knot",
  command: "policy.command",
  story: "policy.story",
  unmet: "policy.unmet",
  unasked: "policy.default",
}

const POLICY_GROUPS: readonly { readonly label: Key; readonly stages: readonly PipelineStage[] }[] = [
  { label: "policy.prose", stages: ["narrate", "lookup", "polish"] },
  { label: "policy.afterTurn", stages: ["record", "theater"] },
  { label: "policy.background", stages: ["offstage", "dream"] },
]

/** `policy` with `stage` set to `value` (undefined: left to the layer below); none when it declares nothing. */
export const policyWith = (
  policy: PipelinePolicy | null | undefined,
  stage: PipelineStage,
  value: boolean | undefined,
): PipelinePolicy | undefined => {
  const next: { -readonly [K in PipelineStage]?: boolean } = { ...policy }
  if (value === undefined) delete next[stage]
  else next[stage] = value
  return PIPELINE_STAGES.some((s) => next[s] !== undefined) ? next : undefined
}

export const PolicyRows = (props: {
  /** The rows' name: each stage's control is named under it. */
  label: string
  /** What leaving a stage to the layer below is called here: the card, or the default. */
  follow: string
  policy: PipelinePolicy | null | undefined
  /** The plan these picks resolve to, with every layer under them: what each row shows. */
  plan: StandingPlan | undefined
  onPick: (stage: PipelineStage, value: boolean | undefined) => void
  /** Grouped 1 + 3×2 grid for wide containers (writing page), or flat single-column stack. */
  layout?: "stack" | "grid"
  class?: string
}) => {
  const word = (on: boolean) => t(on ? "policy.on" : "policy.off")
  const resolved = () => (props.plan && "stages" in props.plan ? props.plan : undefined)
  const conflict = () => (props.plan && "conflict" in props.plan ? props.plan.conflict : undefined)
  const renderStage = (stage: PipelineStage, lead?: boolean) => {
    const declared = () => props.policy?.[stage] !== undefined
    const at = () => (conflict()?.stage === stage ? conflict() : undefined)
    const from = () => (at() ? "conflict" : resolved()?.from[stage])
    const runs = () => resolved()?.stages[stage]
    // following, the option says what decides the stage and whether it runs; picked, the pick says it
    const follows = () => {
      const by = resolved()?.from[stage]
      if (declared() || at() || by === undefined) return props.follow
      return `${t(SOURCE[by])} · ${word(runs()!)}`
    }
    const unmet = () => from() === "unmet"
    const conflicting = () => from() === "conflict"
    const tip = () => {
      const c = at()
      return c ? t("policy.conflict", { off: c.off, on: c.on }) : unmet() ? t("policy.unmet") : undefined
    }
    return (
      <li
        class={[
          "flex items-center justify-between gap-2 min-w-0 transition-opacity",
          lead && "policy-lead",
          unmet() && "opacity-40 hover:opacity-80 focus-within:opacity-80",
        ]}
        data-from={from()}
        data-runs={runs() === undefined ? undefined : String(runs())}
      >
        <span
          class={[
            "text-footnote font-medium truncate transition-colors",
            conflicting() ? "text-warn" : runs() === false ? "text-ink-2" : "text-ink",
          ]}
        >
          {t(`policy.${stage}`)}
        </span>
        <Segment
          small
          label={`${props.label} · ${t(`policy.${stage}`)}`}
          value={modeOf(props.policy?.[stage])}
          options={(["follow", "off", "on"] as const).map((value) => ({
            value,
            label: value === "follow" ? follows() : word(value === "on"),
            ...(modeOf(props.policy?.[stage]) === value && tip() && { tip: tip() }),
          }))}
          onPick={(m) => props.onPick(stage, valueOf(m))}
        />
      </li>
    )
  }
  return (
    <Show
      when={props.layout === "grid"}
      fallback={
        <ul class={["flex flex-col gap-2 p-0 list-none", props.class]} aria-label={props.label}>
          <For each={PIPELINE_STAGES}>{(stage) => renderStage(stage)}</For>
        </ul>
      }
    >
      <div class={["policy-groups flex flex-col gap-2", props.class]} role="group" aria-label={props.label}>
        <For each={POLICY_GROUPS}>
          {(group) => (
            <div class="flex flex-col gap-1.5 min-w-0">
              <span class="inline-flex self-start items-center px-1.5 py-0.5 rounded-sm bg-alpha-1 text-[11px] font-semibold leading-none text-ink-3">
                {t(group.label)}
              </span>
              <ul class="policy-grid grid gap-y-1.5 gap-x-5 p-0 m-0 list-none">
                <For each={group.stages}>
                  {(stage) => renderStage(stage, stage === "narrate" || stage === "lookup")}
                </For>
              </ul>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}
