// A stage policy (runtime plan.ts `PipelinePolicy`) as one row per stage: left to the layer below (absent), closed
// (false) or forced on (true). The story's policy in its writing page and the card's pipeline in the workshop are the
// same rows over a different layer below: the card's (and the default) for a story, the default for a card. Dream needs
// an open offstage (plan.ts `resolvePlan`), so a closed offstage shows it closed and holds it there.
import { PIPELINE_STAGES, type PipelinePolicy, type PipelineStage } from "@effect-tavern/runtime/src/plan.ts"
import { For } from "solid-js"
import { Segment } from "./controls.tsx"
import { t } from "./i18n.ts"

type Mode = "follow" | "off" | "on"
const modeOf = (v: boolean | undefined): Mode => (v === undefined ? "follow" : v ? "on" : "off")
const valueOf = (m: Mode): boolean | undefined => (m === "follow" ? undefined : m === "on")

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
  /** What each stage is where this layer says nothing. */
  under: Required<PipelinePolicy>
  onPick: (stage: PipelineStage, value: boolean | undefined) => void
  class?: string
}) => {
  const word = (on: boolean) => t(on ? "policy.on" : "policy.off")
  const offstageClosed = () => !(props.policy?.offstage ?? props.under.offstage)
  return (
    <ul class={["flex flex-col gap-2 p-0 list-none", props.class]} aria-label={props.label}>
      <For each={PIPELINE_STAGES}>
        {(stage) => {
          const held = () => stage === "dream" && offstageClosed()
          return (
            <li class="flex items-center justify-between gap-3 min-w-0">
              <span class="text-footnote text-ink-2 truncate">{t(`policy.${stage}`)}</span>
              <Segment
                small
                label={`${props.label} · ${t(`policy.${stage}`)}`}
                value={held() ? "off" : modeOf(props.policy?.[stage])}
                options={[
                  {
                    value: "follow",
                    label: props.follow,
                    tip: held() ? t("policy.closedByOffstage") : word(props.under[stage]),
                    disabled: held(),
                  },
                  {
                    value: "off",
                    label: t("policy.off"),
                    ...(held() && { tip: t("policy.closedByOffstage") }),
                    disabled: held(),
                  },
                  {
                    value: "on",
                    label: t("policy.on"),
                    ...(held() && { tip: t("policy.closedByOffstage") }),
                    disabled: held(),
                  },
                ]}
                onPick={(m) => props.onPick(stage, valueOf(m))}
              />
            </li>
          )
        }}
      </For>
    </ul>
  )
}
