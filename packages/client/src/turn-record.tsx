// A turn's Record: the pill under its prose and the sheet it opens on the turn's ledger (record.ts `record`), or, while
// the run in flight settles that turn, the stage at work with its quiet skip.
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { Button } from "@ui-sdk/solid/button"
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js"
import { AsyncView } from "./async-view.tsx"
import { read } from "./bridge.ts"
import { storyCard } from "./card-view.ts"
import { compiledOf } from "./card-state.ts"
import { type DialogHandle, dialogHandle } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Record } from "./icons.tsx"
import { Reading } from "./readings.tsx"
import { heading, marked, record, whens } from "./record.ts"
import { Sheet } from "./sheet.tsx"
import { turn } from "./turn.ts"
import { isSettlingNode, log, stage } from "./turn-state.ts"
import { TurnStatus } from "./turn-status.tsx"
import { fetchDetail } from "./wire.ts"

/** A turn's readings: what it changed and produced (src/record.ts). */
const RecordBody = (props: { node: Node }) => {
  const detail = createMemo(() => fetchDetail(props.node.id))
  const view = () => storyCard.current
  // equal by content: the projection is fresh each run (the log or the card view changed), and an unchanged Record
  // must not re-run its rows ([UNSTABLE_MEMO_OUTPUT] under the diagnostics when the card view is read again)
  const els = createMemo(
    () => {
      const v = view()
      return v ? record(compiledOf(v.state), detail(), whens(v)) : []
    },
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  )
  return (
    <div class="record" data-selectable>
      {/* by index: the memo yields fresh, equal elements whenever the log changes; rows update in place */}
      <For each={els()} keyed={false}>
        {(el) => <Reading el={el()} />}
      </For>
    </div>
  )
}

const TurnRecord = (props: { node: Node }) => (
  <AsyncView>
    <RecordBody node={props.node} />
  </AsyncView>
)

/** The Record pill under a turn and the sheet it opens: the turn's ledger (record.ts `record`), by the card's heading or
 *  the turn's number. While the turn in flight records this node, the pill pulses with three dots and offers a quiet
 *  skip (the record alone is cut, the turn goes on); an empty settled ledger has nothing to open (`marked`). The turn's
 *  own actions sit in the row beside it (`Demand`, `Rewrite`). */
const RecordModal = (props: { node: Node; n: number; onReady: (dlg: DialogHandle) => void }) => {
  const all = read(log)
  const view = () => storyCard.current
  const dlg = dialogHandle()
  onSettled(() => {
    props.onReady(dlg)
    void dlg.open()
  })
  return (
    <Sheet controller={dlg} heading={heading(view()?.heading, props.node, all()) ?? t("common.turnN", { n: props.n })}>
      <TurnRecord node={props.node} />
    </Sheet>
  )
}

const RecordPill = (props: { node: Node; n: number }) => {
  const [mounted, setMounted] = createSignal(false)
  let dlg: DialogHandle | undefined
  const open = () => {
    if (!mounted()) setMounted(true)
    else void dlg?.open()
  }
  return (
    <>
      <button type="button" class="icon" aria-label={t("common.record")} data-tip="" onClick={open}>
        <Record aria-hidden="true" />
      </button>
      <Show when={mounted()}>
        <RecordModal node={props.node} n={props.n} onReady={(handle) => (dlg = handle)} />
      </Show>
    </>
  )
}

export const RecordSheet = (props: { node: Node; n: number }) => {
  const activeStage = (): "polish" | "record" => {
    const s = stage()
    return s === "polish" || s === "record" ? s : "record"
  }
  return (
    <Switch>
      <Match when={isSettlingNode(props.node.id)}>
        <TurnStatus kind={activeStage()} variant="pill" />
        <Button class="btn ghost sm" onClick={() => turn.skipStage(props.node.id, activeStage())}>
          {activeStage() === "polish" ? t("readings.skipPolish") : t("readings.skipRecord")}
        </Button>
      </Match>
      <Match when={marked(props.node)}>
        <RecordPill node={props.node} n={props.n} />
      </Match>
    </Switch>
  )
}
