// One turn of a free chat as the reader draws it (#352): the player's line, then the reply's steps with their parts in
// the order they happened (reasoning folded, text as prose, each tool call a compact row that opens on what went in and
// came out; a question the run asks about one is answered right on it), then the turn's foot: its versions, the run it
// was made with (what a migrated turn never recorded, it says so), and the keys over it (ask again, write the reply
// yourself, copy, its requests, the versions side by side). A turn in flight draws from the frames as they arrive,
// folded by the runtime's own fold, so it reads the same after a reload.
import type { ChatToolCallFact, ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatLiveToolCall, ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js"
import { autosize } from "./autosize.ts"
import { openCalls } from "./chat-pages.ts"
import { answer, run, type Ask } from "./chat-state.ts"
import { Undo, OpenDraft } from "./chat-actions.tsx"
import { Compare } from "./chat-compare.tsx"
import { blob } from "./chat-wire.ts"
import { bytes, chatFailure, excerpt, replyText, runLine, shown } from "./chat-view.ts"
import { copyText } from "./host.ts"
import { Caret, Check, Close, Compare as CompareIcon, Copy, Edit, Next, Prev, Probe, Restore, Tool } from "./icons.tsx"
import { Prose } from "./prose.tsx"
import { notify } from "./toast.ts"
import { t } from "./i18n.ts"

type Turn = ChatTurn | ChatLiveTurn
type Call = ChatToolCallFact | ChatLiveToolCall

/** A text box over a line or a reply, kept or let go (the story reader's `.editor`). */
const Editor = (props: { value: string; label: string; onKeep: (text: string) => void; onCancel: () => void }) => {
  const [text, setText] = createSignal(untrack(() => props.value)) // the box starts from it, then is the player's
  return (
    <div class="editor-wrap">
      <textarea
        class="editor"
        ref={[autosize(text), (el) => queueMicrotask(() => el.focus())]}
        value={text()}
        aria-label={props.label}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") props.onCancel()
          else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing && text().trim())
            props.onKeep(text())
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

/** A question the run asks before a tool goes on, answered here; it leaves when the run says it was answered. */
const Question = (props: { ask: Ask }) => {
  const [sent, setSent] = createSignal(false)
  const reply = (approve: boolean) => {
    setSent(true)
    void answer(props.ask, approve).catch(() => {
      setSent(false)
      notify.error(t("chat.answerFailed"))
    })
  }
  return (
    <div class="chat-ask" role="group" aria-label={props.ask.question.op}>
      <p class="what">{props.ask.question.op}</p>
      <p class="why">{t(`chat.risk.${props.ask.question.because}`)}</p>
      <pre class="io">{shown(props.ask.question.input)}</pre>
      <div class="row">
        <button type="button" class="btn sm" disabled={sent()} onClick={() => reply(false)}>
          {t("chat.deny")}
        </button>
        <button type="button" class="btn sm primary" disabled={sent()} onClick={() => reply(true)}>
          {t("chat.approve")}
        </button>
      </div>
    </div>
  )
}

/** A tool call: a row (its name, how it stands, how long it took), opened on what it was given and what it gave back. An
 *  output kept apart shows its head and tail until asked for whole, then is read by its hash. */
const ToolCall = (props: { call: Call; conv: StoryId; ask: Ask | undefined }) => {
  const [open, setOpen] = createSignal(false)
  const [whole, setWhole] = createSignal<string | null>(null)
  const [fetching, setFetching] = createSignal(false)
  const out = createMemo(() => (props.call.output ? excerpt(props.call.output) : null), {
    equals: (a, b) => a?.text === b?.text && a?.apart === b?.apart,
  })
  const loadWhole = () => {
    const o = props.call.output
    if (o?.storage !== "blob") return
    setFetching(true)
    void blob(props.conv, o.hash)
      .then(setWhole, () => notify.error(t("common.loadFailed")))
      .finally(() => setFetching(false))
  }
  return (
    <div class="chat-tool" data-status={props.call.status}>
      <button type="button" class="head" aria-expanded={open() ? "true" : "false"} onClick={() => setOpen(!open())}>
        <Tool aria-hidden="true" />
        <span class="name">{props.call.name}</span>
        <span class="state">{t(`chat.call.${props.call.status}`)}</span>
        <Show when={props.call.ms}>
          {(ms) => <span class="ms">{t("chat.elapsed", { ms: Math.round(ms()) })}</span>}
        </Show>
        <Caret class="caret" aria-hidden="true" />
      </button>
      <Show when={props.call.receiptId}>{(id) => <Undo id={id()} />}</Show>
      <Show when={props.call.draftId}>{(id) => <OpenDraft id={id()} />}</Show>
      <Show when={props.ask}>{(a) => <Question ask={a()} />}</Show>
      <Show when={open()}>
        <div class="body">
          <Show when={props.call.status !== "input"}>
            <p class="label">{t("chat.toolInput")}</p>
            <pre class="io">{shown(props.call.input)}</pre>
          </Show>
          <Show when={props.call.error}>{(e) => <p class="error">{t("chat.toolFailed", { code: e().code })}</p>}</Show>
          <Show when={out()}>
            {(o) => (
              <>
                <p class="label">{t("chat.toolOutput")}</p>
                <pre class="io">{whole() ?? o().text}</pre>
                <Show
                  when={o().apart && whole() === null && props.call.output?.storage === "blob" && props.call.output}
                >
                  {(b) => (
                    <button type="button" class="btn sm ghost" disabled={fetching()} onClick={loadWhole}>
                      {t("chat.showWhole", { lines: b().totalLines, size: bytes(b().byteLength) })}
                    </button>
                  )}
                </Show>
              </>
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}

export const TurnView = (props: {
  turn: Turn
  conv: StoryId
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
  const [comparing, setComparing] = createSignal(false)
  const id = () => props.turn.id
  const index = () => props.versions.findIndex((v) => v.id === id())
  const go = (i: number) => {
    const to = props.versions[i]
    if (to) void run({ kind: "checkout", node: to.id })
  }
  const calls = createMemo(
    () =>
      new Set(
        props.turn.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call.toolCallId] : []))),
      ),
  )
  const stray = () => (props.live ? props.asks.filter((a) => !calls().has(a.question.toolCallId)) : [])
  const lastPart = (si: number, pi: number) =>
    props.live && si === props.turn.steps.length - 1 && pi === props.turn.steps[si].parts.length - 1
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
                void run({ kind: "edit", node: id(), input: { text } })
              }}
            />
          }
        >
          <div class="said">{props.turn.input.text}</div>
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
              onClick={() => void copyText(props.turn.input.text)}
            >
              <Copy />
            </button>
          </span>
        </Show>
      </div>
      <For each={props.turn.steps} keyed={false}>
        {(step, si) => (
          <For each={step().parts} keyed={false}>
            {(part, pi) => (
              <Switch>
                <Match when={part().type === "reasoning" && (part() as { text: string })}>
                  {(p) => (
                    <details class="chat-think" open={lastPart(si, pi) || undefined}>
                      <summary>{t("chat.thinking")}</summary>
                      <div class="text">{p().text}</div>
                    </details>
                  )}
                </Match>
                <Match when={part().type === "text" && (part() as { text: string })}>
                  {(p) => (
                    <Show when={props.live} fallback={<Prose text={p().text} />}>
                      <Prose text={p().text} open={lastPart(si, pi)} />
                    </Show>
                  )}
                </Match>
                <Match when={part().type === "tool-call" && (part() as { call: Call }).call}>
                  {(c) => (
                    <ToolCall
                      call={c()}
                      conv={props.conv}
                      ask={props.live ? props.asks.find((a) => a.question.toolCallId === c().toolCallId) : undefined}
                    />
                  )}
                </Match>
              </Switch>
            )}
          </For>
        )}
      </For>
      <For each={stray()}>{(a) => <Question ask={a} />}</For>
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
      <Show
        when={props.turn.status === "failed" || props.turn.status === "truncated" || props.turn.status === "stopped"}
      >
        <p class="chat-fault" role={props.turn.status === "failed" ? "alert" : undefined}>
          {props.turn.status === "stopped"
            ? t("chat.stopped")
            : props.turn.fault
              ? chatFailure(props.turn.fault)
              : t(props.turn.status === "failed" ? "chat.failed" : "chat.truncated")}
        </p>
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
            </span>
          </Show>
          <span class="run-line">
            {props.turn.run
              ? runLine(props.turn.run)
              : props.turn.status === "supplied"
                ? t("chat.supplied")
                : t("chat.notRecorded")}
          </span>
          <span class="acts">
            <button
              type="button"
              class="icon"
              aria-label={t("chat.retry")}
              disabled={props.busy}
              onClick={() => void run({ kind: "retry", node: id() })}
            >
              <Restore />
            </button>
            <button
              type="button"
              class="icon"
              aria-label={t("chat.supply")}
              disabled={props.busy}
              onClick={() => setSupplying(true)}
            >
              <Edit />
            </button>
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
            <Show when={props.versions.length > 1}>
              <button
                type="button"
                class="icon"
                aria-label={t("chat.compare")}
                aria-pressed={comparing() ? "true" : "false"}
                onClick={() => setComparing(!comparing())}
              >
                <CompareIcon />
              </button>
            </Show>
          </span>
        </div>
      </Show>
      <Show when={comparing() && props.versions.length > 1}>
        <Compare versions={props.versions} current={id()} busy={props.busy} onPick={(i) => go(i)} />
      </Show>
    </section>
  )
}
