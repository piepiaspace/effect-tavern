import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { closable } from "./back.ts"
import { SourceEditor } from "./prose-editor.tsx"
import { Said } from "./said.tsx"
import { page } from "./tab-state.ts"
import { analyzeChat, focusComposer, openCalls } from "./chat-pages.ts"
import { registry } from "./atom.ts"
import { reviseLine } from "./chat-lines.ts"
import { held, isRevisingLine, running, run, type Ask } from "./chat-state.ts"
import { ThoughtChain } from "./chat-thought-chain.tsx"
import { ChatFault, statusText } from "./chat-fault.tsx"
import { ask } from "./controls.tsx"
import { identify } from "@effect-tavern/provider/src/names.ts"
import { nameTable } from "./library.ts"
import { chatText } from "./attachment-wire.ts"
import { read } from "./bridge.ts"
import { Popover, PopoverClose, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { gutter } from "./viewport.ts"
import { Compare } from "./chat-compare.tsx"
import { replyText, summaryRows } from "./chat-view.ts"
import { useNames } from "./chat-trace.tsx"
import { copyText } from "./host.ts"
import { Compare as CompareIcon, Copy, Edit, Next, Prev, Probe, Restore, Trash } from "./icons.tsx"

import { notify } from "./toast.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

type Turn = ChatTurn | ChatLiveTurn

/** The reply rewritten in place, in the Markdown it was written in; the system's back lets it go, as Escape does. */
const Supply = (props: { text: string; onDone: (text?: string) => void }) => {
  onSettled(() => closable({ steps: () => (page() === "chat" ? 1 : 0), close: () => props.onDone() }))
  return <SourceEditor text={props.text} label={t("chat.supply")} onDone={props.onDone} />
}

/** What the turn's run came to: its time, its tools, its tokens, its model. */
const Snapshot = (props: { turn: Turn }) => {
  const names = useNames()
  const rows = createMemo(() => summaryRows(props.turn, names), {
    equals: (a, b) => a.length === b.length && a.every((r, i) => r.value === b[i].value),
  })
  return (
    <div data-selectable>
      <dl class="snap">
        <For each={rows()}>
          {(row) => (
            <div>
              <dt>{t(row.label)}</dt>
              <dd>{row.value}</dd>
            </div>
          )}
        </For>
      </dl>
    </div>
  )
}

export const TurnView = (props: {
  comparing: boolean
  toggleCompare: () => void
  onExpand: () => void
  follow: () => void
  turn: Turn
  conv: StoryId
  /** The conversation is Agent's (its mode is fixed when it opens): its turns are retried and copied, no more. */
  agent: boolean
  /** Failed turns may open an analysis chat (false when this conversation is already an analysis). */
  canAnalyze: boolean
  /** The turn's versions (the siblings under its parent, itself among them), oldest first. */
  versions: readonly ChatTurn[]
  /** The run in flight is this turn's. */
  live: boolean
  /** A run is going on in the conversation (keys that start one wait). */
  busy: boolean
  asks: readonly Ask[]
}) => {
  const [supplying, setSupplying] = createSignal(false)
  const names = read(nameTable)
  const comparing = () => props.comparing && props.versions.length > 1
  const id = () => props.turn.id
  const index = () => props.versions.findIndex((v) => v.id === id())
  const go = (i: number) => {
    const to = props.versions[i]
    if (to) void run({ kind: "checkout", node: to.id })
  }
  const analyze = () => void analyzeChat(props.conv, id()).catch(() => notify.error(t("chat.incidentFailed")))
  return (
    <section class="chat-turn" id={`chat-node-${id()}`} data-node-id={id()} data-status={props.turn.status}>
      <Said
        input={props.turn.input}
        canCopy
        revising={isRevisingLine(id()) ? "text" : undefined}
        load={chatText}
        onRevise={
          props.busy
            ? undefined
            : () => {
                reviseLine(props.conv, props.turn)
                requestAnimationFrame(focusComposer)
              }
        }
      />
      <Show when={!comparing() && !supplying()}>
        <ThoughtChain
          turn={props.turn}
          conv={props.conv}
          live={props.live}
          asks={props.asks}
          onExpand={props.onExpand}
        />
      </Show>
      <Show when={supplying()}>
        <Supply
          text={replyText(props.turn)}
          onDone={(text) => {
            setSupplying(false)
            if (text !== undefined) void run({ kind: "supply", node: id(), text })
          }}
        />
      </Show>
      <Show when={!comparing() && statusText(props.turn)}>
        <div class="chat-fault" data-selectable role={props.turn.status === "failed" ? "alert" : undefined}>
          <Show when={props.turn.status === "failed" && props.turn.fault} fallback={statusText(props.turn)}>
            {(fault) => (
              // an analysis that fails itself is not analyzed in its turn
              <ChatFault fault={fault()} onAnalyze={props.canAnalyze ? analyze : undefined} />
            )}
          </Show>
        </div>
      </Show>
      <Show when={props.turn.status !== "pending"}>
        <div class="actions">
          <Show when={props.versions.length > 1}>
            <span class="siblings">
              <button
                type="button"
                class="icon"
                aria-label={t("app.prevVersion")}
                disabled={props.busy || index() <= 0}
                onClick={() => go(index() - 1)}
              >
                <Prev />
              </button>
              <span class="count">
                {index() + 1}/{props.versions.length}
              </span>
              <button
                type="button"
                class="icon"
                aria-label={t("app.nextVersion")}
                disabled={props.busy || index() >= props.versions.length - 1}
                onClick={() => go(index() + 1)}
              >
                <Next />
              </button>
              <Tip
                class="icon"
                label={t("chat.compare")}
                aria-expanded={comparing() ? "true" : "false"}
                disabled={supplying()}
                onClick={() => props.toggleCompare()}
              >
                <CompareIcon />
              </Tip>
            </span>
          </Show>
          <Show
            when={props.turn.run}
            fallback={
              <span class="run-line">{t(props.turn.status === "supplied" ? "chat.supplied" : "chat.notRecorded")}</span>
            }
          >
            {(r) => (
              <Popover>
                <PopoverTrigger class="run-line" aria-label={t("chat.snapshot")}>
                  {identify(names().names, r().model).displayName}
                </PopoverTrigger>
                <PopoverContent
                  class="chat-snapshot"
                  side="top"
                  align="start"
                  sideOffset={8}
                  collisionPadding={gutter()}
                >
                  <PopoverTitle class="sr-only">{t("chat.snapshot")}</PopoverTitle>
                  <Snapshot turn={props.turn} />
                  <PopoverClose class="btn sm ghost steps" onClick={() => openCalls(id())}>
                    {t("chat.viewSteps")}
                  </PopoverClose>
                </PopoverContent>
              </Popover>
            )}
          </Show>
          <span class="acts">
            <Tip
              class="icon"
              label={t("chat.retry")}
              disabled={props.busy}
              onClick={() => {
                props.follow()
                void run({ kind: "retry", node: id() })
              }}
            >
              <Restore />
            </Tip>
            <Show when={!props.agent}>
              <button
                type="button"
                class="icon"
                aria-label={t("chat.supply")}
                disabled={props.busy}
                onClick={() => {
                  if (comparing()) props.toggleCompare()
                  setSupplying(true)
                }}
              >
                <Edit />
              </button>
            </Show>
            <button
              type="button"
              class="icon"
              aria-label={t("chat.copyReply")}
              onClick={() => void copyText(replyText(props.turn))}
            >
              <Copy />
            </button>
            <button
              type="button"
              class="icon"
              aria-label={t("chat.calls")}
              disabled={!props.turn.run}
              onClick={() => openCalls(id())}
            >
              <Probe />
            </button>
            {/* What an agent turn's calls did stands, so it is retried and copied: a reply written by hand and a turn
                dropped are the playground's. */}
            <Show when={!props.agent}>
              <Tip
                label={t("chat.drop")}
                class="icon"
                disabled={props.busy}
                onClick={() => {
                  const node = id()
                  const conversation = props.conv
                  ask(t("chat.dropAsk"), () => {
                    if (registry.get(held)?.id === conversation && !registry.get(running))
                      void run({ kind: "drop", node })
                  })
                }}
              >
                <Trash />
              </Tip>
            </Show>
          </span>
        </div>
      </Show>
      <Show when={comparing()}>
        <Compare versions={props.versions} current={id()} busy={props.busy} onPick={(i) => go(i)} />
      </Show>
    </section>
  )
}
