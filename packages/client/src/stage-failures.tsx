// A failure as the reader shows it (in words, or the way to the setting that fixes it), and a turn's failed stages,
// each with its retry and its skip; a turn whose prose failed or stopped before any came narrates again in place.
import { connectionCodes } from "@effect-tavern/provider/src/fault.ts"
import type { Failure, TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { For, Match, Show, Switch } from "solid-js"
import { read } from "./bridge.ts"
import { failureText } from "./failure.ts"
import { t } from "./i18n.ts"
import { Warning } from "./icons.tsx"
import { childrenByParent } from "./reading-line.ts"
import { openSettings, type Section } from "./settings-navigation.ts"
import { turn } from "./turn.ts"
import { isSettlingNode, stageNames, working } from "./turn-state.ts"
import { analyze } from "./chat-pages.ts"
import { stories } from "./library.ts"
import { notify } from "./toast.ts"
import { registry } from "./atom.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"

/** The button into the Settings section a failure's next step is in. */
const Go = (props: { to: Section }) => (
  <button type="button" class="go" onClick={() => openSettings(props.to)}>
    {t(props.to === "routing" ? "app.goDefaultModel" : "app.goProviders")}
  </button>
)
/** "Analyze in free chat" (#352): the failed node's evidence frozen into a conversation bound to it, opened beside. */
export const Analyze = (props: { node: NodeId }) => (
  <button
    type="button"
    class="btn sm ghost"
    onClick={() => {
      const story = registry.get(stories)?.current
      if (story != null) void analyze(story, props.node).catch(() => notify.error(t("chat.incidentFailed")))
    }}
  >
    {t("chat.incident")}
  </button>
)
export const Failed = (props: { error: Failure }) => (
  <Switch
    fallback={
      <span class="failure-raw" data-selectable>
        {failureText(props.error)}
      </span>
    }
  >
    <Match when={props.error.code === "no-model"}>
      <Go to="routing" />
    </Match>
    <Match when={props.error.code !== undefined && Object.hasOwn(connectionCodes, props.error.code)}>
      <Go to="providers" />
    </Match>
  </Switch>
)

export const StageFailure = (props: { code: string | undefined }) => (
  <Show
    when={props.code === "upstream"}
    fallback={<Failed error={{ code: props.code ?? "internal", message: t("app.stageInternalFailure") }} />}
  >
    {t("app.stageUpstreamFailure")}
  </Show>
)

const postStages = ["polish", "record", "theater", "passage"] as const
const stageLabel = (stage: (typeof postStages)[number]) =>
  t(stage === "theater" ? "readings.aside" : stage === "passage" ? "readings.passage" : stageNames[stage])

/** Its prose failed, or was stopped before any came: it narrates again in place while nothing follows it. */
export const narratesAgain = (n: Node) => n.proseStatus === "failed" || (n.proseStatus === "stopped" && !n.prose)

export const Settlement = (props: { node: Node }) => {
  const busy = read(working)
  const byParent = read(childrenByParent)
  return (
    <Show when={!isSettlingNode(props.node.id)}>
      <Show when={narratesAgain(props.node)}>
        <aside class="settlement">
          <Warning aria-hidden="true" />
          <div class="body">
            <p>{t(stageNames.narrate)}</p>
            <p class="detail">
              <Show when={props.node.proseStatus === "failed"} fallback={t("app.stopped")}>
                <StageFailure code={props.node.stages?.narrate?.code} />
              </Show>
            </p>
          </div>
          <div class="btns">
            <Show when={props.node.proseStatus === "failed"}>
              <Analyze node={props.node.id} />
            </Show>
            <Show when={!byParent().get(props.node.id)?.length}>
              <button
                type="button"
                class="btn sm"
                disabled={busy()}
                aria-label={t("readings.retryStage", { stage: t(stageNames.narrate) })}
                onClick={() => void turn.retry(props.node.id).catch(() => undefined)}
              >
                {t("common.retry")}
              </button>
            </Show>
          </div>
        </aside>
      </Show>
      <For each={postStages}>
        {(stage) => (
          <Show
            when={
              props.node.stages?.[stage]?.status === "failed" &&
              (stage !== "passage" || !byParent().get(props.node.id)?.length)
            }
          >
            <aside class="settlement">
              <Warning aria-hidden="true" />
              <div class="body">
                <p>{stageLabel(stage)}</p>
                <p class="detail">
                  <StageFailure code={props.node.stages?.[stage]?.code} />
                </p>
              </div>
              <div class="btns">
                <Analyze node={props.node.id} />
                <button
                  type="button"
                  class="btn sm"
                  disabled={busy()}
                  aria-label={t("readings.retryStage", { stage: stageLabel(stage) })}
                  onClick={() => turn.runStage(props.node.id, stage)}
                >
                  {t("common.retry")}
                </button>
                <button
                  type="button"
                  class="btn sm"
                  disabled={busy()}
                  aria-label={t("readings.skipStage", { stage: stageLabel(stage) })}
                  onClick={() => turn.skipStage(props.node.id, stage)}
                >
                  {t("readings.skip")}
                </button>
              </div>
            </aside>
          </Show>
        )}
      </For>
    </Show>
  )
}
