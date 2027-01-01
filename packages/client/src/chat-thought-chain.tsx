// A turn's reply (#352), in the order it was made: what the model said is prose, and each passage of work between
// two things said is a group of its own, folded to a label: a lone call is its own row, several calls a line that
// names them, reasoning alone a quiet line. The group where the run stands says what it is doing and shows its newest
// steps; what a group left behind (a change with its undo, a draft to open) stands under it, and a question the run is
// waiting on closes the turn.
import type { ChatLiveToolCall, ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { chatText } from "./attachment-wire.ts"
import { groupTraceParts, now, type Now } from "./chat-activity.ts"
import {
  segmentTurnParts,
  segmentTurnPartsIncremental,
  type Chain,
  type Segment,
  type SegmentMemo,
  type UserInputSegment,
} from "./chat-segments.ts"
import { supersededDrafts } from "./chat-index.ts"
import type { Ask } from "./chat-state.ts"
import { useRunClock } from "./run-clock.ts"
import { Decided, DraftCard, ReceiptCard } from "./chat-surfaces.tsx"
import {
  amiss,
  BatchRow,
  Body,
  Digest,
  NowLine,
  RowFace,
  ThinkRow,
  Ticker,
  ToolIcon,
  ToolRow,
  took,
  useNames,
} from "./chat-trace.tsx"
import { externalMedia } from "./external-mcp.ts"
import { ExternalMedia } from "./external-media.tsx"
import { t } from "./i18n.ts"
import { Caret, Model } from "./icons.tsx"
import { Prose } from "./prose.tsx"
import { Said } from "./said.tsx"

export const ChatWaiting = () => <NowLine now={{ at: "asking" }} />

const callsOf = (segments: readonly Segment[]): ChatLiveToolCall[] =>
  segments.flatMap((s) => (s.type === "chain" ? s.calls : []))

const outputOf = ({ output: o }: ChatLiveToolCall): readonly unknown[] =>
  !o ? [] : o.storage === "inline" ? [o.value] : [o.head, o.tail]
/** The calls that left something for the player: each change once (its undo call names the same receipt), each draft as
 *  these calls left it (one they went on to revise is a step, read in the trace), each external call that came back
 *  with pictures or sounds. */
const leaving = (calls: readonly ChatLiveToolCall[]): ChatLiveToolCall[] => {
  const receipts = new Set<string>()
  const steps = supersededDrafts(calls)
  return calls.filter((c) => {
    if (c.draftId && steps.has(c.draftId)) return false
    if (c.draftId || externalMedia(c.name, c.media, ...outputOf(c)).length) return true
    if (!c.receiptId || receipts.has(c.receiptId)) return false
    receipts.add(c.receiptId)
    return true
  })
}
/** What work left behind: a change with its undo, a draft to open, the media an external tool made. */
const Artifacts = (props: { calls: readonly ChatLiveToolCall[] }) => {
  const kept = createMemo(() => leaving(props.calls), {
    equals: (a, b) => a.length === b.length && a.every((c, i) => c === b[i]),
  })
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
          <ExternalMedia tool={call().name} media={call().media} output={outputOf(call())} />
        </>
      )}
    </For>
  )
}
export const ChatArtifacts = (props: { turn: ChatLiveTurn }) => (
  <Artifacts calls={callsOf(segmentTurnParts(props.turn.steps))} />
)

const sameNow = (a: Now | undefined, b: Now | undefined) =>
  a === b ||
  (!!a &&
    !!b &&
    a.at === b.at &&
    ("line" in a ? a.line : undefined)?.verb === ("line" in b ? b.line : undefined)?.verb &&
    ("line" in a ? a.line : undefined)?.object === ("line" in b ? b.line : undefined)?.object &&
    ("more" in a ? a.more : 0) === ("more" in b ? b.more : 0))

