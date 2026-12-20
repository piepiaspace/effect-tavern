import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js"
import { imeController } from "./ime.ts"
import { autosize } from "./autosize.ts"
import { openCalls } from "./chat-pages.ts"
import { registry } from "./atom.ts"
import { held, running, run, type Ask } from "./chat-state.ts"
import { ThoughtChain } from "./chat-thought-chain.tsx"
import { ChatFault, statusText } from "./chat-fault.tsx"
import { ask } from "./controls.tsx"
import { identify } from "@effect-tavern/provider/src/names.ts"
import { nameTable } from "./library.ts"
import { read } from "./bridge.ts"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { gutter } from "./viewport.ts"
import { Compare } from "./chat-compare.tsx"
import { replyText, summaryRows } from "./chat-view.ts"
import { useNames } from "./chat-trace.tsx"
import { copyText } from "./host.ts"
import { Check, Close, Compare as CompareIcon, Copy, Edit, Next, Prev, Probe, Restore, Trash } from "./icons.tsx"

import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

type Turn = ChatTurn | ChatLiveTurn

/** A text box over a line or a reply, kept or let go (the story reader's `.editor`). */
const Editor = (props: { value: string; label: string; onKeep: (text: string) => void; onCancel: () => void }) => {
  const [text, setText] = createSignal(untrack(() => props.value)) // the box starts from it, then is the player's
  const submit = () => {
    const value = text()
    if (!value.trim()) return false
    props.onKeep(value)
    return true
  }
  const ime = imeController(() => untrack(submit))
  onSettled(() => ime.dispose)
  return (
    <div class="editor-wrap">
      <textarea
        class="editor"
        ref={[autosize(text), (el) => queueMicrotask(() => el.focus())]}
        value={text()}
        aria-label={props.label}
        onInput={(e) => setText(e.currentTarget.value)}
        onCompositionStart={ime.compositionStart}
        onCompositionEnd={ime.compositionEnd}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.isComposing && !ime.compositionActive()) props.onCancel()
          else ime.keyDown(e)
        }}
      />
      <div class="editkeys">
        <button type="button" class="icon" aria-label={t("common.cancel")} onClick={() => props.onCancel()}>
          <Close />
        </button>
        <button
          type="button"
          class="icon"
          aria-label={t("common.save")}
          disabled={!text().trim()}
          onClick={() => props.onKeep(text())}
        >
          <Check />
        </button>
      </div>
    </div>
  )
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
  /** The turn's versions (the siblings under its parent, itself among them), oldest first. */
  versions: readonly ChatTurn[]
  /** The run in flight is this turn's. */
  live: boolean
  /** A run is going on in the conversation (keys that start one wait). */
  busy: boolean
  asks: readonly Ask[]
}) => {
  const [editing, setEditing] = createSignal(false)
  const [supplying, setSupplying] = createSignal(false)
  const names = read(nameTable)
  const comparing = () => props.comparing && props.versions.length > 1
  const id = () => props.turn.id
  const index = () => props.versions.findIndex((v) => v.id === id())
  const go = (i: number) => {
    const to = props.versions[i]
    if (to) void run({ kind: "checkout", node: to.id })
  }
  return (
    <section class="chat-turn" id={`chat-node-${id()}`} data-node-id={id()} data-status={props.turn.status}>
      <div class="spoke">
        <Show
          when={!editing()}
          fallback={
            <Editor
              value={props.turn.input.text}
              label={t("chat.editLine")}
              onCancel={() => setEditing(false)}
              onKeep={(text) => {
                setEditing(false)
                props.follow()
                void run({ kind: "edit", node: id(), input: { ...props.turn.input, text } })
              }}
            />
          }
        >
          <div class="said" data-selectable>
            {props.turn.input.text}
            <Show when={props.turn.input.note}>
              {(note) => (
                <div class="chat-note">
                  <span>{t("composer.noteTag")}</span>
                  {note()}
                </div>
              )}
            </Show>
          </div>
          <span class="acts">
            <button
              type="button"
              class="icon"
              aria-label={t("chat.editLine")}
              disabled={props.busy}
              onClick={() => setEditing(true)}
            >
              <Edit />
            </button>
            <button
              type="button"
              class="icon"
              aria-label={t("chat.copyLine")}
              onClick={() => void copyText([props.turn.input.text, props.turn.input.note].filter(Boolean).join("\n"))}
            >
              <Copy />
            </button>
          </span>
        </Show>
      </div>
      <Show when={!comparing()}>
        <ThoughtChain
          turn={props.turn}
          conv={props.conv}
          live={props.live}
          asks={props.asks}
          onExpand={props.onExpand}
        />
      </Show>
      <Show when={supplying()}>
        <Editor
          value={replyText(props.turn)}
          label={t("chat.supply")}
          onCancel={() => setSupplying(false)}
          onKeep={(text) => {
            setSupplying(false)
            void run({ kind: "supply", node: id(), text })
          }}
        />
      </Show>
      <Show when={!comparing() && statusText(props.turn)}>
        <div class="chat-fault" data-selectable role={props.turn.status === "failed" ? "alert" : undefined}>
          <Show when={props.turn.status === "failed" && props.turn.fault} fallback={statusText(props.turn)}>
            {(fault) => <ChatFault fault={fault()} />}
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
                onClick={() => setSupplying(true)}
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
            {/* An agent turn is read through its trace, and what its calls did stands: it is retried and copied; the
                requests as sent, a reply written by hand and a turn dropped are the playground's. */}
            <Show when={!props.agent}>
              <button
                type="button"
                class="icon"
                aria-label={t("chat.calls")}
                disabled={!props.turn.run}
                onClick={() => openCalls(id())}
              >
                <Probe />
              </button>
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
