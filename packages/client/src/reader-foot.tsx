// What the reader says under its flow, whoever draws the flow: a run's failure (its error, or the stream it lost) and the
// head turn's options, the rows of its composer theaters that fill the box. The native flow draws them in its last
// turn; a stream view, which draws the flow itself, has them just above the composer.
import type { Failure, TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { createMemo, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { storyCard } from "./card-view.ts"
import { updateComposition } from "./composition.ts"
import { t } from "./i18n.ts"
import { Close, Insert, Warning } from "./icons.tsx"
import { mediaFailures } from "./library.ts"
import { path } from "./reading-line.ts"
import { dismiss } from "./story-events.ts"
import { suggestions } from "./record.ts"
import { Analyze, Failed, Settlement } from "./stage-failures.tsx"
import { MediaFaults } from "./turn-media.tsx"
import { turn } from "./turn.ts"
import { draft, drafting, error, log, lost, stageNames } from "./turn-state.ts"

/** The head turn while its prose or a stage after it stands failed. */
const useFailedHead = () => {
  const tree = read(log)
  return () => {
    const head = tree().head
    const n = head === null ? undefined : tree().nodes.get(head)
    return n && (n.proseStatus === "failed" || Object.values(n.stages ?? {}).some((s) => s?.status === "failed"))
      ? n
      : undefined
  }
}

/** What stands failed at the head, for a stage that draws the turn itself: the turn's own failed stages with their retry
 *  once the failure is written on it, else the run's. */
export const StageFailures = () => {
  const failed = read(error)
  const gone = read(lost)
  const landed = useFailedHead()
  const line = read(path)
  const run = () => gone() || (failed() !== null && failed()?.node !== landed()?.id)
  return (
    <>
      <Show when={run()} fallback={<Show when={landed()}>{(n) => <Settlement node={n()} />}</Show>}>
        <RunFailure error={failed()} lost={gone()} />
      </Show>
      <Show when={line().at(-1)}>{(n) => <MediaFaults node={n()} n={line().length} />}</Show>
    </>
  )
}

/** A run that failed (its stage and why, dismissed by the player) or whose stream was lost (read again on retry). */
export const RunFailure = (props: {
  readonly error: (Failure & { readonly node?: Node["id"] }) | null
  readonly lost?: boolean
}) => {
  // the turn the run failed on: what "analyze in free chat" binds the conversation to
  const failedHead = useFailedHead()
  const node = () => props.error?.node ?? failedHead()?.id
  return (
    <>
      <Show when={props.error}>
        {(e) => (
          <div class="error" role="alert">
            <Warning aria-hidden="true" />
            <div class="body">
              <Show when={e().phase}>{(p) => <span class="phase">{t(stageNames[p()])}</span>}</Show>
              <span>
                <Failed error={e()} />
              </span>
            </div>
            {/* a story's first turn is node 0 */}
            <Show when={node() !== undefined}>
              <Analyze node={node()!} />
            </Show>
            <button type="button" class="icon" aria-label={t("common.dismiss")} onClick={dismiss}>
              <Close />
            </button>
          </div>
        )}
      </Show>
      <Show when={props.lost}>
        <div class="error" role="alert">
          <Warning aria-hidden="true" />
          <div class="body">
            <span>{t("app.connectionLost")}</span>
          </div>
          <button type="button" class="btn sm" onClick={() => void turn.reconnect()}>
            {t("common.retry")}
          </button>
        </div>
      </Show>
    </>
  )
}

/** The raised container of this turn's options: a row fills the composer, never sends. No head: the one raised card
 *  at the flow's end, numbered rows with the insert glyph, says what it is; the name is for the screen reader. */
export const Options = (props: { readonly items: readonly string[] }) => (
  <div class="options" role="group" aria-label={t("app.options")}>
    <For each={props.items} keyed={false}>
      {(text, i) => (
        <button class="option" onClick={() => updateComposition({ text: text() })}>
          <span class="n">{i + 1}</span>
          <span>{text()}</span>
          <Insert aria-hidden="true" />
        </button>
      )}
    </For>
  </div>
)

/** Under a stream view, above the composer: the run's failure while its ghost stands, what failed of the head's media,
 *  and the options the views at the head leave to the reader, from the moment its prose stands. */
export const StreamFoot = (props: { readonly node: Node | undefined }) => {
  const ghost = read(draft)
  const open = read(drafting)
  const failed = read(error)
  const gone = read(lost)
  const media = read(mediaFailures)
  const line = read(path)
  const options = createMemo(
    () => {
      const node = props.node
      const card = storyCard.current
      if (!node || open() || node.proseStatus === "pending") return []
      return suggestions(card?.layer, node)
    },
    { equals: (a, b) => a.length === b.length && a.every((s, i) => s === b[i]) },
  )
  const failure = () => ghost() !== null && (failed() !== null || gone())
  const unmade = () => {
    const node = props.node
    return node && media().some((f) => f.node === node.id) ? node : undefined
  }
  return (
    <Show when={failure() || unmade() || options().length > 0}>
      <div class="stream-foot">
        <Show when={failure()}>
          <RunFailure error={failed()} lost={gone()} />
        </Show>
        <Show when={unmade()}>{(node) => <MediaFaults node={node()} n={line().length} />}</Show>
        <Show when={options().length > 0}>
          <Options items={options()} />
        </Show>
      </div>
    </Show>
  )
}
