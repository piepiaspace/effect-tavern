import type { ChatLiveToolCall, ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Button } from "@ui-sdk/solid/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { createMemo, createSignal, For, Show } from "solid-js"
import type { OrbState } from "thinking-orbs/engine"
import { segmentTurnParts, type Chain } from "./chat-segments.ts"
import type { Ask } from "./chat-state.ts"
import { ApprovalCard, DraftCard, ReceiptCard } from "./chat-surfaces.tsx"
import { bytes, excerpt, shown } from "./chat-view.ts"
import { blob } from "./chat-wire.ts"
import { t } from "./i18n.ts"
import { Caret } from "./icons.tsx"
import { Prose } from "./prose.tsx"
import { notify } from "./toast.ts"
import { Orb } from "./turn-status.tsx"

type Activity = readonly [OrbState, string]
const activity = (chain: Chain, approval: boolean): Activity => {
  if (approval) return ["listening", t("chain.confirmation")]
  const call =
    chain.calls.find((c) => c.status === "running") ??
    chain.calls.findLast((c) => c.status === "input" || c.status === "called")
  if (!call)
    return chain.parts.at(-1)?.type === "reasoning"
      ? ["working", t("app.phaseThinking")]
      : ["breathing", t("app.waiting")]
  return toolActivity(call.name)
}

const toolActivity = (name: string): Activity => {
  switch (name) {
    case "docs_list":
    case "docs_read":
    case "docs_search":
      return ["searching", t("chain.docs")]
    case "diagnostics_incident":
    case "diagnostics_messages":
      return ["searching", t("chain.diagnose")]
    case "cards_read":
      return ["searching", t("chain.card")]
    case "cards_validate":
      return ["solving", t("chain.validate")]
    case "cards_draft":
      return ["shaping", t("chain.compose")]
    case "prompt_preview":
      return ["solving", t("chain.prompt")]
    case "world_story":
    case "world_patch":
    case "world_act":
    case "world_holds":
      return ["solving", t("chain.world")]
    case "catalog_search":
    case "catalog_inspect":
      return ["searching", t("chain.catalog")]
    case "code_run":
      return ["solving", t("chain.sandbox")]
    case "config_read":
      return ["searching", t("chain.read")]
    case "config_propose":
      return ["shaping", t("chain.propose")]
    case "config_apply":
      return ["shaping", t("chain.apply")]
    case "receipts_list":
      return ["searching", t("chain.receipts")]
    case "receipts_undo":
      return ["shaping", t("chain.undo")]
    case "read_output":
      return ["searching", t("chain.output")]
    default:
      return ["working", t("chain.tool")]
  }
}

const Status = (props: { value: Activity }) => (
  <span class="turn-status chat-status" role="status">
    <Orb state={props.value[0]} />
    <Show when={props.value[1]} keyed>
      {(label) => <span class={{ "turn-status-text": props.value[0] !== "listening" }}>{label}</span>}
    </Show>
  </span>
)
export const ChatWaiting = () => <Status value={["breathing", t("app.waiting")]} />

const ToolCall = (props: { call: ChatLiveToolCall; conv: StoryId; onExpand?: () => void }) => {
  const [whole, setWhole] = createSignal<string>()
  const out = createMemo(() => props.call.output && excerpt(props.call.output), {
    equals: (a, b) => a?.text === b?.text && a?.apart === b?.apart,
  })
  const loadWhole = async () => {
    const o = props.call.output
    if (o?.storage !== "blob") return
    try {
      setWhole(await blob(props.conv, o.hash))
    } catch {
      notify.error(t("common.loadFailed"))
    }
  }
  return (
    <Collapsible
      class="chat-tool"
      data-status={props.call.status}
      onOpenChange={(open) => {
        if (open) props.onExpand?.()
      }}
    >
      <CollapsibleTrigger class="head">
        <span class="name">{toolActivity(props.call.name)[1]}</span>
        <span class="state">{t(`chat.call.${props.call.status}`)}</span>
        <Caret class="caret" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsiblePanel class="body">
        <strong data-selectable>{props.call.name}</strong>
        <Show when={props.call.status !== "input"}>
          <p>{t("chat.toolInput")}</p>
          <pre data-selectable class="io">
            {shown(props.call.input)}
          </pre>
        </Show>
        <Show when={props.call.error}>
          {(e) => (
            <p class="error" data-selectable>
              <strong>{e().code}</strong> {e().message}
            </p>
          )}
        </Show>
        <Show when={out()}>
          {(o) => (
            <>
              <p>{t("chat.toolOutput")}</p>
              <pre data-selectable class="io">
                {whole() ?? o().text}
              </pre>
              <Show when={whole() === undefined && props.call.output?.storage === "blob" && props.call.output}>
                {(b) => (
                  <Button class="btn sm ghost" pendingAnnouncement={t("common.loading")} onClick={loadWhole}>
                    {t("chat.showWhole", { lines: b().totalLines, size: bytes(b().byteLength) })}
                  </Button>
                )}
              </Show>
            </>
          )}
        </Show>
      </CollapsiblePanel>
    </Collapsible>
  )
}

