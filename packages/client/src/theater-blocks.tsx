// A turn's 小剧场 as blocks between its prose and its row, each asked for again with one key; and which theaters a
// card's own views claim on a node, so the default chrome leaves those to them.
import { claimedNodeTheaters as runtimeClaimedTheaters } from "@effect-tavern/runtime/src/frontend/project.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { storyCard } from "./card-view.ts"
import { t } from "./i18n.ts"
import { Die } from "./icons.tsx"
import { illustrationTheaterIds } from "./illustrations.ts"
import { dismiss } from "./story-events.ts"
import { Value } from "./readings.tsx"
import { theater } from "./record.ts"
import { turn } from "./turn.ts"
import { working } from "./turn-state.ts"

const emptyConsumed: ReadonlySet<string> = new Set()

export const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id))
/** Theaters the default chrome leaves alone on a node: those claimed by an active view on that node. */
export const claimedNodeTheaters = (
  view: CardView | null | undefined,
  node: Node,
  head = false,
): ReadonlySet<string> => {
  if (!view?.views?.length) return emptyConsumed
  return runtimeClaimedTheaters(view.views, {
    head,
    theater: node.theater,
    applicableViews: node.applicableViews,
  })
}
/** A turn's 小剧场 between its prose and its row: each unconsumed theater the node has an answer for (on by default,
 *  or demanded), drawn by its value, with one key that asks for it again (the same id demanded: the runtime's
 *  `runStage` theater replaces the node's answer in place). Custom `ViewShell`s render bare in the column via `StateViews` without this `.product.theater` wrapper,
 *  while the theaters they consume are skipped here and re-rollable via `Demand`. */
export const Theater = (props: {
  values: Readonly<Record<string, unknown>>
  consumedIds?: ReadonlySet<string>
  node?: Node
}) => {
  const view = () => storyCard.current
  const busy = read(working)
  const answered = () => {
    const illustIds = illustrationTheaterIds(view()?.media)
    const skip = props.consumedIds
    // the track pick behind `media.bgm` is the player's to hear, not a block to read
    const bgmId = view()?.media?.bgm?.theater
    return theater(view()?.layer?.theaters ?? []).filter(
      (p) => !illustIds.has(p.id) && p.id !== bgmId && !skip?.has(p.id) && props.values[p.id] !== undefined,
    )
  }
  return (
    <For each={answered()} keyed={(p) => p.id}>
      {(p) => (
        <div class="product theater">
          <div class="head">
            <span class="plabel">{p().label ?? p().id}</span>
            <Show when={props.node}>
              {(n) => (
                <span class="acts">
                  <button
                    type="button"
                    class="icon"
                    aria-label={t("readings.again")}
                    data-tip={t("readings.again")}
                    disabled={busy()}
                    onClick={() => (dismiss(), turn.demand(n().id, p().id))}
                  >
                    <Die />
                  </button>
                </span>
              )}
            </Show>
          </div>
          <Value value={props.values[p().id]} schema={p().schema} />
        </div>
      )}
    </For>
  )
}
