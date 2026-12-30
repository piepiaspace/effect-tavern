// A failure as the reader shows it (in words, or the way to the setting that fixes it), and a turn's failed stages,
// each with its retry and its skip; a turn whose prose failed or stopped before any came narrates again in place.
import { connectionCodes } from "@effect-tavern/provider/src/fault.ts"
import type { Failure, TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { lacksModel, stageTask, type TaskRef, theaterTask } from "./agents.ts"
import { read } from "./bridge.ts"
import { storyCard } from "./card-view.ts"
import { failureBrief, failureText } from "./failure.ts"
import type { Call } from "./inspect.ts"
import { t } from "./i18n.ts"
import { Warning } from "./icons.tsx"
import { childrenByParent } from "./reading-line.ts"
import { openSettings } from "./settings-navigation.ts"
import { turn } from "./turn.ts"
import { isSettlingNode, log, stageNames, working } from "./turn-state.ts"
import { AnalyzeKey } from "./chat-fault.tsx"
import { analyze } from "./chat-pages.ts"
import { agents, stories } from "./library.ts"
import { notify } from "./toast.ts"
import { registry } from "./atom.ts"
import { req } from "./route.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"

/** The button into the setting a failure's next step is in: the task with no model, else the providers. */
const Go = (props: { task?: TaskRef }) => (
  <button
    type="button"
    class="go"
    onClick={() => (props.task ? openSettings("agents", props.task.agent, props.task.work) : openSettings("providers"))}
  >
    {t(props.task ? "app.chooseModel" : "app.goProviders")}
  </button>
)
/** The way to have a story's failed node looked into. `label`: its name where a turn may show several. */
export const Analyze = (props: { node: NodeId; label?: string }) => (
  <AnalyzeKey
    label={props.label}
    onClick={() => {
      const story = registry.get(stories)?.current
      if (story != null) void analyze(story, props.node).catch(() => notify.error(t("chat.incidentFailed")))
    }}
  />
)
/** `task`: whose work it was, where the failure does not say itself. */
export const Failed = (props: { error: Failure; task?: TaskRef }) => (
  <Switch
    fallback={
      <span class="failure-raw" data-selectable>
        {failureText(props.error)}
      </span>
    }
  >
    <Match when={props.error.code === "no-model"}>
      <Go
        task={
          props.error.agent && props.error.work
            ? { agent: props.error.agent, work: props.error.work }
            : (props.task ?? stageTask(props.error.phase))
        }
      />
    </Match>
    <Match when={props.error.code !== undefined && Object.hasOwn(connectionCodes, props.error.code)}>
      <Go />
    </Match>
  </Switch>
)

type Stage = Phase | "theater" | "passage"
/** Whose task a node's stage is. Theaters may each have a role of their own: of those that failed, one that still has no
 *  model. */
const taskOf = (node: Node | undefined, stage: Stage): TaskRef => {
  const card = storyCard.current
  const failed: readonly string[] = (stage === "theater" && node?.stages?.theater?.failedProducts) || []
  const tasks = (card?.layer.theaters ?? []).filter((p) => failed.includes(p.id)).map((p) => theaterTask(p, card?.id))
  return tasks.find((task) => lacksModel(agents(), task)) ?? tasks[0] ?? stageTask(stage)
}
/** Whether `call` is the stage's: a theater's calls run in record's phase and name their product, a passage narrates. */
const callOf = (stage: Stage, c: Call): boolean => {
  if (stage === "theater") return c.phase === "record" && c.product !== undefined
  if (stage === "record") return c.phase === "record" && c.product === undefined
  return c.phase === (stage === "passage" ? "narrate" : stage)
}
/** What the upstream said to the stage, off the failed call the node still traces; none once the trace is gone. */
const Upstream = (props: { node: NodeId; stage: Stage }) => {
  const [fault, setFault] = createSignal<Call["fault"]>()
  // an effect, not an async memo: a turn's own writes never wait on this read
  const node = createMemo(() => props.node)
  const stage = createMemo(() => props.stage)
  const story = createMemo(() => stories()?.current ?? null)
  createEffect(
    () => ({ node: node(), stage: stage(), story: story() }),
    (at) => {
      const ctl = new AbortController()
      void req("GET /nodes/:id/trace", { params: { id: at.node }, story: at.story, signal: ctl.signal }).then(
        (calls) => {
          const said = calls.findLast((c) => callOf(at.stage, c) && c.fault && c.via !== "decision")?.fault
          if (!ctl.signal.aborted) setFault(said)
        },
        () => {},
      )
      return () => ctl.abort()
    },
  )
  return (
    <Show when={fault()} fallback={t("app.stageUpstreamFailure")}>
      {(f) => (
        <span class="failure-brief" data-selectable>
          {failureBrief(f())}
        </span>
      )}
    </Show>
  )
}

export const StageFailure = (props: { code: string | undefined; node: NodeId; stage: Stage }) => (
  <Show
    when={props.code === "upstream"}
    fallback={
      <Failed
        error={{ code: props.code ?? "internal", message: t("app.stageInternalFailure") }}
        task={taskOf(log().nodes.get(props.node), props.stage)}
      />
    }
  >
    <Upstream node={props.node} stage={props.stage} />
  </Show>
)

/** A failed call where it is read: what refused it, and the way to have it looked into. */
export const CallFault = (props: { call: Call; node: NodeId }) => (
  <Show when={props.call.fault}>
    {(f) => (
      <div class="call-fault">
        <p data-selectable>{failureText(f())}</p>
        <Analyze node={props.node} />
      </div>
    )}
  </Show>
)

/** The stages that fail on a node whose prose stands, in the order they run. A lookup that failed left the turn to go on
 *  without it, so it is neither retried nor skipped: it is said at the head alone, before the next line. */
const settled = ["lookup", "polish", "record", "theater", "passage"] as const
const atHead: ReadonlySet<string> = new Set(["lookup", "passage"])
const stageLabel = (stage: (typeof settled)[number]) =>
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
                <StageFailure code={props.node.stages?.narrate?.code} node={props.node.id} stage="narrate" />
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
      <For each={settled}>
        {(stage) => (
          <Show
            when={
              props.node.stages?.[stage]?.status === "failed" &&
              (!atHead.has(stage) || !byParent().get(props.node.id)?.length) &&
              // a turn that looks up again as it narrates again says so once
              (stage !== "lookup" || !narratesAgain(props.node))
            }
          >
            <aside class="settlement">
              <Warning aria-hidden="true" />
              <div class="body">
                <p>{stageLabel(stage)}</p>
                <p class="detail">
                  <StageFailure code={props.node.stages?.[stage]?.code} node={props.node.id} stage={stage} />
                </p>
              </div>
              <div class="btns">
                <Analyze node={props.node.id} />
                <Show when={stage !== "lookup" && stage}>
                  {(post) => (
                    <>
                      <button
                        type="button"
                        class="btn sm"
                        disabled={busy()}
                        aria-label={t("readings.retryStage", { stage: stageLabel(stage) })}
                        onClick={() => turn.runStage(props.node.id, post())}
                      >
                        {t("common.retry")}
                      </button>
                      <button
                        type="button"
                        class="btn sm"
                        disabled={busy()}
                        aria-label={t("readings.skipStage", { stage: stageLabel(stage) })}
                        onClick={() => turn.skipStage(props.node.id, post())}
                      >
                        {t("readings.skip")}
                      </button>
                    </>
                  )}
                </Show>
              </div>
            </aside>
          </Show>
        )}
      </For>
    </Show>
  )
}