const Artifacts = (props: { calls: readonly ChatLiveToolCall[] }) => (
  <For each={props.calls.filter((c) => c.receiptId || c.draftId)} keyed={(c) => c.toolCallId}>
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
export const ChatArtifacts = (props: { turn: ChatLiveTurn }) => (
  <Artifacts
    calls={props.turn.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])))}
  />
)

const Work = (props: { chain: Chain; conv: StoryId; live: boolean; approval: boolean; onExpand?: () => void }) => {
  const status = createMemo(() => (props.live ? activity(props.chain, props.approval) : undefined), {
    equals: (a, b) => a?.[0] === b?.[0] && a?.[1] === b?.[1],
  })
  const summary = () =>
    props.chain.calls.length ? t("chain.steps", { n: props.chain.calls.length }) : t("chain.thought")
  return (
    <>
      <Collapsible
        class="chat-chain"
        onOpenChange={(open) => {
          if (open) props.onExpand?.()
        }}
      >
        <CollapsibleTrigger class="head">
          <Show when={status()} fallback={summary()}>
            {(s) => <Status value={s()} />}
          </Show>
          <Caret class="caret" aria-hidden="true" />
        </CollapsibleTrigger>
        <CollapsiblePanel class="kids">
          <For each={props.chain.parts} keyed={false}>
            {(part) => {
              const tool = () => {
                const value = part()
                return value.type === "tool-call" && value.call
              }
              const text = () => {
                const value = part()
                return value.type === "reasoning" && value.text
              }
              return (
                <Show
                  when={tool()}
                  fallback={
                    <div class="chat-think" data-selectable>
                      {text()}
                    </div>
                  }
                >
                  {(call) => <ToolCall call={call()} conv={props.conv} onExpand={props.onExpand} />}
                </Show>
              )
            }}
          </For>
        </CollapsiblePanel>
      </Collapsible>
      <Artifacts calls={props.chain.calls} />
    </>
  )
}

export const ThoughtChain = (props: {
  turn: ChatLiveTurn
  conv: StoryId
  live: boolean
  asks: readonly Ask[]
  onExpand?: () => void
}) => {
  const segments = createMemo(() => segmentTurnParts(props.turn.steps))
  const live = () => props.live && props.turn.status === "pending"
  const asks = () => (live() ? props.asks : [])
  const gateOutsideChain = () => asks().length && segments().at(-1)?.type !== "chain"
  return (
    <>
      <Show when={live() && !segments().length && !asks().length}>
        <ChatWaiting />
      </Show>
      <For each={segments()} keyed={false}>
        {(segment, i) => {
          const chain = () => {
            const s = segment()
            return s.type === "chain" && s
          }
          const text = () => {
            const s = segment()
            return s.type === "text" ? s.text : ""
          }
          const last = () => live() && i === segments().length - 1
          return (
            <Show
              when={chain()}
              fallback={
                <Show when={live()} fallback={<Prose text={text()} />}>
                  <Prose text={text()} open={last()} />
                </Show>
              }
            >
              {(c) => (
                <Work
                  chain={c()}
                  live={last()}
                  approval={!!asks().length}
                  conv={props.conv}
                  onExpand={props.onExpand}
                />
              )}
            </Show>
          )
        }}
      </For>
      <Show when={gateOutsideChain()}>
        <Status value={["listening", t("chain.confirmation")]} />
      </Show>
      <For each={asks()} keyed={(a) => a.ask}>
        {(a) => <ApprovalCard ask={a()} />}
      </For>
    </>
  )
}
