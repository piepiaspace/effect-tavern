// A turn's reply (#352): the work under one line, then the answer, then what the work left behind (a change with its
// undo, a draft to open) and any question it is waiting on. The line is the run's status while it runs (the orb, what
// the model is doing and to what) and its summary once it has ended; opened, it is the trace (chat-trace.tsx).
import type { ChatLiveToolCall, ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { now, type Now } from "./chat-activity.ts"
import { turnParts, type Passage } from "./chat-segments.ts"
import type { Ask } from "./chat-state.ts"
import { ApprovalCard, DraftCard, ReceiptCard } from "./chat-surfaces.tsx"
import { NowLine, ThinkRow, ToolRow, took, useNames } from "./chat-trace.tsx"
import { t } from "./i18n.ts"
import { Caret } from "./icons.tsx"
import { Prose } from "./prose.tsx"

export const ChatWaiting = () => <NowLine now={{ at: "asking" }} />

/** What the work left for the player: each change once (its undo call names the same receipt), each draft. */
const Artifacts = (props: { calls: readonly ChatLiveToolCall[] }) => {
  const kept = createMemo(
    () => {
      const receipts = new Set<string>()
      return props.calls.filter((c) => {
        if (c.draftId) return true
        if (!c.receiptId || receipts.has(c.receiptId)) return false
        receipts.add(c.receiptId)
        return true
      })
    },
    { equals: (a, b) => a.length === b.length && a.every((c, i) => c === b[i]) },
  )
  return (
    <For each={kept()} keyed={(c) => c.toolCallId}>
      {(call) => (
        <>
          <Show when={call().receiptId} keyed>
            {(id) => <ReceiptCard id={id} call={call()} />}
          </Show>
          <Show when={call().draftId} keyed>
            {(id) => <DraftCard id={id} call={call()} />}
          </Show>
        </>
      )}
    </For>
  )
}
export const ChatArtifacts = (props: { turn: ChatLiveTurn }) => <Artifacts calls={turnParts(props.turn.steps).calls} />

const sameNow = (a: Now | undefined, b: Now | undefined) =>
  a === b ||
  (!!a &&
    !!b &&
    a.at === b.at &&
    ("line" in a ? a.line : undefined)?.verb === ("line" in b ? b.line : undefined)?.verb &&
    ("line" in a ? a.line : undefined)?.object === ("line" in b ? b.line : undefined)?.object &&
    ("more" in a ? a.more : 0) === ("more" in b ? b.more : 0))

const Work = (props: {
  work: readonly Passage[]
  calls: readonly ChatLiveToolCall[]
  conv: StoryId
  live: boolean
  held: ReadonlySet<string>
  ms: number | undefined
  onExpand?: () => void
}) => {
  const names = useNames()
  const status = createMemo(
    () =>
      props.live
        ? now(
            props.work.filter((p) => p.type !== "aside"),
            names,
            props.held,
          )
        : undefined,
    { equals: sameNow },
  )
  const summary = () => {
    const failed = props.calls.filter((c) => c.status === "failed").length
    return [
      props.calls.length ? t("chain.steps", { n: props.calls.length }) : t("chain.thought"),
      took(props.ms),
      failed ? t("trace.failed", { n: failed }) : undefined,
    ]
      .filter(Boolean)
      .join(" · ")
  }
  return (
    <Collapsible
      class="chat-chain"
      onOpenChange={(open) => {
        if (open) props.onExpand?.()
      }}
    >
      <CollapsibleTrigger class="head">
        <Show when={status()} fallback={<span class="summary">{summary()}</span>}>
          {(s) => <NowLine now={s()} />}
        </Show>
        <Caret class="caret" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsiblePanel class="kids">
        <For each={props.work} keyed={false}>
          {(part) => (
            <Switch>
              <Match when={part().type === "tool-call" && (part() as Extract<Passage, { type: "tool-call" }>).call}>
                {(call) => (
                  <ToolRow
                    call={call()}
                    conv={props.conv}
                    names={names}
                    held={props.held.has(call().toolCallId)}
                    onExpand={props.onExpand}
                  />
                )}
              </Match>
              <Match when={part().type === "reasoning" && (part() as Extract<Passage, { type: "reasoning" }>).text}>
                {(text) => <ThinkRow text={text()} onExpand={props.onExpand} />}
              </Match>
              <Match when={part().type === "aside" && (part() as Extract<Passage, { type: "aside" }>).text}>
                {(text) => (
                  <div class="chat-aside" data-selectable>
                    <Prose text={text()} />
                  </div>
                )}
              </Match>
            </Switch>
          )}
        </For>
      </CollapsiblePanel>
    </Collapsible>
  )
}

export const ThoughtChain = (props: {
  turn: ChatLiveTurn
  conv: StoryId
  live: boolean
  asks: readonly Ask[]
  onExpand?: () => void
}) => {
  const parts = createMemo(() => turnParts(props.turn.steps))
  const live = () => props.live && props.turn.status === "pending"
  const asks = () => (live() ? props.asks : [])
  const held = createMemo(() => new Set(asks().map((a) => a.question.toolCallId)), {
    equals: (a, b) => a.size === b.size && [...a].every((id) => b.has(id)),
  })
  const working = () => live() && parts().answer === undefined
  return (
    <>
      <Show
        when={parts().work.length}
        fallback={
          <Show when={working()}>
            <NowLine
              now={asks().length ? { at: "gated", line: { orb: "listening", verb: "trace.tool" } } : { at: "asking" }}
            />
          </Show>
        }
      >
        <Work
          work={parts().work}
          calls={parts().calls}
          conv={props.conv}
          live={working()}
          held={held()}
          ms={live() ? undefined : props.turn.stats?.ms}
          onExpand={props.onExpand}
        />
      </Show>
      <Show when={parts().answer}>
        {(text) => (
          <Show when={live()} fallback={<Prose text={text()} />}>
            <Prose text={text()} open />
          </Show>
        )}
      </Show>
      <Artifacts calls={parts().calls} />
      <For each={asks()} keyed={(a) => a.ask}>
        {(a) => <ApprovalCard ask={a()} call={parts().calls.find((c) => c.toolCallId === a().question.toolCallId)} />}
      </For>
    </>
  )
}