/** One passage of work. */
const Group = (props: {
  chain: Chain
  conv: StoryId
  /** The run stands here: the label is what it is doing. */
  live: boolean
  held: ReadonlySet<string>
  /** How long the run has worked, while it stands here. */
  ms?: number
  onExpand?: () => void
}) => {
  const names = useNames()
  const status = createMemo(() => (props.live ? now(props.chain.parts, names, props.held) : undefined), {
    equals: sameNow,
  })
  const shape = createMemo(() =>
    props.chain.calls.length === 0 ? "thought" : props.chain.parts.length === 1 ? "one" : "many",
  )
  const [seen, setSeen] = createSignal(false)
  const one = () => (shape() === "one" ? props.chain.calls[0] : undefined)
  const entries = createMemo(() => groupTraceParts(props.chain.parts))
  const thought = () =>
    props.chain.parts
      .map((p) => (p.type === "reasoning" ? p.text.trim() : ""))
      .filter(Boolean)
      .join("\n\n")
  const thinking = () =>
    took(props.chain.parts.reduce((ms, p) => ms + (p.type === "reasoning" ? (p.ms ?? 0) : 0), 0) || undefined)
  const failed = () => props.chain.calls.filter((c) => c.status === "failed").length
  const spent = () => took(props.chain.calls.reduce((ms, c) => ms + (c.ms ?? 0), 0) || undefined)
  // One fold whatever the passage grows into (a thought, then a call, then several): what the reader opened stays open.
  return (
    <Collapsible
      class={["chat-chain", { "chat-tool": !!one() }]}
      data-kind={shape()}
      data-status={one()?.status}
      data-amiss={one() && amiss(one()!, names)}
      onOpenChange={(open) => {
        if (!open) return
        setSeen(true)
        props.onExpand?.()
      }}
    >
      <CollapsibleTrigger class="head">
        <Show
          when={status()}
          fallback={
            <Switch>
              <Match when={one()}>
                {(call) => <RowFace call={call()} names={names} held={props.held.has(call().toolCallId)} />}
              </Match>
              <Match when={shape() === "thought"}>
                <Model class="lead" aria-hidden="true" />
                <span class="summary">
                  {thinking() ? t("chain.thoughtFor", { time: thinking()! }) : t("chain.thought")}
                </span>
              </Match>
              <Match when={shape() === "many"}>
                <span class="lead">
                  <ToolIcon name={props.chain.calls[0].name} />
                </span>
                <Digest calls={props.chain.calls} names={names} />
                <Show when={failed()}>{(n) => <span class="state">{t("trace.failed", { n: n() })}</span>}</Show>
                <Show when={spent()}>{(time) => <span class="took">{time()}</span>}</Show>
              </Match>
            </Switch>
          }
        >
          {(s) => <NowLine now={s()} ms={props.ms} />}
        </Show>
        <Caret class="caret" aria-hidden="true" />
      </CollapsibleTrigger>
      <Show when={props.live}>
        <Switch>
          <Match when={shape() === "thought"}>
            <div class="tail" aria-hidden="true">
              <div>{thought()}</div>
            </div>
          </Match>
          <Match when={shape() === "many"}>
            <Ticker parts={props.chain.parts} names={names} held={props.held} />
          </Match>
        </Switch>
      </Show>
      <CollapsiblePanel class={one() ? "body" : "kids"}>
        <Show when={seen()}>
          <Switch>
            <Match when={one()}>{(call) => <Body call={call()} conv={props.conv} />}</Match>
            <Match when={shape() === "thought"}>
              <div class="chat-think" data-selectable>
                <Prose text={thought()} open={props.live} />
              </div>
            </Match>
            <Match when={shape() === "many"}>
              <For each={entries()} keyed={false}>
                {(entry) => (
                  <Switch>
                    <Match
                      when={
                        entry().type === "batch" && (entry() as { name: string; calls: readonly ChatLiveToolCall[] })
                      }
                    >
                      {(batch) => (
                        <BatchRow
                          name={batch().name}
                          calls={batch().calls}
                          conv={props.conv}
                          names={names}
                          held={props.held}
                          onExpand={props.onExpand}
                        />
                      )}
                    </Match>
                    <Match when={entry().type === "tool-call" && (entry() as { call: ChatLiveToolCall }).call}>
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
                    <Match when={entry().type === "reasoning" && (entry() as { text: string; ms?: number })}>
                      {(p) => <ThinkRow text={p().text} ms={p().ms} onExpand={props.onExpand} />}
                    </Match>
                  </Switch>
                )}
              </For>
            </Match>
          </Switch>
        </Show>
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
  const segmented = createMemo<SegmentMemo>((prev) => segmentTurnPartsIncremental(props.turn.steps, prev))
  const segments = createMemo(() => segmented().segments, {
    equals: (a, b) => a === b || (a.length === b.length && a.every((s, i) => s === b[i])),
  })
  const lastIndex = createMemo(() => segments().length - 1)
  const calls = createMemo(() => callsOf(segments()), {
    equals: (a, b) => a.length === b.length && a.every((c, i) => c === b[i]),
  })
  /** What the turn left, by the call that made it: a group shows its own under itself. */
  const left = createMemo(() => new Set(leaving(calls()).map((c) => c.toolCallId)), {
    equals: (a, b) => a.size === b.size && [...a].every((id) => b.has(id)),
  })
  const live = () => props.live && props.turn.status === "pending"
  const asks = () =>
    props.live && (props.turn.status === "pending" || props.turn.status === "suspended") ? props.asks : []
  const held = createMemo(() => new Set(asks().map((a) => a.question.toolCallId)), {
    equals: (a, b) => a.size === b.size && [...a].every((id) => b.has(id)),
  })
  const clock = useRunClock(
    () => props.turn,
    () => live() && !asks().length,
  )
  return (
    <>
      <For each={segments()} keyed={false}>
        {(segment, i) => {
          const last = () => i === lastIndex()
          return (
            <Switch>
              <Match when={segment().type === "user-input" && (segment() as UserInputSegment)}>
                {(admitted) => <Said input={admitted().input} canCopy load={chatText} />}
              </Match>
              <Match when={segment().type === "text" && (segment() as { text: string }).text}>
                {(text) => (
                  <Show when={live() && last()} fallback={<Prose text={text()} />}>
                    <Prose text={text()} open />
                  </Show>
                )}
              </Match>
              <Match when={segment().type === "chain" && (segment() as Chain)}>
                {(chain) => (
                  <>
                    <Group
                      chain={chain()}
                      conv={props.conv}
                      live={live() && last()}
                      held={held()}
                      ms={live() && last() ? clock() : undefined}
                      onExpand={props.onExpand}
                    />
                    <Decided calls={chain().calls} />
                    <Artifacts calls={chain().calls.filter((c) => left().has(c.toolCallId))} />
                  </>
                )}
              </Match>
            </Switch>
          )
        }}
      </For>
      <Show when={live() && !segments().length}>
        <NowLine
          now={asks().length ? { at: "gated", line: { orb: "listening", verb: "trace.askUser" } } : { at: "asking" }}
          ms={clock()}
        />
      </Show>
    </>
  )
}
